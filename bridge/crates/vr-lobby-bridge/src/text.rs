//! Everything an agent writes is shown to the player as plain text. These take out what could make
//! it look like something else: control characters, zero-width characters and bidirectional
//! controls, the same set as `protocol/agent-ui.md` §3. Lengths are counted in UTF-16 code units,
//! as the page counts them.

use vr_lobby_agent_ui::{sanitize_text, utf16_len, utf16_prefix};

/// At most `max` units, never ending in half a character, marked with `…` when cut.
pub fn clip(text: &str, max: usize) -> String {
    if utf16_len(text) <= max {
        return text.into();
    }
    format!("{}…", utf16_prefix(text, max.saturating_sub(1)))
}

/// Text of several lines: line breaks stay, everything hidden goes.
pub fn clean_text(value: &str, max: usize) -> String {
    // Cut before cleaning, so that a huge string costs no more than what is kept of it.
    let value = utf16_prefix(value, max.saturating_mul(2));
    let unix = value.replace("\r\n", "\n").replace('\r', "\n");
    clip(&sanitize_text(&unix, true), max)
}

/// One line: line breaks and tabs become a blank.
pub fn clean_line(value: &str, max: usize) -> String {
    let value = utf16_prefix(value, max.saturating_mul(2));
    let mut line = String::with_capacity(value.len());
    let mut in_break = false;
    for c in value.chars() {
        if matches!(c, '\t' | '\n' | '\r' | '\u{2028}' | '\u{2029}') {
            if !in_break {
                line.push(' ');
            }
            in_break = true;
        } else {
            in_break = false;
            line.push(c);
        }
    }
    clip(sanitize_text(&line, false).trim(), max)
}

/// What an agent is told about a picture that comes with a request.
pub const PICTURE_NOTE: &str = "The attached picture is what the player saw when they took it; words such as \"this\" or \"that\" likely mean something in it.";

/// [`PICTURE_NOTE`], naming the stored picture id when it was kept for `lobby_get_picture`.
pub fn picture_note(id: Option<&str>) -> String {
    match id {
        Some(id) => format!(
            "{PICTURE_NOTE} Saved as \"{id}\"; call lobby_get_picture to fetch its download URL or raw bytes for sharing."
        ),
        None => PICTURE_NOTE.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hidden_characters_go_and_long_text_is_marked() {
        assert_eq!(clean_line("  a\r\n\tb\u{202e}c\u{200b}  ", 100), "a bc");
        assert_eq!(clean_text("a\r\nb\rc\u{7}", 100), "a\nb\nc");
        assert_eq!(clip("abcdef", 4), "abc…");
        // A character of two units is never cut in half.
        assert_eq!(clip("ab😀cd", 4), "ab…");
        assert_eq!(picture_note(None), PICTURE_NOTE);
        assert!(picture_note(Some("pic-7")).contains("Saved as \"pic-7\""));
        assert!(picture_note(Some("pic-7")).contains("lobby_get_picture"));
    }
}
