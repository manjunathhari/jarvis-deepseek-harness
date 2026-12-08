//! Text rules: one clean line, and words for matching.

/// Bidi controls and invisible characters that can hide or reorder text. The zero-width
/// joiner and non-joiner stay: Indian scripts and emoji need them.
fn hidden(c: char) -> bool {
    matches!(c, '\u{200B}' | '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{2069}' | '\u{FEFF}')
}

/// One line of plain text: control and hidden characters dropped, runs of spaces made one,
/// trimmed, and cut to `max` characters.
pub fn clean_line(s: &str, max: usize) -> String {
    let mut out = String::new();
    let mut space = false;
    for c in s.chars() {
        if hidden(c) {
            continue;
        }
        if c.is_whitespace() || c.is_control() {
            space = !out.is_empty();
            continue;
        }
        if space {
            out.push(' ');
            space = false;
        }
        out.push(c);
    }
    out.chars().take(max).collect::<String>().trim_end().to_string()
}

/// Lowercase letters and digits only ("Clinic & Registry" -> "clinicregistry").
pub fn squash(s: &str) -> String {
    s.chars().flat_map(char::to_lowercase).filter(|c| c.is_alphanumeric()).collect()
}

const STOP: [&str; 30] = [
    "a", "an", "and", "are", "at", "do", "for", "from", "i", "in", "is", "it", "me", "my", "of", "on", "or", "the", "to", "what", "where", "which",
    "who", "with", "file", "find", "show", "about", "is", "s",
];

/// The words of a query or a line, lowercased, without little words.
pub fn words(s: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for w in s.split(|c: char| !c.is_alphanumeric()).map(str::to_lowercase) {
        if w.chars().count() < 2 || STOP.contains(&w.as_str()) || out.contains(&w) {
            continue;
        }
        out.push(w);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleans() {
        assert_eq!(clean_line("  a\n\tb \u{202E}c\u{200B}  ", 80), "a b c");
        assert_eq!(clean_line("क्‍ष", 10), "क्‍ष");
        assert_eq!(clean_line("abcdef", 3), "abc");
    }

    #[test]
    fn splits() {
        assert_eq!(words("Where is the LinkedIn banned-words list?"), vec!["linkedin", "banned", "words", "list"]);
        assert_eq!(squash("Clinic & Registry"), "clinicregistry");
    }
}
