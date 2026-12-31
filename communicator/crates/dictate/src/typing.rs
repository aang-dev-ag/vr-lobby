//! Typing into the app in front, as Gamescope's input method: its own private protocol, which Steam's keyboard uses
//! too (protocol/gamescope-input-method.xml, from ValveSoftware/gamescope). One input method at a time, so this one is
//! made for each delivery and let go of after it.

/// Gamescope takes this much at once without losing any.
const CHUNK_CHARS: usize = 24;

/// One line of printable text, in pieces.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn chunks(text: &str) -> Vec<String> {
    let line: Vec<char> = text.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    line.chunks(CHUNK_CHARS).map(|c| c.iter().collect()).collect()
}

/// Types `text` where the cursor is. Returning means Gamescope took it, not that an app read it.
pub fn type_text(text: &str) -> anyhow::Result<()> {
    #[cfg(target_os = "linux")]
    return linux::deliver(&chunks(text), false);
    #[cfg(not(target_os = "linux"))]
    anyhow::bail!("no typing on this system: {text}")
}

pub fn press_enter() -> anyhow::Result<()> {
    #[cfg(target_os = "linux")]
    return linux::deliver(&[], true);
    #[cfg(not(target_os = "linux"))]
    anyhow::bail!("no typing on this system")
}

#[cfg(target_os = "linux")]
mod linux;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn long_text_goes_in_pieces_on_one_line() {
        let pieces = chunks(&format!("a\nb{}", "é".repeat(30)));
        assert_eq!(pieces.len(), 2);
        assert!(pieces[0].starts_with("a b") && pieces[0].chars().count() == 24);
    }
}
