//! What a voice should say of what an agent wrote.

use vr_lobby_agent_ui::utf16_prefix;

/// What is said aloud at most: a caption is short, and so is its sound.
pub const MAX_SPOKEN_CHARS: usize = 600;

/// `[words](address)` as its words.
fn links_as_words(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find('[') {
        let after = &rest[start + 1..];
        let link = after.find("](").and_then(|middle| {
            let label = &after[..middle];
            let address = &after[middle + 2..];
            if label.contains(']') {
                return None;
            }
            address.find(')').map(|end| (label, &address[end + 1..]))
        });
        match link {
            Some((label, tail)) => {
                out.push_str(&rest[..start]);
                out.push_str(label);
                rest = tail;
            }
            None => {
                out.push_str(&rest[..=start]);
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// Whether `text` contains a URL scheme, bare `www.` address, or Markdown link `[label](target)`.
pub fn contains_link(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    for scheme in ["http://", "https://", "file://", "ftp://"] {
        if lower.contains(scheme) {
            return true;
        }
    }
    if has_bare_www(&lower) {
        return true;
    }
    has_markdown_link(text)
}

fn has_bare_www(lower: &str) -> bool {
    let mut from = 0;
    while let Some(rel) = lower[from..].find("www.") {
        let at = from + rel;
        let boundary = lower[..at]
            .chars()
            .next_back()
            .is_none_or(|c| c.is_whitespace() || matches!(c, '(' | '[' | '<' | '"' | '\''));
        if boundary {
            let after = &lower[at + 4..];
            let host = after
                .split(|c: char| c.is_whitespace() || matches!(c, ')' | ']' | '>' | '"' | '\''))
                .next()
                .unwrap_or("");
            if host
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphanumeric())
                && let Some((_, tail)) = host.split_once('.')
                && tail.chars().any(|c| c.is_ascii_alphabetic())
            {
                return true;
            }
        }
        from = at + 4;
    }
    false
}

fn has_markdown_link(text: &str) -> bool {
    let mut rest = text;
    while let Some(start) = rest.find('[') {
        let after = &rest[start + 1..];
        let found = after.find("](").and_then(|middle| {
            let label = &after[..middle];
            let address = &after[middle + 2..];
            if label.contains(']') || label.contains('[') {
                return None;
            }
            address.find(')').map(|end| &address[..end])
        });
        if let Some(target) = found
            && !target.trim().is_empty()
        {
            return true;
        }
        rest = after;
    }
    false
}

/// What stands before an address: in writing without spaces that is the sentence it is in.
fn before_address(word: &str) -> Option<&str> {
    let lower = word.to_ascii_lowercase();
    let scheme_at = ["http://", "https://", "file://", "ftp://"]
        .iter()
        .filter_map(|scheme| lower.find(scheme))
        .min();
    let www_at = {
        let mut found = None;
        let mut from = 0;
        while let Some(rel) = lower[from..].find("www.") {
            let at = from + rel;
            let boundary = lower[..at]
                .chars()
                .next_back()
                .is_none_or(|c| matches!(c, '(' | '[' | '<' | '"' | '\''));
            let host = lower[at + 4..]
                .split([')', ']', '>', '"', '\''])
                .next()
                .unwrap_or("");
            if boundary
                && host
                    .chars()
                    .next()
                    .is_some_and(|c| c.is_ascii_alphanumeric())
                && host
                    .split_once('.')
                    .is_some_and(|(_, tail)| tail.chars().any(|c| c.is_ascii_alphabetic()))
            {
                found = Some(at);
                break;
            }
            from = at + 4;
        }
        found
    };
    let at = match (scheme_at, www_at) {
        (Some(a), Some(b)) => a.min(b),
        (Some(a), None) | (None, Some(a)) => a,
        (None, None) => word.len(),
    };
    // Map byte offset in `lower` back only when lengths match (ASCII prefix safe; otherwise keep word).
    if at < word.len() && lower.len() != word.len() {
        return Some(word);
    }
    (at > 0).then(|| &word[..at])
}

/// No markup, no code blocks, no addresses spelt out, one line.
pub fn spoken_text(text: &str) -> String {
    // Every second piece between fences is inside a block; a fence that is never closed opens none.
    let pieces: Vec<&str> = text.split("```").collect();
    let unclosed = pieces.len().is_multiple_of(2);
    let plain = pieces
        .iter()
        .enumerate()
        .filter(|(i, _)| i % 2 == 0 || (unclosed && *i + 1 == pieces.len()))
        .map(|(_, p)| *p)
        .collect::<Vec<_>>()
        .join(" ");
    let marked = links_as_words(&plain)
        .split_whitespace()
        .filter_map(before_address)
        .collect::<Vec<_>>()
        .join(" ");
    // Emphasis goes without a trace, so that no space is left before a comma; what stood between
    // things leaves one.
    let bare: String = marked
        .chars()
        .filter(|c| !matches!(c, '*' | '_' | '~' | '`'))
        .map(|c| {
            if matches!(c, '#' | '>' | '|') || c.is_control() {
                ' '
            } else {
                c
            }
        })
        .collect();
    let line = bare.split_whitespace().collect::<Vec<_>>().join(" ");
    utf16_prefix(&line, MAX_SPOKEN_CHARS).to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn markup_and_addresses_are_not_said() {
        for (written, said) in [
            ("**Done**, the _ball_ is `red`.", "Done, the ball is red."),
            (
                "See [the guide](https://example.org/a_b).",
                "See the guide.",
            ),
            ("It is at https://example.org/x now", "It is at now"),
            ("It is at HTTP://example.org/x now", "It is at now"),
            ("Open file:///tmp/a.rs now", "Open now"),
            ("Visit www.example.org/docs now", "Visit now"),
            ("詳しくはhttps://example.org/を見て", "詳しくは"),
            ("# Plan\n\n> one | two", "Plan one two"),
            ("Run:\n```sh\nrm -r x\n```\nthen look", "Run: then look"),
            ("half ``` open", "half open"),
            ("[a] and [b](c)", "[a] and b"),
            ("  \n ``` x ``` ", ""),
        ] {
            assert_eq!(spoken_text(written), said, "{written:?}");
        }
        assert_eq!(spoken_text(&"é ".repeat(1000)).chars().count(), 600);
    }

    #[test]
    fn links_are_detected_and_plain_text_is_allowed() {
        for with_link in [
            "https://example.com",
            "See HTTP://example.com/a",
            "file:///Users/a/b.ts",
            "ftp://example.com/file",
            "Check www.example.com",
            "Visit (www.example.org/path)",
            "Read [the docs](https://example.com)",
            "Look at [text.rs](/abs/text.rs)",
        ] {
            assert!(contains_link(with_link), "expected link in {with_link:?}");
        }
        for plain in [
            "Done, the ball is red.",
            "Items in [array] look good.",
            "Notes (parens) and v1.2.3 are fine.",
            "Path a/b is not a URL.",
            "Empty link []() is ignored.",
            "Whitespace link [a](   ) is ignored.",
            "Not www. alone or www.123",
        ] {
            assert!(!contains_link(plain), "unexpected link in {plain:?}");
        }
    }
}
