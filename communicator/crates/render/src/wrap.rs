//! Cutting text into lines of a width. Spaces always; Japanese also between characters, but not so that a line starts
//! with `、` or a closing bracket or ends with an opening one. Ported from frame-perf-overlay's `text_wrap.h`.

/// Kana, kanji and full-width signs: a line may break between them.
fn is_cjk(c: char) -> bool {
    matches!(u32::from(c),
        0x2E80..=0x2FDF | 0x3000..=0x30FF | 0x3130..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF
        | 0xFE30..=0xFE4F | 0xFF00..=0xFFEF | 0x20000..=0x2FFFF)
}

const NO_LINE_START: &str =
    "、。，．：；！？％・ー…‥々ゝゞヽヾ）］｝｠〉》」』】〕〗〙〟’”ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶ";
const NO_LINE_END: &str = "〈《「『【〔〖〘〝（［｛｟‘“";

/// The smallest piece that stays together: a word, or one Japanese character.
struct Atom {
    text: String,
    /// A space separates it from the one before (dropped where a line breaks).
    space: bool,
}

impl Atom {
    fn may_start_a_line_after(&self, before: &Atom) -> bool {
        self.space
            || !(self.text.starts_with(|c| NO_LINE_START.contains(c))
                || before.text.ends_with(|c| NO_LINE_END.contains(c)))
    }
}

fn atoms(text: &str) -> Vec<Atom> {
    let mut out: Vec<Atom> = Vec::new();
    for (w, word) in text.split_whitespace().enumerate() {
        let mut last_cjk = false;
        for (i, c) in word.chars().enumerate() {
            let cjk = is_cjk(c);
            match out.last_mut() {
                Some(atom) if i > 0 && !cjk && !last_cjk => atom.text.push(c),
                _ => out.push(Atom { text: c.to_string(), space: i == 0 && w > 0 }),
            }
            last_cjk = cjk;
        }
    }
    out
}

fn join(atoms: &[Atom]) -> String {
    let mut out = String::new();
    for (i, atom) in atoms.iter().enumerate() {
        if i > 0 && atom.space {
            out.push(' ');
        }
        out.push_str(&atom.text);
    }
    out
}

/// Greedy lines no wider than `max` by `measure`. A single word wider than that gets a line of its own.
pub fn wrap_lines(text: &str, max: f64, measure: impl Fn(&str) -> f64) -> Vec<String> {
    let mut lines = Vec::new();
    let mut line: Vec<Atom> = Vec::new();
    for atom in atoms(text) {
        line.push(atom);
        if line.len() == 1 || measure(&join(&line)) <= max {
            continue;
        }
        // Back to the last place a break is allowed.
        let at = (1..line.len()).rev().find(|&at| line[at].may_start_a_line_after(&line[at - 1]));
        if let Some(at) = at {
            let rest = line.split_off(at);
            lines.push(join(&line));
            line = rest;
        }
    }
    if !line.is_empty() {
        lines.push(join(&line));
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    fn by_chars(s: &str) -> f64 {
        s.chars().count() as f64
    }

    #[test]
    fn words_stay_whole_and_japanese_keeps_its_punctuation() {
        assert_eq!(wrap_lines("one two three", 8.0, by_chars), ["one two", "three"]);
        assert_eq!(wrap_lines("extraordinarily so", 5.0, by_chars), ["extraordinarily", "so"]);
        assert_eq!(wrap_lines("あいうえ。お", 4.0, by_chars), ["あいう", "え。お"]);
        assert_eq!(wrap_lines("あい「う」", 3.0, by_chars), ["あい", "「う」"]);
        assert!(wrap_lines("", 3.0, by_chars).is_empty());
    }
}
