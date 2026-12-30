//! Cutting text into lines of a width, at spaces.

/// Greedy lines no wider than `max` by `measure`. A single word wider than that gets a line of its own.
pub fn wrap_lines(text: &str, max: f64, measure: impl Fn(&str) -> f64) -> Vec<String> {
    let mut lines = Vec::new();
    let mut line = String::new();
    for word in text.split_whitespace() {
        if line.is_empty() {
            line = word.into();
            continue;
        }
        let longer = format!("{line} {word}");
        if measure(&longer) <= max {
            line = longer;
        } else {
            lines.push(std::mem::replace(&mut line, word.into()));
        }
    }
    if !line.is_empty() {
        lines.push(line);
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
    fn words_stay_whole() {
        assert_eq!(wrap_lines("one two three", 8.0, by_chars), ["one two", "three"]);
        assert_eq!(wrap_lines("extraordinarily so", 5.0, by_chars), ["extraordinarily", "so"]);
        assert!(wrap_lines("", 3.0, by_chars).is_empty());
    }
}
