use flate2::read::{GzDecoder, ZlibDecoder};
use napi::bindgen_prelude::Buffer;
use napi_derive::napi;
use serde_json::Value;
use std::collections::HashMap;
use std::io::Read;

const MAX_DECOMPRESSED_BYTES: usize = 4 * 1024 * 1024;
const MAX_BILI_RECURSION: usize = 4;
const MAX_MESSAGES_PER_PACKET: usize = 200;
const MAX_PROTO_FIELDS: usize = 2048;
const MAX_TARS_DEPTH: usize = 16;

const DOUYU_CHAT_SIG: &[u8] = b"chatmsg/";
const BILI_DANMU_SIG: &[u8] = b"\"DANMU_MSG";
const BILI_SC_SIG: &[u8] = b"\"SUPER_CHAT_MESSAGE";
const DOUYIN_CHAT_SIG: &[u8] = b"WebcastChatMessage";

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NativeDanmakuItem {
    pub user: String,
    pub text: String,
    pub color: Option<String>,
    pub uid: Option<String>,
}

#[napi(object)]
pub struct DouyinDecodeResult {
    pub ack_frame: Option<Buffer>,
    pub messages: Vec<NativeDanmakuItem>,
}

#[inline]
fn contains_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() {
        return true;
    }
    if haystack.len() < needle.len() {
        return false;
    }
    haystack.windows(needle.len()).any(|w| w == needle)
}

#[inline]
fn normalize_text(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    // Fast path (~99% of live chat): short text without control whitespace or multi-space runs
    if trimmed.len() <= 80
        && !trimmed.bytes().any(|b| matches!(b, b'\t' | b'\n' | b'\r'))
        && !trimmed.as_bytes().windows(2).any(|w| w == b"  ")
    {
        return trimmed.to_string();
    }

    let mut out = String::with_capacity(trimmed.len().min(120));
    let mut in_ws = false;
    let mut char_count = 0usize;
    for ch in trimmed.chars() {
        if ch.is_whitespace() {
            if char_count > 0 {
                in_ws = true;
            }
        } else {
            if in_ws {
                out.push(' ');
                char_count += 1;
                in_ws = false;
                if char_count >= 80 {
                    break;
                }
            }
            out.push(ch);
            char_count += 1;
            if char_count >= 80 {
                break;
            }
        }
    }
    out
}

fn read_bounded_with_budget<R: Read>(
    mut reader: R,
    hint: usize,
    remaining_budget: &mut usize,
) -> Option<Vec<u8>> {
    if *remaining_budget == 0 {
        return None;
    }
    let limit = *remaining_budget;
    let mut out = Vec::with_capacity(hint.clamp(256, 8192).min(limit));
    let mut limited = (&mut reader).take((limit as u64).saturating_add(1));
    if limited.read_to_end(&mut out).is_err() {
        return None;
    }
    if out.len() > limit {
        *remaining_budget = 0;
        return None;
    }
    *remaining_budget -= out.len();
    Some(out)
}

// ==================== 1. Douyu STT Wire Codec ====================

fn unescape_douyu_stt(raw: &str) -> String {
    if !raw.contains('@') {
        return raw.to_string();
    }
    raw.replace("@S", "/").replace("@A", "@")
}

#[inline]
fn extract_douyu_field<'a>(txt: &'a str, slash_pat: &str, head_pat: &str) -> Option<&'a str> {
    if let Some(idx) = txt.find(slash_pat) {
        let start = idx + slash_pat.len();
        let rest = &txt[start..];
        let end = rest.find('/').unwrap_or(rest.len());
        return Some(&rest[..end]);
    }
    if let Some(rest) = txt.strip_prefix(head_pat) {
        let end = rest.find('/').unwrap_or(rest.len());
        return Some(&rest[..end]);
    }
    None
}

fn json_uid(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(str::to_owned)
        .or_else(|| value.as_u64().map(|uid| uid.to_string()))
}

fn map_douyu_color(code: &str) -> Option<String> {
    match code {
        "1" => Some("#ff4d4f".to_string()),
        "2" => Some("#38bdf8".to_string()),
        "3" => Some("#4ade80".to_string()),
        "4" => Some("#fb923c".to_string()),
        "5" => Some("#c084fc".to_string()),
        "6" => Some("#f472b6".to_string()),
        _ => None,
    }
}

pub fn encode_douyu_stt_bytes(body_str: &str) -> Vec<u8> {
    let body_bytes = body_str.as_bytes();
    let total_body_len = body_bytes.len() + 1; // trailing '\0'
    let pkt_len = (total_body_len + 8) as u32;
    let mut out = Vec::with_capacity(12 + total_body_len);
    out.extend_from_slice(&pkt_len.to_le_bytes());
    out.extend_from_slice(&pkt_len.to_le_bytes());
    out.extend_from_slice(&689u16.to_le_bytes());
    out.push(0);
    out.push(0);
    out.extend_from_slice(body_bytes);
    out.push(0);
    out
}

pub fn decode_douyu_slice(buf: &[u8], out: &mut Vec<NativeDanmakuItem>) {
    let mut off = 0usize;
    while off.saturating_add(12) <= buf.len() && out.len() < MAX_MESSAGES_PER_PACKET {
        let len = u32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]]) as usize;
        let Some(frame_end) = off.checked_add(4).and_then(|v| v.checked_add(len)) else {
            break;
        };
        if len < 8 || frame_end > buf.len() {
            break;
        }
        let payload_end = if frame_end > off + 12 && buf[frame_end - 1] == 0 {
            frame_end - 1
        } else {
            frame_end
        };
        let Some(raw_slice) = buf.get(off + 12..payload_end) else {
            break;
        };
        off = frame_end;

        if !contains_subslice(raw_slice, DOUYU_CHAT_SIG) {
            continue;
        }
        let Ok(txt) = std::str::from_utf8(raw_slice) else {
            continue;
        };
        let is_sc = txt.contains("type@=comm_chatmsg/");
        if !is_sc && !txt.contains("type@=chatmsg/") {
            continue;
        }
        let nick = extract_douyu_field(txt, "/nn@=", "nn@=")
            .map(unescape_douyu_stt)
            .unwrap_or_default();
        let raw_content = extract_douyu_field(txt, "/txt@=", "txt@=")
            .or_else(|| extract_douyu_field(txt, "/content@=", "content@="))
            .map(unescape_douyu_stt)
            .unwrap_or_default();
        let clean = normalize_text(&raw_content);
        if clean.is_empty() {
            continue;
        }
        let color = if is_sc {
            Some("#fbbf24".to_string())
        } else {
            extract_douyu_field(txt, "/col@=", "col@=").and_then(map_douyu_color)
        };
        out.push(NativeDanmakuItem {
            user: nick.trim().to_string(),
            text: if is_sc {
                format!("[SC] {}", clean)
            } else {
                clean
            },
            color,
            uid: extract_douyu_field(txt, "/uid@=", "uid@=").map(str::to_owned),
        });
    }
}

#[napi]
pub fn encode_douyu_stt(body: String) -> Buffer {
    Buffer::from(encode_douyu_stt_bytes(&body))
}

#[napi]
pub fn decode_douyu_frame(buf: Buffer) -> Vec<NativeDanmakuItem> {
    let mut out = Vec::new();
    decode_douyu_slice(&buf, &mut out);
    out
}

// ==================== 2. Bilibili WBI + Brotli/Zlib Wire Codec ====================

pub fn encode_bilibili_bytes(op: u32, body: &[u8]) -> Vec<u8> {
    let total = (16 + body.len()) as u32;
    let mut out = Vec::with_capacity(16 + body.len());
    out.extend_from_slice(&total.to_be_bytes());
    out.extend_from_slice(&16u16.to_be_bytes());
    out.extend_from_slice(&1u16.to_be_bytes());
    out.extend_from_slice(&op.to_be_bytes());
    out.extend_from_slice(&1u32.to_be_bytes());
    out.extend_from_slice(body);
    out
}

pub fn decode_bilibili_slice(buf: &[u8], depth: usize, out: &mut Vec<NativeDanmakuItem>) {
    let mut budget = MAX_DECOMPRESSED_BYTES;
    decode_bilibili_slice_bounded(buf, depth, &mut budget, out);
}

fn decode_bilibili_slice_bounded(
    buf: &[u8],
    depth: usize,
    remaining_budget: &mut usize,
    out: &mut Vec<NativeDanmakuItem>,
) {
    if depth > MAX_BILI_RECURSION || out.len() >= MAX_MESSAGES_PER_PACKET {
        return;
    }
    let mut off = 0usize;
    while off.saturating_add(16) <= buf.len() && out.len() < MAX_MESSAGES_PER_PACKET {
        let plen = u32::from_be_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]]) as usize;
        let hlen = u16::from_be_bytes([buf[off + 4], buf[off + 5]]) as usize;
        let ver = u16::from_be_bytes([buf[off + 6], buf[off + 7]]);
        let op = u32::from_be_bytes([buf[off + 8], buf[off + 9], buf[off + 10], buf[off + 11]]);

        let Some(frame_end) = off.checked_add(plen) else {
            break;
        };
        if plen < 16 || hlen < 16 || plen < hlen || frame_end > buf.len() {
            break;
        }
        let Some(body) = buf.get(off + hlen..frame_end) else {
            break;
        };
        off = frame_end;

        if op != 5 {
            continue;
        }

        if ver == 2 {
            if depth >= MAX_BILI_RECURSION {
                continue;
            }
            let decoder = ZlibDecoder::new(body);
            if let Some(inflated) =
                read_bounded_with_budget(decoder, body.len().saturating_mul(3), remaining_budget)
            {
                decode_bilibili_slice_bounded(&inflated, depth + 1, remaining_budget, out);
            }
        } else if ver == 3 {
            if depth >= MAX_BILI_RECURSION {
                continue;
            }
            let decoder = brotli::Decompressor::new(body, 4096);
            if let Some(decompressed) =
                read_bounded_with_budget(decoder, body.len().saturating_mul(3), remaining_budget)
            {
                decode_bilibili_slice_bounded(&decompressed, depth + 1, remaining_budget, out);
            }
        } else {
            if !contains_subslice(body, BILI_DANMU_SIG) && !contains_subslice(body, BILI_SC_SIG) {
                continue;
            }
            let Ok(v) = serde_json::from_slice::<Value>(body) else {
                continue;
            };
            let cmd = v.get("cmd").and_then(Value::as_str).unwrap_or("");
            if cmd.starts_with("DANMU_MSG") {
                if let Some(info) = v.get("info").and_then(Value::as_array) {
                    let raw_text = info.get(1).and_then(Value::as_str).unwrap_or("");
                    let clean = normalize_text(raw_text);
                    if clean.is_empty() {
                        continue;
                    }
                    let user = info.get(2).and_then(Value::as_array);
                    let nick = user
                        .and_then(|u| u.get(1))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let dec_color = info
                        .first()
                        .and_then(Value::as_array)
                        .and_then(|m| m.get(3))
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    let color = if dec_color > 0 && dec_color != 16_777_215 {
                        Some(format!("#{:06x}", dec_color & 0x00ff_ffff))
                    } else {
                        None
                    };
                    out.push(NativeDanmakuItem {
                        user: nick,
                        text: clean,
                        color,
                        uid: user.and_then(|u| u.first()).and_then(json_uid),
                    });
                }
            } else if cmd.starts_with("SUPER_CHAT_MESSAGE") {
                if let Some(data) = v.get("data").and_then(Value::as_object) {
                    let raw_msg = data.get("message").and_then(Value::as_str).unwrap_or("");
                    let clean = normalize_text(raw_msg);
                    if clean.is_empty() {
                        continue;
                    }
                    let nick = data
                        .get("user_info")
                        .and_then(Value::as_object)
                        .and_then(|u| u.get("uname"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let price_tag = match data.get("price") {
                        Some(Value::Number(n)) => format!("¥{} ", n),
                        _ => String::new(),
                    };
                    out.push(NativeDanmakuItem {
                        user: nick,
                        text: format!("[SC {}]{}", price_tag, clean),
                        color: Some("#fbbf24".to_string()),
                        uid: data.get("uid").and_then(json_uid),
                    });
                }
            }
        }
    }
}

#[napi]
pub fn encode_bilibili_packet(op: u32, body: Buffer) -> Buffer {
    Buffer::from(encode_bilibili_bytes(op, &body))
}

#[napi]
pub fn decode_bilibili_packet(buf: Buffer) -> Vec<NativeDanmakuItem> {
    let mut out = Vec::new();
    decode_bilibili_slice(&buf, 0, &mut out);
    out
}

// ==================== 3. Huya Tars + Zlib Wire Codec ====================

#[derive(Debug)]
enum TarsVal<'a> {
    Int(i64),
    Str(&'a str),
    Bytes(&'a [u8]),
}

pub fn tars_write_head(out: &mut Vec<u8>, tars_type: u8, tag: u8) {
    if tag < 15 {
        out.push((tag << 4) | (tars_type & 0x0f));
    } else {
        out.push((15 << 4) | (tars_type & 0x0f));
        out.push(tag);
    }
}

pub fn tars_write_int(out: &mut Vec<u8>, tag: u8, val: i64) {
    if val == 0 {
        tars_write_head(out, 12, tag);
    } else if (-128..=127).contains(&val) {
        tars_write_head(out, 0, tag);
        out.push(val as i8 as u8);
    } else if (-32_768..=32_767).contains(&val) {
        tars_write_head(out, 1, tag);
        out.extend_from_slice(&(val as i16).to_be_bytes());
    } else if (-2_147_483_648..=2_147_483_647).contains(&val) {
        tars_write_head(out, 2, tag);
        out.extend_from_slice(&(val as i32).to_be_bytes());
    } else {
        tars_write_head(out, 3, tag);
        out.extend_from_slice(&val.to_be_bytes());
    }
}

pub fn tars_write_str(out: &mut Vec<u8>, tag: u8, s: &str) {
    let b = s.as_bytes();
    if b.len() < 256 {
        tars_write_head(out, 6, tag);
        out.push(b.len() as u8);
        out.extend_from_slice(b);
    } else {
        tars_write_head(out, 7, tag);
        out.extend_from_slice(&(b.len() as u32).to_be_bytes());
        out.extend_from_slice(b);
    }
}

pub fn tars_write_bytes(out: &mut Vec<u8>, tag: u8, payload: &[u8]) {
    tars_write_head(out, 13, tag);
    tars_write_head(out, 0, 0);
    tars_write_int(out, 0, payload.len() as i64);
    out.extend_from_slice(payload);
}

fn tars_read_head(buf: &[u8], pos: &mut usize) -> Option<(u8, u8)> {
    if *pos >= buf.len() {
        return None;
    }
    let b = buf[*pos];
    *pos += 1;
    let t = b & 0x0f;
    let mut tag = (b & 0xf0) >> 4;
    if tag == 15 {
        if *pos >= buf.len() {
            return None;
        }
        tag = buf[*pos];
        *pos += 1;
    }
    Some((t, tag))
}

fn tars_read_int(buf: &[u8], pos: &mut usize, t: u8) -> Option<i64> {
    match t {
        12 => Some(0),
        0 => {
            if *pos + 1 > buf.len() {
                return None;
            }
            let v = buf[*pos] as i8 as i64;
            *pos += 1;
            Some(v)
        }
        1 => {
            if *pos + 2 > buf.len() {
                return None;
            }
            let v = i16::from_be_bytes([buf[*pos], buf[*pos + 1]]) as i64;
            *pos += 2;
            Some(v)
        }
        2 => {
            if *pos + 4 > buf.len() {
                return None;
            }
            let v = i32::from_be_bytes([buf[*pos], buf[*pos + 1], buf[*pos + 2], buf[*pos + 3]]) as i64;
            *pos += 4;
            Some(v)
        }
        3 => {
            if *pos + 8 > buf.len() {
                return None;
            }
            let v = i64::from_be_bytes([
                buf[*pos],
                buf[*pos + 1],
                buf[*pos + 2],
                buf[*pos + 3],
                buf[*pos + 4],
                buf[*pos + 5],
                buf[*pos + 6],
                buf[*pos + 7],
            ]);
            *pos += 8;
            Some(v)
        }
        _ => None,
    }
}

fn tars_skip_field(buf: &[u8], pos: &mut usize, t: u8, depth: usize) -> bool {
    if depth > MAX_TARS_DEPTH {
        return false;
    }
    match t {
        12 => true,
        0 => {
            *pos = (*pos).saturating_add(1);
            *pos <= buf.len()
        }
        1 => {
            *pos = (*pos).saturating_add(2);
            *pos <= buf.len()
        }
        2 | 4 => {
            *pos = (*pos).saturating_add(4);
            *pos <= buf.len()
        }
        3 | 5 => {
            *pos = (*pos).saturating_add(8);
            *pos <= buf.len()
        }
        6 => {
            if *pos >= buf.len() {
                return false;
            }
            let l = buf[*pos] as usize;
            *pos += 1 + l;
            *pos <= buf.len()
        }
        7 => {
            if *pos + 4 > buf.len() {
                return false;
            }
            let l = u32::from_be_bytes([buf[*pos], buf[*pos + 1], buf[*pos + 2], buf[*pos + 3]]) as usize;
            *pos = pos.saturating_add(4).saturating_add(l);
            *pos <= buf.len()
        }
        8 => {
            let Some((st, _)) = tars_read_head(buf, pos) else {
                return false;
            };
            let Some(size) = tars_read_int(buf, pos, st) else {
                return false;
            };
            if !(0..=4096).contains(&size) {
                return false;
            }
            for _ in 0..(size * 2) {
                let Some((ft, _)) = tars_read_head(buf, pos) else {
                    return false;
                };
                if !tars_skip_field(buf, pos, ft, depth + 1) {
                    return false;
                }
            }
            true
        }
        9 => {
            let Some((st, _)) = tars_read_head(buf, pos) else {
                return false;
            };
            let Some(len) = tars_read_int(buf, pos, st) else {
                return false;
            };
            if !(0..=4096).contains(&len) {
                return false;
            }
            for _ in 0..len {
                let Some((ft, _)) = tars_read_head(buf, pos) else {
                    return false;
                };
                if !tars_skip_field(buf, pos, ft, depth + 1) {
                    return false;
                }
            }
            true
        }
        10 => {
            while *pos < buf.len() {
                let Some((ft, _)) = tars_read_head(buf, pos) else {
                    return false;
                };
                if ft == 11 {
                    return true;
                }
                if !tars_skip_field(buf, pos, ft, depth + 1) {
                    return false;
                }
            }
            false
        }
        11 => true,
        13 => {
            if tars_read_head(buf, pos).is_none() {
                return false;
            }
            let Some((lt, _)) = tars_read_head(buf, pos) else {
                return false;
            };
            let Some(len) = tars_read_int(buf, pos, lt) else {
                return false;
            };
            let Ok(ul) = usize::try_from(len) else {
                return false;
            };
            let Some(end) = pos.checked_add(ul) else {
                return false;
            };
            if end > buf.len() {
                return false;
            }
            *pos = end;
            true
        }
        _ => false,
    }
}

fn tars_read_fields(buf: &[u8]) -> HashMap<u8, TarsVal<'_>> {
    let mut map = HashMap::new();
    let mut pos = 0usize;
    while pos < buf.len() {
        let Some((t, tag)) = tars_read_head(buf, &mut pos) else {
            break;
        };
        if t == 11 {
            break;
        }
        match t {
            0 | 1 | 2 | 3 | 12 => {
                if let Some(v) = tars_read_int(buf, &mut pos, t) {
                    map.insert(tag, TarsVal::Int(v));
                } else {
                    break;
                }
            }
            6 => {
                let Some(&len_b) = buf.get(pos) else {
                    break;
                };
                pos += 1;
                let l = len_b as usize;
                let Some(end) = pos.checked_add(l) else {
                    break;
                };
                let Some(slice) = buf.get(pos..end) else {
                    break;
                };
                if let Ok(s) = std::str::from_utf8(slice) {
                    map.insert(tag, TarsVal::Str(s));
                }
                pos = end;
            }
            7 => {
                let Some(hdr) = buf.get(pos..pos.saturating_add(4)) else {
                    break;
                };
                if hdr.len() < 4 {
                    break;
                }
                let l = u32::from_be_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]) as usize;
                pos += 4;
                let Some(end) = pos.checked_add(l) else {
                    break;
                };
                let Some(slice) = buf.get(pos..end) else {
                    break;
                };
                if let Ok(s) = std::str::from_utf8(slice) {
                    map.insert(tag, TarsVal::Str(s));
                }
                pos = end;
            }
            13 => {
                if tars_read_head(buf, &mut pos).is_none() {
                    break;
                }
                let Some((lt, _)) = tars_read_head(buf, &mut pos) else {
                    break;
                };
                let Some(len) = tars_read_int(buf, &mut pos, lt) else {
                    break;
                };
                let Ok(ul) = usize::try_from(len) else {
                    break;
                };
                let Some(end) = pos.checked_add(ul) else {
                    break;
                };
                let Some(slice) = buf.get(pos..end) else {
                    break;
                };
                map.insert(tag, TarsVal::Bytes(slice));
                pos = end;
            }
            10 => {
                let sub_start = pos;
                let mut depth = 1usize;
                let mut last_struct_end = pos;
                let mut ok = true;
                while pos < buf.len() && depth > 0 {
                    let before_head = pos;
                    let Some((ht, _)) = tars_read_head(buf, &mut pos) else {
                        ok = false;
                        break;
                    };
                    if ht == 10 {
                        depth += 1;
                        if depth > MAX_TARS_DEPTH {
                            ok = false;
                            break;
                        }
                    } else if ht == 11 {
                        depth -= 1;
                        if depth == 0 {
                            last_struct_end = before_head;
                        }
                    } else if !tars_skip_field(buf, &mut pos, ht, depth) {
                        ok = false;
                        break;
                    }
                }
                if ok && depth == 0 && last_struct_end >= sub_start && last_struct_end <= buf.len() {
                    if let Some(slice) = buf.get(sub_start..last_struct_end) {
                        map.insert(tag, TarsVal::Bytes(slice));
                    }
                } else {
                    break;
                }
            }
            _ => {
                if !tars_skip_field(buf, &mut pos, t, 0) {
                    break;
                }
            }
        }
    }
    map
}

pub fn encode_huya_join_bytes(ayyuid: &str) -> Vec<u8> {
    let mut item_live = Vec::new();
    tars_write_str(&mut item_live, 0, &format!("live:{}", ayyuid));
    let mut item_chat = Vec::new();
    tars_write_str(&mut item_chat, 0, &format!("chat:{}", ayyuid));

    let mut group_req = Vec::new();
    tars_write_head(&mut group_req, 9, 0);
    tars_write_int(&mut group_req, 0, 2);
    group_req.extend_from_slice(&item_live);
    group_req.extend_from_slice(&item_chat);
    tars_write_str(&mut group_req, 1, "");

    let mut cmd = Vec::new();
    tars_write_int(&mut cmd, 0, 16);
    tars_write_bytes(&mut cmd, 1, &group_req);
    cmd
}

pub fn encode_huya_hb_bytes() -> Vec<u8> {
    let mut cmd = Vec::new();
    tars_write_int(&mut cmd, 0, 1);
    tars_write_bytes(&mut cmd, 1, &[]);
    cmd
}

pub fn decode_huya_slice(buf: &[u8], out: &mut Vec<NativeDanmakuItem>) {
    let cf = tars_read_fields(buf);
    let Some(TarsVal::Int(cmd_type)) = cf.get(&0) else {
        return;
    };
    if *cmd_type != 7 && *cmd_type != 22 {
        return;
    }
    let Some(TarsVal::Bytes(v_data)) = cf.get(&1) else {
        return;
    };
    let pf = tars_read_fields(v_data);
    let uri = match pf.get(&1) {
        Some(TarsVal::Int(v)) => *v,
        _ => 0,
    };
    if uri != 1400 {
        return;
    }
    let Some(TarsVal::Bytes(raw_payload)) = pf.get(&2) else {
        return;
    };
    let proto_type = match pf.get(&4) {
        Some(TarsVal::Int(v)) => *v,
        _ => 0,
    };

    let inflated_holder: Option<Vec<u8>> = if proto_type == 1 {
        let mut budget = MAX_DECOMPRESSED_BYTES;
        let dec = ZlibDecoder::new(*raw_payload);
        let Some(inflated) =
            read_bounded_with_budget(dec, raw_payload.len().saturating_mul(3), &mut budget)
        else {
            // Corrupted or over-budget Zlib payload: drop immediately instead of parsing compressed bytes
            return;
        };
        Some(inflated)
    } else {
        None
    };
    let payload_slice: &[u8] = inflated_holder.as_deref().unwrap_or(*raw_payload);

    let notice = tars_read_fields(payload_slice);
    let Some(TarsVal::Str(raw_content)) = notice.get(&3) else {
        return;
    };
    let clean = normalize_text(raw_content);
    if clean.is_empty() {
        return;
    }

    let nick = match notice.get(&0) {
        Some(TarsVal::Bytes(user_buf)) => match tars_read_fields(user_buf).get(&2) {
            Some(TarsVal::Str(s)) => (*s).trim().to_string(),
            _ => String::new(),
        },
        _ => String::new(),
    };
    if nick == "系统消息" {
        return;
    }

    let color = match notice.get(&6) {
        Some(TarsVal::Bytes(fmt_buf)) => match tars_read_fields(fmt_buf).get(&0) {
            Some(TarsVal::Int(c)) if *c > 0 && *c != 16_777_215 => {
                Some(format!("#{:06x}", (*c as u64) & 0x00ff_ffff))
            }
            _ => None,
        },
        _ => None,
    };

    out.push(NativeDanmakuItem {
        user: nick,
        text: clean,
        color,
        uid: None,
    });
}

#[napi]
pub fn encode_huya_join(ayyuid: String) -> Buffer {
    Buffer::from(encode_huya_join_bytes(&ayyuid))
}

#[napi]
pub fn encode_huya_hb() -> Buffer {
    Buffer::from(encode_huya_hb_bytes())
}

#[napi]
pub fn decode_huya_frame(buf: Buffer) -> Vec<NativeDanmakuItem> {
    let mut out = Vec::new();
    decode_huya_slice(&buf, &mut out);
    out
}

// ==================== 4. Douyin Protobuf + Gzip Wire Codec ====================

enum ProtoWire<'a> {
    Varint(u64),
    Bytes(&'a [u8]),
}

fn read_varint(buf: &[u8], pos: &mut usize) -> Option<u64> {
    let mut val = 0u64;
    let mut shift = 0u32;
    while *pos < buf.len() {
        let b = buf[*pos];
        *pos += 1;
        if shift == 63 && (b & 0x7e) != 0 {
            // 10th byte of a u64 varint may only carry bit 0 (bit 63 of u64) and must terminate
            return None;
        }
        val |= ((b & 0x7f) as u64) << shift;
        if (b & 0x80) == 0 {
            return Some(val);
        }
        shift += 7;
        if shift >= 70 {
            return None;
        }
    }
    None
}

fn write_varint(out: &mut Vec<u8>, mut val: u64) {
    loop {
        let mut b = (val & 0x7f) as u8;
        val >>= 7;
        if val > 0 {
            b |= 0x80;
        }
        out.push(b);
        if val == 0 {
            break;
        }
    }
}

pub fn encode_proto_bytes_field(out: &mut Vec<u8>, field_num: u64, bytes: &[u8]) {
    write_varint(out, (field_num << 3) | 2);
    write_varint(out, bytes.len() as u64);
    out.extend_from_slice(bytes);
}

pub fn encode_proto_varint_field(out: &mut Vec<u8>, field_num: u64, val: u64) {
    write_varint(out, field_num << 3);
    write_varint(out, val);
}

fn parse_proto_fields(buf: &[u8]) -> Vec<(u32, ProtoWire<'_>)> {
    let mut fields = Vec::new();
    let mut pos = 0usize;
    while pos < buf.len() && fields.len() < MAX_PROTO_FIELDS {
        let start = pos;
        let Some(tag) = read_varint(buf, &mut pos) else {
            break;
        };
        if pos <= start {
            break;
        }
        let Ok(field_num) = u32::try_from(tag >> 3) else {
            break;
        };
        let wire_type = (tag & 7) as u8;
        if field_num == 0 {
            break;
        }
        match wire_type {
            0 => {
                let Some(v) = read_varint(buf, &mut pos) else {
                    break;
                };
                fields.push((field_num, ProtoWire::Varint(v)));
            }
            1 => {
                let Some(end) = pos.checked_add(8) else {
                    break;
                };
                if end > buf.len() {
                    break;
                }
                pos = end;
            }
            2 => {
                let Some(len_u64) = read_varint(buf, &mut pos) else {
                    break;
                };
                let Ok(len) = usize::try_from(len_u64) else {
                    break;
                };
                let Some(end) = pos.checked_add(len) else {
                    break;
                };
                let Some(slice) = buf.get(pos..end) else {
                    break;
                };
                fields.push((field_num, ProtoWire::Bytes(slice)));
                pos = end;
            }
            5 => {
                let Some(end) = pos.checked_add(4) else {
                    break;
                };
                if end > buf.len() {
                    break;
                }
                pos = end;
            }
            _ => break,
        }
    }
    fields
}

pub fn decode_douyin_slice(
    buf: &[u8],
    parse_messages: bool,
) -> (Option<Vec<u8>>, Vec<NativeDanmakuItem>) {
    let frame_fields = parse_proto_fields(buf);
    let mut log_id = 0u64;
    let mut raw_payload: Option<&[u8]> = None;

    for (fnum, val) in &frame_fields {
        match (*fnum, val) {
            (2, ProtoWire::Varint(v)) => log_id = *v,
            (8, ProtoWire::Bytes(b)) => raw_payload = Some(*b),
            _ => {}
        }
    }
    let Some(raw) = raw_payload else {
        return (None, Vec::new());
    };

    let unzipped_holder: Option<Vec<u8>> = if raw.len() >= 2 && raw[0] == 0x1f && raw[1] == 0x8b {
        let mut budget = MAX_DECOMPRESSED_BYTES;
        let gz = GzDecoder::new(raw);
        let Some(unzipped) =
            read_bounded_with_budget(gz, raw.len().saturating_mul(3), &mut budget)
        else {
            // Corrupted or over-budget Gzip payload: drop frame cleanly instead of feeding Gzip header to Protobuf
            return (None, Vec::new());
        };
        Some(unzipped)
    } else {
        None
    };
    let resp_bytes: &[u8] = unzipped_holder.as_deref().unwrap_or(raw);

    let resp_fields = parse_proto_fields(resp_bytes);
    let mut internal_ext: Option<&[u8]> = None;
    let mut need_ack = false;

    for (fnum, val) in &resp_fields {
        match (*fnum, val) {
            (5, ProtoWire::Bytes(b)) => internal_ext = Some(*b),
            (9, ProtoWire::Varint(v)) if *v != 0 => need_ack = true,
            _ => {}
        }
    }

    let ack_frame = if need_ack {
        internal_ext.map(|ext| {
            let mut ack = Vec::with_capacity(ext.len() + 24);
            encode_proto_varint_field(&mut ack, 2, log_id);
            encode_proto_bytes_field(&mut ack, 7, b"ack");
            encode_proto_bytes_field(&mut ack, 8, ext);
            ack
        })
    } else {
        None
    };

    if !parse_messages {
        return (ack_frame, Vec::new());
    }

    let mut messages = Vec::new();
    for (fnum, val) in &resp_fields {
        if messages.len() >= MAX_MESSAGES_PER_PACKET {
            break;
        }
        let (1, ProtoWire::Bytes(msg_buf)) = (*fnum, val) else {
            continue;
        };
        if !contains_subslice(msg_buf, DOUYIN_CHAT_SIG) {
            continue;
        }
        let mf = parse_proto_fields(msg_buf);
        let mut method_ok = false;
        let mut chat_payload: Option<&[u8]> = None;
        for (mn, mv) in &mf {
            match (*mn, mv) {
                (1, ProtoWire::Bytes(b)) if *b == DOUYIN_CHAT_SIG => method_ok = true,
                (2, ProtoWire::Bytes(b)) => chat_payload = Some(*b),
                _ => {}
            }
        }
        if !method_ok {
            continue;
        }
        let Some(cp) = chat_payload else {
            continue;
        };
        let cf = parse_proto_fields(cp);
        let mut user_buf: Option<&[u8]> = None;
        let mut content_str = "";
        for (cn, cv) in &cf {
            match (*cn, cv) {
                (2, ProtoWire::Bytes(b)) => user_buf = Some(*b),
                (3, ProtoWire::Bytes(b)) => {
                    content_str = std::str::from_utf8(b).unwrap_or("");
                }
                _ => {}
            }
        }
        let clean = normalize_text(content_str);
        if clean.is_empty() {
            continue;
        }
        let nick = user_buf
            .and_then(|ub| {
                parse_proto_fields(ub).into_iter().find_map(|(un, uv)| match (un, uv) {
                    (3, ProtoWire::Bytes(b)) => std::str::from_utf8(b).ok().map(|s| s.trim().to_string()),
                    _ => None,
                })
            })
            .unwrap_or_default();

        messages.push(NativeDanmakuItem {
            user: nick,
            text: clean,
            color: None,
            uid: None,
        });
    }

    (ack_frame, messages)
}

#[napi]
pub fn encode_douyin_hb() -> Buffer {
    let mut out = Vec::with_capacity(8);
    encode_proto_bytes_field(&mut out, 7, b"hb");
    Buffer::from(out)
}

#[napi]
pub fn decode_douyin_frame(buf: Buffer, parse_messages: bool) -> DouyinDecodeResult {
    let (ack, messages) = decode_douyin_slice(&buf, parse_messages);
    DouyinDecodeResult {
        ack_frame: ack.map(Buffer::from),
        messages,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::{GzEncoder, ZlibEncoder};
    use flate2::Compression;
    use std::io::Write;

    #[test]
    fn test_douyu_roundtrip() {
        let pkt = encode_douyu_stt_bytes("type@=chatmsg/uid@=123456/nn@=Uzi@A01/txt@=666@S777/col@=1/");
        let mut out = Vec::new();
        decode_douyu_slice(&pkt, &mut out);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].user, "Uzi@01");
        assert_eq!(out[0].text, "666/777");
        assert_eq!(out[0].color.as_deref(), Some("#ff4d4f"));
        assert_eq!(out[0].uid.as_deref(), Some("123456"));
    }

    #[test]
    fn test_bilibili_brotli_batch() {
        let json1 = br#"{"cmd":"DANMU_MSG","info":[[0,1,25,16711680],"Hello Rust!",[123,"BiliUser"]]}"#;
        let inner = encode_bilibili_bytes(5, json1);
        let mut compressed = Vec::new();
        {
            let mut writer = brotli::CompressorWriter::new(&mut compressed, 4096, 4, 20);
            writer.write_all(&inner).unwrap();
        }
        let mut outer = Vec::with_capacity(16 + compressed.len());
        let plen = (16 + compressed.len()) as u32;
        outer.extend_from_slice(&plen.to_be_bytes());
        outer.extend_from_slice(&16u16.to_be_bytes());
        outer.extend_from_slice(&3u16.to_be_bytes()); // ver = 3 (Brotli)
        outer.extend_from_slice(&5u32.to_be_bytes()); // op = 5
        outer.extend_from_slice(&1u32.to_be_bytes());
        outer.extend_from_slice(&compressed);

        let mut out = Vec::new();
        decode_bilibili_slice(&outer, 0, &mut out);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].user, "BiliUser");
        assert_eq!(out[0].text, "Hello Rust!");
        assert_eq!(out[0].color.as_deref(), Some("#ff0000"));
        assert_eq!(out[0].uid.as_deref(), Some("123"));
    }

    #[test]
    fn test_douyin_protobuf_gzip_and_ack() {
        let mut user = Vec::new();
        encode_proto_bytes_field(&mut user, 3, "抖音观众".as_bytes());
        let mut chat = Vec::new();
        encode_proto_bytes_field(&mut chat, 2, &user);
        encode_proto_bytes_field(&mut chat, 3, "原画真清晰".as_bytes());
        let mut msg = Vec::new();
        encode_proto_bytes_field(&mut msg, 1, b"WebcastChatMessage");
        encode_proto_bytes_field(&mut msg, 2, &chat);
        let mut resp = Vec::new();
        encode_proto_bytes_field(&mut resp, 1, &msg);
        encode_proto_bytes_field(&mut resp, 5, b"ext-token-1");
        encode_proto_varint_field(&mut resp, 9, 1);

        let mut gz = GzEncoder::new(Vec::new(), Compression::fast());
        gz.write_all(&resp).unwrap();
        let gz_bytes = gz.finish().unwrap();

        let mut frame = Vec::new();
        encode_proto_varint_field(&mut frame, 2, 998877);
        encode_proto_bytes_field(&mut frame, 8, &gz_bytes);

        let (ack, items) = decode_douyin_slice(&frame, true);
        assert!(ack.is_some());
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].user, "抖音观众");
        assert_eq!(items[0].text, "原画真清晰");
    }

    #[test]
    fn test_huya_tars_zlib() {
        let mut user_struct = Vec::new();
        tars_write_str(&mut user_struct, 2, "虎牙水友");
        tars_write_head(&mut user_struct, 11, 0);

        let mut fmt_struct = Vec::new();
        tars_write_int(&mut fmt_struct, 0, 0x38bdf8);
        tars_write_head(&mut fmt_struct, 11, 0);

        let mut notice = Vec::new();
        tars_write_head(&mut notice, 10, 0);
        notice.extend_from_slice(&user_struct);
        tars_write_str(&mut notice, 3, "Rust Tars 解码成功");
        tars_write_head(&mut notice, 10, 6);
        notice.extend_from_slice(&fmt_struct);

        let mut z = ZlibEncoder::new(Vec::new(), Compression::fast());
        z.write_all(&notice).unwrap();
        let z_bytes = z.finish().unwrap();

        let mut push = Vec::new();
        tars_write_int(&mut push, 1, 1400);
        tars_write_bytes(&mut push, 2, &z_bytes);
        tars_write_int(&mut push, 4, 1);

        let mut outer = Vec::new();
        tars_write_int(&mut outer, 0, 7);
        tars_write_bytes(&mut outer, 1, &push);

        let mut out = Vec::new();
        decode_huya_slice(&outer, &mut out);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].user, "虎牙水友");
        assert_eq!(out[0].text, "Rust Tars 解码成功");
        assert_eq!(out[0].color.as_deref(), Some("#38bdf8"));
    }

    #[test]
    fn test_malformed_overflow_packets_never_panic() {
        // 1. Douyin Protobuf wire_type=2 with u64::MAX length (previously wrapped `pos + len` in release!)
        let mut evil_proto = Vec::new();
        write_varint(&mut evil_proto, (8 << 3) | 2); // field 8, wire_type 2 (Bytes)
        write_varint(&mut evil_proto, u64::MAX); // 0xffff_ffff_ffff_ffff length!
        evil_proto.extend_from_slice(b"trailing");
        let (ack, msgs) = decode_douyin_slice(&evil_proto, true);
        assert!(ack.is_none());
        assert!(msgs.is_empty());

        // 2. Also test u64::MAX - 2 (wraps `pos + len` right into `0..buf.len()` when `pos >= 3`!)
        let mut wrap_proto = Vec::new();
        write_varint(&mut wrap_proto, (2 << 3) | 0);
        write_varint(&mut wrap_proto, 1);
        write_varint(&mut wrap_proto, (8 << 3) | 2);
        write_varint(&mut wrap_proto, u64::MAX - 2);
        wrap_proto.extend_from_slice(&[0u8; 32]);
        let (ack2, msgs2) = decode_douyin_slice(&wrap_proto, true);
        assert!(ack2.is_none());
        assert!(msgs2.is_empty());

        // 3. Corrupted Gzip header in Douyin payload drops cleanly
        let mut bad_gz_frame = Vec::new();
        encode_proto_varint_field(&mut bad_gz_frame, 2, 42);
        encode_proto_bytes_field(&mut bad_gz_frame, 8, &[0x1f, 0x8b, 0xff, 0x00, 0x12]);
        let (ack3, msgs3) = decode_douyin_slice(&bad_gz_frame, true);
        assert!(ack3.is_none());
        assert!(msgs3.is_empty());

        // 4. Corrupted Zlib in Huya proto_type=1 drops cleanly
        let mut bad_huya_push = Vec::new();
        tars_write_int(&mut bad_huya_push, 1, 1400);
        tars_write_bytes(&mut bad_huya_push, 2, &[0x78, 0x9c, 0xff, 0xff]);
        tars_write_int(&mut bad_huya_push, 4, 1);
        let mut bad_huya_outer = Vec::new();
        tars_write_int(&mut bad_huya_outer, 0, 7);
        tars_write_bytes(&mut bad_huya_outer, 1, &bad_huya_push);
        let mut huya_out = Vec::new();
        decode_huya_slice(&bad_huya_outer, &mut huya_out);
        assert!(huya_out.is_empty());
    }
}
