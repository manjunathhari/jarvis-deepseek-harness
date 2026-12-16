//! Files from the message box (docs/uploads.md). The page reads the file (a picture is
//! shrunk first) and hands it here as base64; this checks it and turns it into the frames the
//! link sends: `upload.start`, then `upload.chunk`s with the last one marked. The gate and the
//! server check every frame again.

use serde_json::{json, Value};

/// Files one message may carry.
pub const MAX_FILES: usize = 10;
/// Largest file, as the server takes it.
pub const MAX_BYTES: usize = 25 * 1024 * 1024;
/// Base64 characters in one chunk: 45,000 bytes, inside the gate's 64 KB frame.
pub const CHUNK_CHARS: usize = 60_000;

/// An upload id: "up-" and 32 lowercase hex digits.
pub fn id_ok(s: &str) -> bool {
    s.len() == 35 && s.starts_with("up-") && s[3..].bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn name_ok(s: &str) -> bool {
    let n = s.chars().count();
    (1..=200).contains(&n) && s.trim() == s && !s.chars().any(|c| c.is_control() || c == '/' || c == '\\') && s != "." && s != ".."
}

/// The file's own name, without any folder the picker added, and cut to 200 characters.
pub fn clean_name(name: &str) -> String {
    let last = name.rsplit(['/', '\\']).next().unwrap_or("");
    let kept: String = last.chars().filter(|c| !c.is_control()).take(200).collect();
    let kept = kept.trim().to_string();
    if kept.is_empty() || kept == "." || kept == ".." { "file".into() } else { kept }
}

fn mime_ok(s: &str) -> bool {
    s.len() <= 100 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"/.+-_".contains(&b))
}

/// Bytes a base64 text decodes to, or None when it is not plain base64.
fn decoded_len(data: &str) -> Option<usize> {
    if data.is_empty() || data.len() % 4 != 0 {
        return None;
    }
    let pad = data.bytes().rev().take_while(|b| *b == b'=').count();
    let body = &data[..data.len() - pad];
    if pad > 2 || !body.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/') {
        return None;
    }
    Some(data.len() / 4 * 3 - pad)
}

/// All the frames for one file, the start first. Errors are for the user.
pub fn frames(name: &str, mime: &str, data: &str) -> Result<Vec<Value>, String> {
    let name = clean_name(name);
    if !name_ok(&name) {
        return Err("That file name can't be sent.".into());
    }
    let mime = if mime_ok(mime) && !mime.is_empty() { mime } else { "application/octet-stream" };
    let data = data.split_once(";base64,").map(|(_, d)| d).unwrap_or(data);
    let size = decoded_len(data).ok_or("That file could not be read.")?;
    if size == 0 {
        return Err("That file is empty.".into());
    }
    if size > MAX_BYTES {
        return Err("Files can be at most 25 MB.".into());
    }
    let id = format!("up-{}", uuid::Uuid::new_v4().simple());
    let mut out = vec![json!({ "v": 1, "type": "upload.start", "uploadId": id, "name": name, "mime": mime, "size": size })];
    let count = data.len().div_ceil(CHUNK_CHARS);
    for seq in 0..count {
        let part = &data[seq * CHUNK_CHARS..((seq + 1) * CHUNK_CHARS).min(data.len())];
        let mut chunk = json!({ "v": 1, "type": "upload.chunk", "uploadId": id, "seq": seq, "data": part });
        if seq + 1 == count {
            chunk["last"] = json!(true);
        }
        out.push(chunk);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_becomes_a_start_and_marked_chunks() {
        let data = "QUJD".repeat(40_000); // 120,000 bytes
        let f = frames("C:\\Users\\me\\bill.pdf", "application/pdf", &data).unwrap();
        assert_eq!(f[0]["type"], "upload.start");
        assert_eq!(f[0]["name"], "bill.pdf");
        assert_eq!(f[0]["size"], 120_000);
        assert!(id_ok(f[0]["uploadId"].as_str().unwrap()));
        assert_eq!(f.len(), 1 + 3);
        assert!(f[1..].iter().all(|c| c["data"].as_str().unwrap().len() <= CHUNK_CHARS && c["data"].as_str().unwrap().len() % 4 == 0));
        assert_eq!(f[3]["last"], true);
        assert!(f[1].get("last").is_none());
        let joined: String = f[1..].iter().map(|c| c["data"].as_str().unwrap()).collect();
        assert_eq!(joined, data);
    }

    #[test]
    fn data_urls_odd_names_and_bad_input() {
        let f = frames("photo.jpg", "image/jpeg", "data:image/jpeg;base64,aGk=").unwrap();
        assert_eq!(f[0]["size"], 2);
        assert_eq!(frames("../", "x", "aGk=").unwrap()[0]["name"], "file");
        assert_eq!(frames("a.bin", "evil type\n", "aGk=").unwrap()[0]["mime"], "application/octet-stream");
        assert!(frames("a.txt", "text/plain", "not base64!").is_err());
        assert!(frames("a.txt", "text/plain", "").is_err());
        assert!(!id_ok("up-XYZ"));
    }
}
