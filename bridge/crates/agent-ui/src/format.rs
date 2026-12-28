//! Values and text as the panel shows them, exactly as the JavaScript client does it.

use serde_json::{Map, Number, Value};

/// What a missing or unfitting value is shown as.
pub const MISSING: &str = "\u{2014}";

fn is_stripped(c: char) -> bool {
    matches!(c,
        '\u{0}'..='\u{1f}' | '\u{7f}'..='\u{9f}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}'
        | '\u{2060}'..='\u{2069}' | '\u{feff}')
}

/// Removes control, zero-width and bidirectional control characters (contract §3).
/// `keep_newlines` is only for the `text` of a `text` node and a prompt.
pub fn sanitize_text(text: &str, keep_newlines: bool) -> String {
    text.chars()
        .filter(|&c| !is_stripped(c) || (keep_newlines && c == '\n'))
        .collect()
}

/// The length of `text` as JavaScript counts it, in UTF-16 code units.
pub fn utf16_len(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}

/// The longest start of `text` with at most `max` UTF-16 code units; never splits a character.
pub fn utf16_prefix(text: &str, max: usize) -> &str {
    let mut units = 0;
    for (at, c) in text.char_indices() {
        units += c.len_utf16();
        if units > max {
            return &text[..at];
        }
    }
    text
}

/// `Math.round`: halves go towards positive infinity.
fn js_round(x: f64) -> f64 {
    let floor = x.floor();
    if x - floor >= 0.5 { floor + 1.0 } else { floor }
}

/// `String(number)`, per ECMAScript's Number::toString.
pub fn js_number(x: f64) -> String {
    if x.is_nan() {
        return "NaN".into();
    }
    if x == 0.0 {
        return "0".into();
    }
    if x.is_infinite() {
        return if x > 0.0 { "Infinity" } else { "-Infinity" }.into();
    }
    // `{:e}` gives the shortest digits that read back as the same number.
    let sci = format!("{:e}", x.abs());
    let (mantissa, exponent) = sci
        .split_once('e')
        .expect("scientific notation has an exponent");
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let k = digits.len() as i32;
    let n = exponent
        .parse::<i32>()
        .expect("an exponent is a whole number")
        + 1;
    let body = if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat((-n) as usize))
    } else {
        let e = n - 1;
        let sign = if e < 0 { '-' } else { '+' };
        let head = if k == 1 {
            digits.clone()
        } else {
            format!("{}.{}", &digits[..1], &digits[1..])
        };
        format!("{head}e{sign}{}", e.abs())
    };
    if x < 0.0 { format!("-{body}") } else { body }
}

/// `number.toFixed(1)`: ties go away from zero, where Rust's formatting rounds them to even.
fn to_fixed_1(x: f64) -> String {
    if x.abs() >= 1e21 {
        return js_number(x);
    }
    let magnitude = x.abs();
    // Only a number ending in .25 or .75 lies exactly between two tenths.
    let quarters = magnitude * 4.0;
    let tie = quarters.fract() == 0.0 && (quarters % 2.0) == 1.0;
    let body = if tie {
        let tenths = (magnitude * 10.0).ceil();
        format!(
            "{}.{}",
            js_number((tenths / 10.0).floor()),
            (tenths % 10.0) as u8
        )
    } else {
        format!("{magnitude:.1}")
    };
    if x < 0.0 { format!("-{body}") } else { body }
}

/// A state value as the panel shows it (contract §3, `format`). An unknown format counts as
/// `text`; `None` is a missing value.
pub fn format_value(value: Option<&Value>, format: &str) -> String {
    let numeric = matches!(format, "integer" | "decimal1" | "percent" | "duration");
    match value {
        Some(Value::Number(n)) => {
            let Some(x) = n.as_f64().filter(|x| x.is_finite()) else {
                return MISSING.into();
            };
            match format {
                "integer" => js_number(js_round(x) + 0.0),
                "decimal1" => {
                    let text = to_fixed_1(x);
                    if text == "-0.0" { "0.0".into() } else { text }
                }
                "percent" => format!("{}%", js_number(js_round(x * 100.0) + 0.0)),
                "duration" => {
                    let total = x.ceil().max(0.0);
                    let s = total % 60.0;
                    let m = (total / 60.0).floor() % 60.0;
                    let h = (total / 3600.0).floor();
                    let two = |n: f64| format!("{:0>2}", js_number(n));
                    if h > 0.0 {
                        format!("{}:{}:{}", js_number(h), two(m), two(s))
                    } else {
                        format!("{}:{}", js_number(m), two(s))
                    }
                }
                _ => js_number(js_round(x * 1000.0) / 1000.0 + 0.0),
            }
        }
        Some(Value::String(text)) if !numeric => text.clone(),
        Some(Value::Bool(b)) if !numeric => b.to_string(),
        _ => MISSING.into(),
    }
}

/// The largest whole number a JavaScript number holds exactly.
const MAX_SAFE: f64 = 9_007_199_254_740_992.0;

/// A number as JSON written by JavaScript would read back: `1.0` and `-0` become `1` and `0`.
pub fn canonical_number(n: &Number) -> Number {
    match n.as_f64() {
        Some(x) if n.is_f64() && x.fract() == 0.0 && x.abs() < MAX_SAFE => Number::from(x as i64),
        _ => n.clone(),
    }
}

/// `value` with every number in its canonical form. The caller bounds the depth ([`too_deep`]).
pub fn canonical(value: &Value) -> Value {
    match value {
        Value::Number(n) => Value::Number(canonical_number(n)),
        Value::Array(items) => Value::Array(items.iter().map(canonical).collect()),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), canonical(v)))
                .collect::<Map<_, _>>(),
        ),
        other => other.clone(),
    }
}

/// Deeper nesting than this is refused, so that nothing here can overflow the stack. It is the
/// depth `serde_json` reads.
pub const MAX_JSON_DEPTH: usize = 128;

/// True when `value` is nested more than [`MAX_JSON_DEPTH`] deep. Does not recurse.
pub fn too_deep(value: &Value) -> bool {
    let mut stack = vec![(value, 0usize)];
    while let Some((value, depth)) = stack.pop() {
        if depth > MAX_JSON_DEPTH {
            return true;
        }
        match value {
            Value::Array(items) => stack.extend(items.iter().map(|v| (v, depth + 1))),
            Value::Object(map) => stack.extend(map.values().map(|v| (v, depth + 1))),
            _ => {}
        }
    }
    false
}

/// The size of `value` as compact JSON in bytes; `None` when it is nested too deeply.
pub fn json_bytes(value: &Value) -> Option<usize> {
    if too_deep(value) {
        return None;
    }
    serde_json::to_string(&canonical(value))
        .ok()
        .map(|s| s.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn numbers_read_as_javascript_writes_them() {
        let cases = [
            (0.0, "0"),
            (-0.0, "0"),
            (1.5, "1.5"),
            (-1234.5, "-1234.5"),
            (1e21, "1e+21"),
            (1e20, "100000000000000000000"),
            (1e-6, "0.000001"),
            (1e-7, "1e-7"),
            (1.25e-9, "1.25e-9"),
            (0.1 + 0.2, "0.30000000000000004"),
        ];
        for (x, text) in cases {
            assert_eq!(js_number(x), text);
        }
    }

    #[test]
    fn ties_round_like_to_fixed() {
        for (x, text) in [
            (1.25, "1.3"),
            (1.75, "1.8"),
            (-1.25, "-1.3"),
            (0.25, "0.3"),
            (9.75, "9.8"),
            (1.05, "1.1"),
            (1.35, "1.4"),
            (-0.04, "0.0"),
        ] {
            assert_eq!(format_value(Some(&json!(x)), "decimal1"), text, "{x}");
        }
    }

    #[test]
    fn depth_is_bounded_without_recursion() {
        let mut value = json!(1);
        for _ in 0..4000 {
            value = Value::Array(vec![value]);
        }
        assert!(too_deep(&value));
        assert_eq!(json_bytes(&value), None);
    }
}
