use md5::{Digest, Md5};
use napi_derive::napi;
use std::collections::BTreeMap;

const BILI_WBI_MIXIN: [usize; 64] = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29,
    28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25,
    54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

#[inline]
pub fn compute_md5_hex(input: &[u8]) -> String {
    let mut hasher = Md5::new();
    hasher.update(input);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(32);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{:02x}", byte);
    }
    out
}

/// Standard ECMAScript `encodeURIComponent` (preserves `A-Za-z0-9-_.!~*'()`).
fn encode_uri_component_std(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for b in input.bytes() {
        if b.is_ascii_alphanumeric()
            || matches!(b, b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')')
        {
            out.push(b as char);
        } else {
            use std::fmt::Write;
            let _ = write!(&mut out, "%{:02X}", b);
        }
    }
    out
}

/// Bilibili WBI value encoder: strips `[!'()*]` from value first, then applies `encodeURIComponent`.
fn encode_uri_component_wbi_val(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for b in input.bytes() {
        if matches!(b, b'!' | b'\'' | b'(' | b')' | b'*') {
            continue;
        }
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            use std::fmt::Write;
            let _ = write!(&mut out, "%{:02X}", b);
        }
    }
    out
}

/// WHATWG `application/x-www-form-urlencoded` serializer (`URLSearchParams.prototype.toString`).
fn encode_form_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'*') {
            out.push(b as char);
        } else if b == b' ' {
            out.push('+');
        } else {
            use std::fmt::Write;
            let _ = write!(&mut out, "%{:02X}", b);
        }
    }
    out
}

/// WHATWG `URLSearchParams` form decoder (`+` -> space, `%XX` -> byte, lossy UTF-8).
fn percent_decode_form(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// ECMAScript `decodeURIComponent`: decodes `%XX` only (`+` stays `+`), returns `None` on malformed `%` or invalid UTF-8.
fn decode_uri_component_strict(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let h = (bytes[i + 1] as char).to_digit(16)?;
            let l = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((h << 4) | l) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Forgiving Base64 decoder matching Node.js `Buffer.from(str, 'base64')` (accepts unpadded, `+`/`-`, ignores whitespace, stops at `=`).
fn decode_node_base64(input: &str) -> Vec<u8> {
    let mut sextets = Vec::with_capacity(input.len());
    for b in input.bytes() {
        let val = match b {
            b'=' => break,
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => continue,
        };
        sextets.push(val);
    }

    let mut out = Vec::with_capacity((sextets.len() * 3) / 4);
    let mut chunks = sextets.chunks_exact(4);
    for c in &mut chunks {
        out.push((c[0] << 2) | (c[1] >> 4));
        out.push((c[1] << 4) | (c[2] >> 2));
        out.push((c[2] << 6) | c[3]);
    }
    let rem = chunks.remainder();
    if rem.len() == 2 {
        out.push((rem[0] << 2) | (rem[1] >> 4));
    } else if rem.len() == 3 {
        out.push((rem[0] << 2) | (rem[1] >> 4));
        out.push((rem[1] << 4) | (rem[2] >> 2));
    }
    out
}

#[napi]
pub fn md5_hex(input: String) -> String {
    compute_md5_hex(input.as_bytes())
}

#[napi]
pub fn sign_bilibili_wbi(
    params: BTreeMap<String, String>,
    img_key: String,
    sub_key: String,
    wts_sec: u32,
) -> String {
    let raw = format!("{}{}", img_key, sub_key);
    let raw_bytes = raw.as_bytes();
    let mut mixin_key = String::with_capacity(32);
    for &idx in BILI_WBI_MIXIN.iter() {
        if let Some(&b) = raw_bytes.get(idx) {
            mixin_key.push(b as char);
        }
        if mixin_key.len() >= 32 {
            break;
        }
    }

    let mut sorted = params;
    sorted.insert("wts".to_string(), wts_sec.to_string());

    let mut parts = Vec::with_capacity(sorted.len());
    for (k, v) in sorted.iter() {
        parts.push(format!(
            "{}={}",
            encode_uri_component_std(k),
            encode_uri_component_wbi_val(v)
        ));
    }
    let query = parts.join("&");
    let w_rid = compute_md5_hex(format!("{}{}", query, mixin_key).as_bytes());
    format!("{}&w_rid={}", query, w_rid)
}

#[napi]
pub fn build_huya_anticode(
    stream_name: String,
    raw_anti_code: String,
    now_ms: i64,
    rand_offset: u32,
    ratio_bitrate: Option<String>,
    codec: Option<String>,
) -> String {
    let normalized = raw_anti_code.replace("&amp;", "&");
    let mut parsed = BTreeMap::new();
    for pair in normalized.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k_raw, v_raw) = pair.split_once('=').unwrap_or((pair, ""));
        // Match WHATWG URLSearchParams.get(): first occurrence wins
        parsed
            .entry(percent_decode_form(k_raw))
            .or_insert_with(|| percent_decode_form(v_raw));
    }

    let ws_time = format!("{:x}", (now_ms / 1000) + 21600);
    let uid_num: i64 = 1_460_000_000_000 + (rand_offset % 100_000_000) as i64;
    let uid = uid_num.to_string();
    let seqid = (uid_num + now_ms).to_string();
    let ctype = parsed
        .get("ctype")
        .filter(|s| !s.is_empty())
        .cloned()
        .unwrap_or_else(|| "huya_live".to_string());
    let t = parsed
        .get("t")
        .filter(|s| !s.is_empty())
        .cloned()
        .unwrap_or_else(|| "100".to_string());
    let fs = parsed
        .get("fs")
        .filter(|s| !s.is_empty())
        .cloned()
        .unwrap_or_else(|| "bgct".to_string());

    let mut ws_secret = parsed.get("wsSecret").cloned().unwrap_or_default();
    if let Some(fm_raw) = parsed.get("fm").filter(|s| !s.is_empty()) {
        // Match JS `try { decodeURIComponent(fmRaw) } catch { fmRaw }` (does NOT turn '+' into space!)
        let fm_decoded = decode_uri_component_strict(fm_raw).unwrap_or_else(|| fm_raw.clone());
        let decoded_bytes = decode_node_base64(&fm_decoded);
        let fm_str = String::from_utf8_lossy(&decoded_bytes);
        let prefix = fm_str.split('_').next().unwrap_or("");
        let ss = compute_md5_hex(format!("{}|{}|{}", seqid, ctype, t).as_bytes());
        ws_secret = compute_md5_hex(
            format!("{}_{}_{}_{}_{}", prefix, uid, stream_name, ss, ws_time).as_bytes(),
        );
    }

    let codec_val = codec.filter(|s| !s.is_empty()).unwrap_or_else(|| "264".to_string());
    let mut pairs = vec![
        ("wsSecret", ws_secret),
        ("wsTime", ws_time),
        ("seqid", seqid),
        ("ctype", ctype),
        ("ver", "1".to_string()),
        ("fs", fs),
        ("u", uid),
        ("t", t),
        ("sv", "2401090219".to_string()),
        ("sdk_sid", now_ms.to_string()),
        ("codec", codec_val),
    ];
    if let Some(ratio) = ratio_bitrate {
        if !ratio.is_empty() && ratio != "0" {
            pairs.push(("ratio", ratio));
        }
    }

    pairs
        .into_iter()
        .map(|(k, v)| format!("{}={}", encode_form_component(k), encode_form_component(&v)))
        .collect::<Vec<_>>()
        .join("&")
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;

    #[test]
    fn test_wbi_sign_deterministic_and_key_encoding() {
        let mut params = BTreeMap::new();
        params.insert("id".to_string(), "6".to_string());
        params.insert("type".to_string(), "0".to_string());
        let qs = sign_bilibili_wbi(
            params,
            "7cd084941338484aae1ad9425b84077c".to_string(),
            "4932caff0ff746eab6f01bf08b70ac45".to_string(),
            1700000000,
        );
        // mixin_key = "ea1db124af3c7062474693fa704f4ff8"
        let expected_rid = compute_md5_hex(b"id=6&type=0&wts=1700000000ea1db124af3c7062474693fa704f4ff8");
        assert_eq!(qs, format!("id=6&type=0&wts=1700000000&w_rid={}", expected_rid));

        // Key with '!' preserves '!' via encodeURIComponent, while value strips '!'
        let mut special = BTreeMap::new();
        special.insert("a!".to_string(), "b!c".to_string());
        let qs2 = sign_bilibili_wbi(
            special,
            "7cd084941338484aae1ad9425b84077c".to_string(),
            "4932caff0ff746eab6f01bf08b70ac45".to_string(),
            1700000000,
        );
        assert!(qs2.starts_with("a!=bc&wts=1700000000&w_rid="));
    }

    #[test]
    fn test_huya_anticode_plus_unpadded_and_duplicate_keys() {
        // Prefix bytes [0xfb, 0xef, 0xbe] -> base64 "++++" (contains '+'!)
        let raw_bytes = [0xfbu8, 0xef, 0xbe, b'_', b'$', b'0'];
        let fm_padded = base64::engine::general_purpose::STANDARD.encode(raw_bytes); // "++++XyQw"
        assert!(fm_padded.contains('+'));
        let fm_escaped_plus = fm_padded.replace('+', "%2B");
        let raw_single = format!(
            "wsSecret=old&fm={}&ctype=huya_pc_exe&ctype=override_ignored&fs=bgct&t=102",
            fm_escaped_plus
        );
        let out_single = build_huya_anticode(
            "teststream".to_string(),
            raw_single,
            1_700_000_000_000,
            12345,
            Some("2000".to_string()),
            None,
        );
        // Duplicate ctype must pick first ("huya_pc_exe"), not last
        assert!(out_single.contains("ctype=huya_pc_exe"));
        assert!(!out_single.contains("wsSecret=old"));

        // Double-escaped %252B must yield identical wsSecret as single-escaped %2B
        let raw_double = format!(
            "wsSecret=old&fm={}&ctype=huya_pc_exe&fs=bgct&t=102",
            fm_padded.replace('+', "%252B")
        );
        let out_double = build_huya_anticode(
            "teststream".to_string(),
            raw_double,
            1_700_000_000_000,
            12345,
            Some("2000".to_string()),
            None,
        );
        assert_eq!(out_single, out_double);

        // Unpadded Base64 ("YWJjX2Rl" trimmed of '=') must also decode identically to padded
        let padded = base64::engine::general_purpose::STANDARD.encode("DWq8BcJ3h6DJt6TY_$0_$1");
        let unpadded = padded.trim_end_matches('=');
        assert_ne!(padded, unpadded);
        let out_p = build_huya_anticode(
            "s1".to_string(),
            format!("fm={}&ctype=huya_live&t=100", padded),
            1_700_000_000_000,
            99,
            None,
            None,
        );
        let out_u = build_huya_anticode(
            "s1".to_string(),
            format!("fm={}&ctype=huya_live&t=100", unpadded),
            1_700_000_000_000,
            99,
            None,
            None,
        );
        assert_eq!(out_p, out_u);
    }
}
