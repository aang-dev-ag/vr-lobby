//! What differs between the systems, outside of the tray.

use std::io::{self, Write};
use std::path::Path;
use std::process::{Command, Stdio};

/// Opens a file in the user's editor: `$VISUAL` or `$EDITOR` when a terminal asked, else the
/// system's opener.
pub fn open_in_editor(path: &Path, terminal: bool) -> io::Result<()> {
    if terminal
        && let Some(editor) = std::env::var("VISUAL")
            .or_else(|_| std::env::var("EDITOR"))
            .ok()
        && let Ok(mut argv) = crate::acp::argv::split_command_line(&editor)
    {
        let program = argv.remove(0);
        return Command::new(program)
            .args(argv)
            .arg(path)
            .status()
            .map(drop);
    }
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut c = Command::new("open");
        c.arg("-t");
        c
    };
    #[cfg(windows)]
    let mut command = Command::new(editor_for_toml().unwrap_or_else(|| "notepad.exe".into()));
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = Command::new("xdg-open");
    command.arg(path).spawn().map(drop)
}

/// The program the user chose for `.toml` files, if they chose one.
#[cfg(windows)]
fn editor_for_toml() -> Option<std::path::PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::UI::Shell::{ASSOCF_NONE, ASSOCSTR_EXECUTABLE, AssocQueryStringW};

    let wide = |text: &str| -> Vec<u16> { text.encode_utf16().chain([0]).collect() };
    let (ext, verb) = (wide(".toml"), wide("open"));
    let mut buffer = [0u16; 1024];
    let mut length = buffer.len() as u32;
    // SAFETY: the strings are NUL-terminated and `length` is the size of `buffer`.
    let found = unsafe {
        AssocQueryStringW(
            ASSOCF_NONE,
            ASSOCSTR_EXECUTABLE,
            ext.as_ptr(),
            verb.as_ptr(),
            buffer.as_mut_ptr(),
            &mut length,
        )
    };
    if found != 0 {
        return None;
    }
    let end = buffer.iter().position(|c| *c == 0)?;
    let program = std::path::PathBuf::from(std::ffi::OsString::from_wide(&buffer[..end]));
    // "Open with…" is what an unassociated type answers.
    let chosen = program
        .file_name()
        .is_some_and(|n| !n.eq_ignore_ascii_case("OpenWith.exe"));
    (chosen && program.is_file()).then_some(program)
}

/// Opens a folder in the file manager.
pub fn open_folder(path: &Path) -> io::Result<()> {
    #[cfg(target_os = "macos")]
    let program = "open";
    #[cfg(windows)]
    let program = "explorer.exe";
    #[cfg(all(unix, not(target_os = "macos")))]
    let program = "xdg-open";
    Command::new(program).arg(path).spawn().map(drop)
}

/// Validates and opens an `http://` or `https://` URL in the user's default desktop browser.
pub fn open_url(raw: &str) -> io::Result<()> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 || trimmed.chars().any(char::is_control) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "URL is empty, too long, or contains control characters",
        ));
    }
    let parsed = url::Url::parse(trimmed)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "URL cannot be parsed"))?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "only http:// and https:// URLs may be opened in a browser",
        ));
    }
    let url = parsed.as_str();
    #[cfg(target_os = "macos")]
    {
        Command::new("open").arg("--").arg(url).spawn().map(drop)
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open").arg(url).spawn().map(drop)
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let wide = |text: &str| -> Vec<u16> { text.encode_utf16().chain([0]).collect() };
        let verb = wide("open");
        let target = wide(url);
        // SAFETY: `verb` and `target` are NUL-terminated UTF-16 buffers valid for this call,
        // and the remaining pointer arguments are null as permitted by `ShellExecuteW`.
        let result = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                verb.as_ptr(),
                target.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        if result as isize <= 32 {
            return Err(io::Error::other(format!(
                "ShellExecuteW failed with code {}",
                result as isize
            )));
        }
        Ok(())
    }
}

/// Puts `text` on the clipboard. It goes to the helper's stdin, never its arguments: it may hold
/// the pairing token, and arguments are there for every process to see.
pub fn copy_to_clipboard(text: &str) -> io::Result<()> {
    #[cfg(target_os = "macos")]
    let helpers: [&[&str]; 1] = [&["pbcopy"]];
    #[cfg(windows)]
    let helpers: [&[&str]; 1] = [&["clip.exe"]];
    #[cfg(all(unix, not(target_os = "macos")))]
    let helpers: [&[&str]; 2] = [&["wl-copy"], &["xclip", "-selection", "clipboard"]];
    let mut last = io::Error::new(io::ErrorKind::NotFound, "no clipboard program");
    for helper in helpers {
        let mut command = Command::new(helper[0]);
        command
            .args(&helper[1..])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        no_console(&mut command);
        match command.spawn() {
            Ok(mut child) => {
                let written = child
                    .stdin
                    .take()
                    .map_or(Ok(()), |mut stdin| stdin.write_all(text.as_bytes()));
                let status = child.wait()?;
                written?;
                if status.success() {
                    return Ok(());
                }
                last = io::Error::other(format!("{} failed", helper[0]));
            }
            Err(error) => last = error,
        }
    }
    Err(last)
}

/// Keeps a helper from flashing a console window on Windows.
#[allow(unused_variables)]
fn no_console(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
        command.creation_flags(CREATE_NO_WINDOW);
    }
}

/// Tells the user something they asked for, outside of any window of ours.
pub fn notify(title: &str, body: &str) {
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            MB_ICONINFORMATION, MB_OK, MB_SETFOREGROUND, MessageBoxW,
        };
        let wide = |text: &str| -> Vec<u16> { text.encode_utf16().chain([0]).collect() };
        let (title, body) = (wide(title), wide(body));
        std::thread::spawn(move || {
            // SAFETY: both strings are NUL-terminated and live until the box is closed.
            unsafe {
                MessageBoxW(
                    std::ptr::null_mut(),
                    body.as_ptr(),
                    title.as_ptr(),
                    MB_OK | MB_ICONINFORMATION | MB_SETFOREGROUND,
                )
            };
        });
    }
    #[cfg(not(windows))]
    {
        #[cfg(target_os = "macos")]
        let mut command = {
            let mut c = Command::new("osascript");
            // The words are arguments of the script, so nothing in them is run.
            c.args([
                "-e",
                "on run argv",
                "-e",
                "display notification (item 1 of argv) with title (item 2 of argv)",
                "-e",
                "end run",
                "--",
                body,
                title,
            ]);
            c
        };
        #[cfg(not(target_os = "macos"))]
        let mut command = {
            let mut c = Command::new("notify-send");
            c.args(["--", title, body]);
            c
        };
        command.stdout(Stdio::null()).stderr(Stdio::null());
        match command.spawn() {
            Ok(mut child) => {
                std::thread::spawn(move || child.wait());
            }
            Err(error) => tracing::warn!(%error, "no notification can be shown"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_url_rejects_non_http_and_invalid_inputs() {
        for bad in [
            "",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,hi",
            "-a Calculator",
            "https://example.com/\nfoo",
            "ftp://example.com/a",
        ] {
            let err = open_url(bad).unwrap_err();
            assert_eq!(err.kind(), io::ErrorKind::InvalidInput, "{bad:?}");
        }
    }
}
