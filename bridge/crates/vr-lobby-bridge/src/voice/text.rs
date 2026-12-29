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

/// What stands before an address: in writing without spaces that is the sentence it is in.
fn before_address(word: &str) -> Option<&str> {
    let at = ["http://", "https://"]
        .iter()
        .filter_map(|scheme| word.find(scheme))
        .min()
        .unwrap_or(word.len());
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
}
