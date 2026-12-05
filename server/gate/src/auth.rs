//! Who may pass the gate: a device token, plus (when configured) a Tailscale
//! identity check against the local tailscaled.

use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

pub struct DeviceToken {
    pub name: String,
    digest: [u8; 32],
}

fn digest(value: &str) -> [u8; 32] {
    Sha256::digest(value.as_bytes()).into()
}

/// Parse `name:token,name2:token2`. Tokens under 24 characters are refused.
pub fn parse_tokens(spec: &str) -> Result<Vec<DeviceToken>, String> {
    spec.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|entry| {
            let (name, token) = entry.split_once(':').ok_or("JARVIS_DEVICE_TOKENS entries must look like name:token")?;
            let name = name.trim();
            if name.is_empty() || name.len() > 64 || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || b == b'.') {
                return Err(format!("device name {name:?} must be 1 to 64 letters, digits, '.', '-' or '_'"));
            }
            if token.trim().len() < 24 {
                return Err(format!("device token for {name} is too short (24+ characters)"));
            }
            Ok(DeviceToken { name: name.to_string(), digest: digest(token.trim()) })
        })
        .collect()
}

/// The device name for an Authorization header, compared in constant time.
pub fn match_device<'a>(tokens: &'a [DeviceToken], authorization: Option<&str>) -> Option<&'a str> {
    let offered = digest(authorization?.strip_prefix("Bearer ")?.trim());
    let mut found = None;
    for token in tokens {
        if bool::from(token.digest.ct_eq(&offered)) && found.is_none() {
            found = Some(token.name.as_str());
        }
    }
    found
}

/// Ask tailscaled which tailnet login owns `ip:port`. None when it is not a tailnet peer.
pub async fn tailscale_whois(socket: &str, ip: std::net::IpAddr, port: u16) -> anyhow::Result<Option<String>> {
    let addr = match ip {
        std::net::IpAddr::V4(v4) => format!("{v4}:{port}"),
        std::net::IpAddr::V6(v6) => format!("[{v6}]:{port}"),
    };
    let mut stream = UnixStream::connect(socket).await?;
    let request = format!(
        "GET /localapi/v0/whois?addr={} HTTP/1.0\r\nHost: local-tailscaled.sock\r\n\r\n",
        addr.replace('[', "%5B").replace(']', "%5D").replace(':', "%3A")
    );
    stream.write_all(request.as_bytes()).await?;
    let mut response = Vec::new();
    tokio::time::timeout(std::time::Duration::from_secs(2), stream.read_to_end(&mut response)).await??;
    let text = String::from_utf8_lossy(&response);
    let Some((head, body)) = text.split_once("\r\n\r\n") else { return Ok(None) };
    if !head.starts_with("HTTP/1.0 200") && !head.starts_with("HTTP/1.1 200") {
        return Ok(None);
    }
    let json: serde_json::Value = serde_json::from_str(body)?;
    Ok(json.pointer("/UserProfile/LoginName").and_then(|v| v.as_str()).map(str::to_string))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_only_the_right_token() {
        let tokens = parse_tokens("pc:abcdefghijklmnopqrstuvwxyz,phone:zyxwvutsrqponmlkjihgfedcba").unwrap();
        assert_eq!(match_device(&tokens, Some("Bearer abcdefghijklmnopqrstuvwxyz")), Some("pc"));
        assert_eq!(match_device(&tokens, Some("Bearer zyxwvutsrqponmlkjihgfedcba")), Some("phone"));
        assert_eq!(match_device(&tokens, Some("Bearer nope")), None);
        assert_eq!(match_device(&tokens, Some("abcdefghijklmnopqrstuvwxyz")), None);
        assert_eq!(match_device(&tokens, None), None);
    }

    #[test]
    fn refuses_short_tokens() {
        assert!(parse_tokens("pc:short").is_err());
        assert!(parse_tokens("no-colon-here-but-very-long-indeed").is_err());
        // The name travels to the relay in a header, so it must be plain.
        assert!(parse_tokens("my phone:abcdefghijklmnopqrstuvwxyz").is_err());
        assert!(parse_tokens(":abcdefghijklmnopqrstuvwxyz").is_err());
        assert!(parse_tokens("phone-pixel_8.a:abcdefghijklmnopqrstuvwxyz").is_ok());
    }
}
