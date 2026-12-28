//! Where a program is. On Unix starting it finds it; on Windows most agents come as npm shims
//! (`npx.cmd`) that have to be looked up with their ending, after which the standard library
//! starts them through `cmd.exe` and refuses an argument it cannot pass safely.

use std::path::{Path, PathBuf};

/// What Windows itself can start; other endings in `PATHEXT` (`.js`, `.vbs`) need the shell's file
/// associations.
const STARTABLE: [&str; 4] = [".com", ".exe", ".bat", ".cmd"];
const USUAL_PATHEXT: &str = ".COM;.EXE;.BAT;.CMD";

/// What decides where a program is looked for.
pub struct Search<'a> {
    pub windows: bool,
    pub path: &'a str,
    /// Windows: `PATHEXT`.
    pub pathext: &'a str,
    /// What a path to the program is relative to.
    pub cwd: &'a Path,
}

/// The file of `program`, if there is one. A bare name is looked up along `PATH` only, never in
/// the working directory as `cmd.exe` would: that is where the agent writes.
pub fn find_program(
    program: &str,
    search: &Search<'_>,
    exists: impl Fn(&Path) -> bool,
) -> Option<PathBuf> {
    let separator = if search.windows { ';' } else { ':' };
    let by_path = program.contains('/') || (search.windows && program.contains(['\\', ':']));
    let dirs: Vec<PathBuf> = if by_path {
        vec![search.cwd.to_owned()]
    } else {
        search
            .path
            .split(separator)
            .map(|d| d.trim().trim_matches('"'))
            .filter(|d| !d.is_empty())
            .map(PathBuf::from)
            // A relative entry of PATH would mean the working directory.
            .filter(|d| d.is_absolute() || (search.windows && d.to_string_lossy().contains(":\\")))
            .collect()
    };
    let names: Vec<String> = if search.windows {
        let listed = if search.pathext.is_empty() {
            USUAL_PATHEXT
        } else {
            search.pathext
        };
        let own = program
            .rsplit(['/', '\\'])
            .next()
            .and_then(|name| name.rfind('.').map(|at| name[at..].to_ascii_lowercase()));
        // `npx` without an ending lies beside `npx.cmd` and is a script for other systems.
        own.filter(|e| STARTABLE.contains(&e.as_str()))
            .map(|_| program.to_owned())
            .into_iter()
            .chain(
                listed
                    .split(';')
                    .map(|e| e.trim().to_ascii_lowercase())
                    .filter(|e| STARTABLE.contains(&e.as_str()))
                    .map(|e| format!("{program}{e}")),
            )
            .collect()
    } else {
        vec![program.to_owned()]
    };
    dirs.iter()
        .flat_map(|dir| names.iter().map(move |name| dir.join(name)))
        .find(|path| exists(path))
}

/// Whether a file can be started.
pub fn is_program(path: &Path) -> bool {
    let Ok(info) = std::fs::metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        info.is_file() && info.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        info.is_file()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_shim_is_found_with_its_ending_and_never_in_the_working_directory() {
        let dir = tempfile::tempdir().unwrap();
        let (bin, cwd) = (dir.path().join("bin"), dir.path().join("cwd"));
        std::fs::create_dir(&bin).unwrap();
        std::fs::create_dir(&cwd).unwrap();
        for file in [bin.join("npx"), bin.join("npx.cmd"), cwd.join("claude.exe")] {
            std::fs::write(file, "x").unwrap();
        }
        let path = format!(".;{};\"/nowhere\"", bin.display());
        let search = Search {
            windows: true,
            path: &path,
            pathext: "",
            cwd: &cwd,
        };
        let exists = |p: &Path| p.is_file();
        assert_eq!(
            find_program("npx", &search, exists),
            Some(bin.join("npx.cmd"))
        );
        assert_eq!(
            find_program("npx.cmd", &search, exists),
            Some(bin.join("npx.cmd"))
        );
        assert_eq!(find_program("claude", &search, exists), None);
        assert_eq!(
            find_program("./claude", &search, exists),
            Some(cwd.join("./claude.exe"))
        );
    }
}
