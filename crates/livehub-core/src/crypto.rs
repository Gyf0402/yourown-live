use base64::Engine;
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

fn encode_uri_component_wbi(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for b in input.bytes() {
        // Bilibili WBI strips !'()* before URI encoding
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

fn percent_decode(input: &str) -> String {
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
            encode_uri_component_wbi(k),
            encode_uri_component_wbi(v)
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
        if let Some((k, v)) = pair.split_once('=') {
            parsed.insert(percent_decode(k), percent_decode(v));
        }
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
        let fm_unquoted = percent_decode(fm_raw);
        if let Ok(decoded_bytes) = base64::engine::general_purpose::STANDARD.decode(fm_unquoted.trim()) {
            let fm_str = String::from_utf8_lossy(&decoded_bytes);
            let prefix = fm_str.split('_').next().unwrap_or("");
            let ss = compute_md5_hex(format!("{}|{}|{}", seqid, ctype, t).as_bytes());
            ws_secret = compute_md5_hex(
                format!("{}_{}_{}_{}_{}", prefix, uid, stream_name, ss, ws_time).as_bytes(),
            );
        }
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

    #[test]
    fn test_wbi_sign_deterministic() {
        let mut params = BTreeMap::new();
        params.insert("id".to_string(), "6".to_string());
        params.insert("type".to_string(), "0".to_string());
        let qs = sign_bilibili_wbi(
            params,
            "7cd084941338484aae1ad9425b84077c".to_string(),
            "4932caff0ff746eab6f01bf08b70ac45".to_string(),
            1700000000,
        );
        assert!(qs.starts_with("id=6&type=0&wts=1700000000&w_rid="));
        assert_eq!(qs.split("w_rid=").nth(1).unwrap().len(), 32);
    }

    #[test]
    fn test_huya_anticode() {
        let fm_b64 = base64::engine::general_purpose::STANDARD.encode("DWq8BcJ3h6DJt6TY_$0_$1_$2_$3");
        let raw = format!("wsSecret=old&wsTime=65000000&fm={}&ctype=huya_live&fs=bgct&t=100", fm_b64);
        let out = build_huya_anticode("teststream".to_string(), raw, 1_700_000_000_000, 12345, Some("2000".to_string()), None);
        assert!(out.contains("wsSecret="));
        assert!(!out.contains("wsSecret=old"));
        assert!(out.contains("ratio=2000"));
        assert!(out.contains("codec=264"));
    }
}
