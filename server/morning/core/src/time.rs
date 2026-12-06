//! Short relative times and country flags, for headline rows.

/// "just now", "5 min ago", "3 h ago", "yesterday", "4 d ago"; empty when unknown.
pub fn relative(now: i64, then: i64) -> String {
    if then <= 0 {
        return String::new();
    }
    let s = (now - then).max(0);
    match s {
        0..60 => "just now".into(),
        60..3600 => format!("{} min ago", s / 60),
        3600..86_400 => format!("{} h ago", s / 3600),
        86_400..172_800 => "yesterday".into(),
        _ => format!("{} d ago", s / 86_400),
    }
}

/// The flag emoji for a two-letter country code ("IN" -> 🇮🇳); empty if not a code.
pub fn flag(code: &str) -> String {
    if !crate::text::valid_country(code) {
        return String::new();
    }
    code.bytes().filter_map(|b| char::from_u32(0x1F1E6 + u32::from(b - b'A'))).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relative_times() {
        assert_eq!(relative(1000, 0), "");
        assert_eq!(relative(1000, 990), "just now");
        assert_eq!(relative(10_000, 10_000 - 300), "5 min ago");
        assert_eq!(relative(100_000, 100_000 - 7200), "2 h ago");
        assert_eq!(relative(200_000, 200_000 - 90_000), "yesterday");
        assert_eq!(relative(1_000_000, 1_000_000 - 4 * 86_400), "4 d ago");
        assert_eq!(flag("IN"), "🇮🇳");
        assert_eq!(flag("in"), "");
    }
}
