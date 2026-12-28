//! Splits a launch command line into its program and arguments, so that it can be started without
//! a shell. Nothing is expanded: no variables, no globs, no `~`.
//!
//! - Blanks separate arguments.
//! - `'…'` takes everything as it is.
//! - `"…"` takes everything as it is, except that `\"` is a quote and `\\` a backslash.
//! - Outside quotes a backslash escapes a blank, a quote or a backslash. Before anything else it
//!   is an ordinary character, so that `C:\Tools\agent.exe` stays whole.
//! - An argument that starts with exactly two backslashes keeps both, quoted or not: it is a
//!   Windows network path, `\\nas\tools\agent.exe`.

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum ArgvError {
    #[error("The launch command has a {0} that is never closed.")]
    Unclosed(char),
    #[error("The launch command is empty.")]
    Empty,
}

/// At least the program.
pub fn split_command_line(line: &str) -> Result<Vec<String>, ArgvError> {
    let mut argv = Vec::new();
    let mut word = String::new();
    let mut in_word = false;
    let mut quote = None;
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        match quote {
            Some('\'') => {
                if c == '\'' {
                    quote = None;
                } else {
                    word.push(c);
                }
            }
            Some(_) => match c {
                '\\' if word.is_empty() && starts_network_path(&chars) => {
                    word.push(c);
                    word.extend(chars.next());
                }
                '"' => quote = None,
                '\\' if matches!(chars.peek(), Some('"' | '\\')) => word.extend(chars.next()),
                _ => word.push(c),
            },
            None => match c {
                '"' | '\'' => {
                    quote = Some(c);
                    in_word = true;
                }
                '\\' if word.is_empty() && starts_network_path(&chars) => {
                    word.push(c);
                    word.extend(chars.next());
                    in_word = true;
                }
                '\\' if chars
                    .peek()
                    .is_some_and(|n| n.is_whitespace() || matches!(n, '"' | '\'' | '\\')) =>
                {
                    word.extend(chars.next());
                    in_word = true;
                }
                _ if c.is_whitespace() => {
                    if in_word {
                        argv.push(std::mem::take(&mut word));
                    }
                    in_word = false;
                }
                _ => {
                    word.push(c);
                    in_word = true;
                }
            },
        }
    }
    if let Some(quote) = quote {
        return Err(ArgvError::Unclosed(quote));
    }
    if in_word {
        argv.push(word);
    }
    if argv.first().is_none_or(String::is_empty) {
        return Err(ArgvError::Empty);
    }
    Ok(argv)
}

/// After a first backslash: one more, and then something else.
fn starts_network_path(rest: &std::iter::Peekable<std::str::Chars<'_>>) -> bool {
    let mut ahead = rest.clone();
    ahead.next() == Some('\\') && ahead.next().is_some_and(|c| c != '\\')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_without_a_shell() {
        let split = |line| split_command_line(line).unwrap();
        assert_eq!(split("npx -y  pi-acp"), ["npx", "-y", "pi-acp"]);
        assert_eq!(
            split(r"C:\Tools\agent.exe acp"),
            [r"C:\Tools\agent.exe", "acp"]
        );
        assert_eq!(
            split(r#""C:\Program Files\a.exe" 'x y' a\ b"#),
            [r"C:\Program Files\a.exe", "x y", "a b"]
        );
        assert_eq!(
            split(r#"a "q\"uo\\te" $HOME *"#),
            ["a", r#"q"uo\te"#, "$HOME", "*"]
        );
        assert_eq!(
            split(r#""\\nas\tools\a.exe" \\nas\x "--in=\\y" "\\?\C:\a.json""#),
            [
                r"\\nas\tools\a.exe",
                r"\\nas\x",
                r"--in=\y",
                r"\\?\C:\a.json"
            ]
        );
        assert_eq!(split(r#"a "\\\\nas\x""#), ["a", r"\\nas\x"]);
        assert_eq!(split_command_line("a 'b"), Err(ArgvError::Unclosed('\'')));
        assert_eq!(split_command_line("   "), Err(ArgvError::Empty));
        assert_eq!(split_command_line("'' x"), Err(ArgvError::Empty));
    }
}
