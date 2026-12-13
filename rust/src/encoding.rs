//! Byte ↔ text conversion.
//!
//! Same set the Node build advertises: utf8/ascii/latin1/gbk/gb2312/gb18030/
//! big5/shift_jis/euc-kr plus the two binary flavours (hex/base64).

use base64::Engine as _;
use encoding_rs::{BIG5, EUC_KR, GB18030, GBK, SHIFT_JIS, UTF_8};

/// Decode bytes into the display string for one frame.
pub fn decode(bytes: &[u8], encoding: &str) -> String {
    match encoding.to_ascii_lowercase().as_str() {
        "hex" | "binary" => hex_upper(bytes),
        "base64" => base64::engine::general_purpose::STANDARD.encode(bytes),
        "ascii" => bytes
            .iter()
            .map(|b| if *b < 0x80 { *b as char } else { '.' })
            .collect::<String>(),
        "latin1" | "iso-8859-1" => bytes.iter().map(|&b| b as char).collect::<String>(),
        "gbk" => GBK.decode_without_bom_handling(bytes).0.into_owned(),
        "gb2312" => GBK.decode_without_bom_handling(bytes).0.into_owned(),
        "gb18030" => GB18030.decode_without_bom_handling(bytes).0.into_owned(),
        "big5" => BIG5.decode_without_bom_handling(bytes).0.into_owned(),
        "shift_jis" => SHIFT_JIS.decode_without_bom_handling(bytes).0.into_owned(),
        "euc-kr" => EUC_KR.decode_without_bom_handling(bytes).0.into_owned(),
        _ => UTF_8.decode_without_bom_handling(bytes).0.into_owned(),
    }
}

/// Fallible encode: validates hex and base64 inputs instead of silently dropping
/// invalid characters or sending 0 bytes.
pub fn try_encode(text: &str, encoding: &str) -> Result<Vec<u8>, String> {
    match encoding.to_ascii_lowercase().as_str() {
        "hex" | "binary" => parse_hex_strict(text),
        "base64" => base64::engine::general_purpose::STANDARD
            .decode(text.trim())
            .map_err(|e| format!("invalid base64 payload: {e}")),
        "latin1" | "iso-8859-1" => Ok(text
            .chars()
            .map(|c| if (c as u32) < 256 { c as u8 } else { b'?' })
            .collect()),
        "gbk" | "gb2312" => Ok(GBK.encode(text).0.into_owned()),
        "gb18030" => Ok(GB18030.encode(text).0.into_owned()),
        "big5" => Ok(BIG5.encode(text).0.into_owned()),
        "shift_jis" => Ok(SHIFT_JIS.encode(text).0.into_owned()),
        "euc-kr" => Ok(EUC_KR.encode(text).0.into_owned()),
        _ => Ok(text.as_bytes().to_vec()),
    }
}

/// Encode user input into bytes for the port.
#[allow(dead_code)]
pub fn encode(text: &str, encoding: &str) -> Vec<u8> {
    try_encode(text, encoding).unwrap_or_default()
}

pub fn hex_upper(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push_str(&format!("{:02X}", b));
    }
    out
}

/// Strict hex parser supporting whitespace and optional `0x`/`0X` prefixes
/// (e.g. `"0x41 0x42"`, `"0x4142"`, `"41 42"`). Rejects odd nibble counts or
/// non-hex characters instead of silently truncating.
pub fn parse_hex_strict(text: &str) -> Result<Vec<u8>, String> {
    let mut cleaned = String::with_capacity(text.len());
    for token in text.split_whitespace() {
        let stripped = token
            .strip_prefix("0x")
            .or_else(|| token.strip_prefix("0X"))
            .unwrap_or(token);
        cleaned.push_str(stripped);
    }
    if cleaned.len() % 2 != 0 {
        return Err(format!(
            "invalid hex payload: odd number of hex digits ({})",
            cleaned.len()
        ));
    }
    let bytes = cleaned.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    let mut i = 0;
    while i < bytes.len() {
        let hi = (bytes[i] as char).to_digit(16);
        let lo = (bytes[i + 1] as char).to_digit(16);
        match (hi, lo) {
            (Some(h), Some(l)) => out.push(((h << 4) | l) as u8),
            _ => {
                return Err(format!(
                    "invalid hex byte '{}' at offset {i}",
                    &cleaned[i..i + 2]
                ));
            }
        }
        i += 2;
    }
    Ok(out)
}

pub fn parse_hex(text: &str) -> Vec<u8> {
    parse_hex_strict(text).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gbk_round_trip() {
        let text = "温度过高";
        let bytes = encode(text, "gbk");
        assert_eq!(bytes.len(), text.chars().count() * 2);
        assert_eq!(decode(&bytes, "gbk"), text);
    }

    #[test]
    fn hex_round_trip_and_strict_validation() {
        assert_eq!(hex_upper(&[0x4c, 0x49]), "4C49");
        assert_eq!(parse_hex("4C 49"), vec![0x4c, 0x49]);
        assert_eq!(parse_hex_strict("0x41 0x42").unwrap(), vec![0x41, 0x42]);
        assert!(parse_hex_strict("41 ZZ 42").is_err());
        assert!(parse_hex_strict("41A").is_err());
        assert!(try_encode("!!!not-base64!!!", "base64").is_err());
    }

    #[test]
    fn latin1_round_trips_high_bytes() {
        let raw: Vec<u8> = (0x80..=0x9F).collect();
        let text = decode(&raw, "latin1");
        assert_eq!(try_encode(&text, "latin1").unwrap(), raw);
    }
}
