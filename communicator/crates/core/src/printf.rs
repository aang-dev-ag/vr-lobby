//! The little of `printf` the panel's translated strings use: `%d %f %s %%`, with `+`, `0`, a width and a precision.

use std::fmt::Write as _;

pub enum Arg<'a> {
    I(i64),
    F(f64),
    S(&'a str),
}

/// A conversion with no argument left is written as it is.
pub fn printf(format: &str, args: &[Arg]) -> String {
    let mut out = String::with_capacity(format.len() + 16);
    let mut args = args.iter();
    let mut chars = format.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '%' {
            out.push(c);
            continue;
        }
        let (mut plus, mut zero, mut width, mut precision) = (false, false, 0usize, None::<usize>);
        while let Some(&flag) = chars.peek() {
            match flag {
                '+' => plus = true,
                '0' => zero = true,
                _ => break,
            }
            chars.next();
        }
        while let Some(d) = chars.peek().and_then(|c| c.to_digit(10)) {
            width = width * 10 + d as usize;
            chars.next();
        }
        if chars.next_if_eq(&'.').is_some() {
            let mut p = 0;
            while let Some(d) = chars.peek().and_then(|c| c.to_digit(10)) {
                p = p * 10 + d as usize;
                chars.next();
            }
            precision = Some(p);
        }
        while chars.next_if_eq(&'l').is_some() {}
        let conversion = chars.next();
        if conversion == Some('%') {
            out.push('%');
            continue;
        }
        let text = match args.next() {
            Some(Arg::I(v)) if plus => format!("{v:+}"),
            Some(Arg::I(v)) => v.to_string(),
            Some(Arg::F(v)) if plus => format!("{v:+.*}", precision.unwrap_or(6)),
            Some(Arg::F(v)) => format!("{v:.*}", precision.unwrap_or(6)),
            Some(Arg::S(v)) => (*v).to_string(),
            None => {
                out.push('%');
                out.extend(conversion);
                continue;
            }
        };
        let pad = width.saturating_sub(text.chars().count());
        for _ in 0..pad {
            out.push(if zero { '0' } else { ' ' });
        }
        let _ = out.write_str(&text);
    }
    out
}

/// C's `%.<digits>g`.
pub fn general(value: f64, digits: usize) -> String {
    if value == 0.0 || !value.is_finite() {
        return if value == 0.0 { "0".into() } else { value.to_string() };
    }
    let digits = digits.max(1);
    let scientific = format!("{value:.*e}", digits - 1);
    let (mantissa, exponent) = scientific.split_once('e').unwrap_or((&scientific, "0"));
    let exponent: i32 = exponent.parse().unwrap_or(0);
    if exponent < -4 || exponent >= digits as i32 {
        let sign = if exponent < 0 { '-' } else { '+' };
        format!("{}e{sign}{:02}", trim_zeros(mantissa), exponent.abs())
    } else {
        let decimals = (digits as i32 - 1 - exponent).max(0) as usize;
        trim_zeros(&format!("{value:.decimals$}")).to_string()
    }
}

/// 12.300 -> 12.3, 4.000 -> 4.
pub fn trim_zeros(text: &str) -> &str {
    if text.contains('.') {
        text.trim_end_matches('0').trim_end_matches('.')
    } else {
        text
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_formats_the_strings_use() {
        assert_eq!(printf("%lld h %02lld min", &[Arg::I(1), Arg::I(5)]), "1 h 05 min");
        assert_eq!(printf("%.0f%% (%+.0f)", &[Arg::F(61.0), Arg::F(-21.0)]), "61% (-21)");
        assert_eq!(printf("out of %sW", &[Arg::S("45")]), "out of 45W");
    }

    #[test]
    fn general_matches_c() {
        for (value, text) in [(0.0, "0"), (72.0, "72"), (7.8125, "7.8125"), (1234567.0, "1.23457e+06")] {
            assert_eq!(general(value, 6), text);
        }
        assert_eq!(general(0.00001234, 6), "1.234e-05");
        assert_eq!(general(999999.9, 6), "1e+06");
    }
}
