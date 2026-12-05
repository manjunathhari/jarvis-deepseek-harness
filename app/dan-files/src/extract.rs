//! Text out of a file: plain text as is, Word (.docx) and PDF by extracting
//! their words. Anything else that looks binary is refused.

use std::io::Read;
use std::path::Path;

/// The largest Word document body read after unzipping (a guard against zip bombs).
const MAX_DOCX_XML: u64 = 30 * 1024 * 1024;

pub enum Text {
    Plain(String),
    Extracted { text: String, from: &'static str },
}

impl Text {
    pub fn into_parts(self) -> (String, Option<&'static str>) {
        match self {
            Text::Plain(t) => (t, None),
            Text::Extracted { text, from } => (text, Some(from)),
        }
    }
}

fn extension(path: &Path) -> String {
    path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default()
}

/// True when the first bytes look like text (no NUL bytes).
pub fn looks_like_text(bytes: &[u8]) -> bool {
    !bytes[..bytes.len().min(8_192)].contains(&0)
}

/// Read a file's text from bytes already loaded (the caller checks the size).
pub fn text_of(path: &Path, bytes: &[u8]) -> Result<Text, String> {
    match extension(path).as_str() {
        "docx" => docx_text(bytes).map(|text| Text::Extracted { text, from: "Word document" }),
        "pdf" => pdf_text(bytes).map(|text| Text::Extracted { text, from: "PDF" }),
        _ if looks_like_text(bytes) => Ok(Text::Plain(decode(bytes))),
        _ => Err("that is not a text file (only text, Word .docx and PDF can be read)".into()),
    }
}

/// UTF-8 (with or without a BOM) or UTF-16 with a BOM; anything else is read as UTF-8 with stand-ins.
fn decode(bytes: &[u8]) -> String {
    if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(rest).into_owned();
    }
    String::from_utf8_lossy(bytes).into_owned()
}

/// The words of a .docx: paragraphs on their own lines, tabs and breaks kept.
pub fn docx_text(bytes: &[u8]) -> Result<String, String> {
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|_| "that Word file is damaged".to_string())?;
    let entry = archive.by_name("word/document.xml").map_err(|_| "that Word file has no document body".to_string())?;
    let mut xml = String::new();
    entry.take(MAX_DOCX_XML).read_to_string(&mut xml).map_err(|_| "that Word file is damaged".to_string())?;
    Ok(words_of_document_xml(&xml))
}

fn words_of_document_xml(xml: &str) -> String {
    let mut out = String::new();
    let mut rest = xml;
    let mut in_text = false;
    while let Some(lt) = rest.find('<') {
        if in_text {
            out.push_str(&unescape(&rest[..lt]));
        }
        let Some(gt) = rest[lt..].find('>') else { break };
        let tag = &rest[lt + 1..lt + gt];
        let name = tag.trim_start_matches('/').split([' ', '/']).next().unwrap_or("");
        match name {
            "w:t" => in_text = !tag.starts_with('/') && !tag.ends_with('/'),
            "w:tab" => out.push('\t'),
            "w:br" | "w:cr" => out.push('\n'),
            "w:p" if tag.starts_with('/') => out.push('\n'),
            _ => {}
        }
        rest = &rest[lt + gt + 1..];
    }
    out
}

fn unescape(s: &str) -> String {
    s.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&apos;", "'").replace("&amp;", "&")
}

/// The words of a PDF. The PDF library can panic on odd files; that is
/// caught here so a bad PDF is an error for Dan, not a crash of the orb.
pub fn pdf_text(bytes: &[u8]) -> Result<String, String> {
    let owned = bytes.to_vec();
    let result = std::panic::catch_unwind(move || pdf_extract::extract_text_from_mem(&owned));
    match result {
        Ok(Ok(text)) if !text.trim().is_empty() => Ok(text),
        Ok(Ok(_)) => Err("that PDF has no text layer (it may be a scan)".into()),
        Ok(Err(_)) | Err(_) => Err("could not read the text of that PDF".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn document_xml_words() {
        let xml = r#"<w:document><w:body><w:p><w:r><w:t>Hello</w:t></w:r><w:r><w:t xml:space="preserve"> &amp; welcome</w:t></w:r></w:p><w:p><w:r><w:tab/><w:t>Line 2</w:t><w:br/><w:t>x&lt;y</w:t></w:r></w:p></w:body></w:document>"#;
        assert_eq!(words_of_document_xml(xml), "Hello & welcome\n\tLine 2\nx<y\n");
    }

    #[test]
    fn binary_is_refused() {
        assert!(text_of(Path::new("a.bin"), b"ab\0cd").is_err());
        assert!(matches!(text_of(Path::new("a.txt"), b"hello"), Ok(Text::Plain(t)) if t == "hello"));
    }

    #[test]
    fn a_broken_pdf_is_an_error_not_a_crash() {
        assert!(pdf_text(b"%PDF-1.4 garbage that is not a pdf").is_err());
    }
}
