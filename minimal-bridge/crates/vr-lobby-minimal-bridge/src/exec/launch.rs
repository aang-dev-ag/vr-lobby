//! Turns an allowlisted executable into a command: where it runs, which file it is, and what its
//! environment holds. A bare name is looked up in `extra_path` and `PATH` only, never in the folder
//! it runs in.

use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;

use tokio::process::Command;

use super::Refusal;
use crate::contracts::{ExecutableConfig, SecretResolver};
use crate::paths::{create_private_dir, strip_verbatim};
use crate::process;

/// What Windows itself can start; other `PATHEXT` entries (`.js`, `.vbs`) need shell associations.
const STARTABLE: [&str; 4] = [".com", ".exe", ".bat", ".cmd"];
const USUAL_PATHEXT: &str = ".COM;.EXE;.BAT;.CMD";
/// Minimal OS variables inherited when `clean_env` is enabled (no agent-specific names).
const KEPT_UNIX: [&str; 4] = ["PATH", "LANG", "LC_ALL", "LC_CTYPE"];
const KEPT_WINDOWS: [&str; 13] = [
    "PATH",
    "PATHEXT",
    "SYSTEMROOT",
    "SYSTEMDRIVE",
    "WINDIR",
    "COMSPEC",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "PROGRAMDATA",
    "OS",
    "PROCESSOR_ARCHITECTURE",
    "NUMBER_OF_PROCESSORS",
    "LANG",
];

fn env_var<'a>(env: &'a BTreeMap<String, String>, name: &str, windows: bool) -> Option<&'a str> {
    env.get(name)
        .or_else(|| {
            windows
                .then(|| env.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)))
                .flatten()
                .map(|(_, v)| v)
        })
        .map(String::as_str)
}

/// The folder to run in: the configured one, or a folder below it that the page names. `None`
/// leaves the bridge's own.
pub fn resolve_cwd(
    exe: &ExecutableConfig,
    subpath: Option<&str>,
) -> Result<Option<PathBuf>, Refusal> {
    let base = exe.cwd.as_ref().map(PathBuf::from);
    let Some(subpath) = subpath else {
        let Some(base) = base else {
            return Ok(None);
        };
        if !base.is_dir() {
            return Err(Refusal::new(
                "failed",
                format!(
                    "the configured cwd \"{}\" does not exist or is not a folder",
                    base.display()
                ),
            ));
        }
        return Ok(Some(strip_verbatim(
            std::path::absolute(&base).unwrap_or(base),
        )));
    };
    let denied = || {
        Refusal::new(
            "denied",
            "cwd_subpath must name a folder inside the configured cwd",
        )
    };
    let relative = Path::new(subpath);
    let plain = |c: Component<'_>| matches!(c, Component::Normal(_) | Component::CurDir);
    let named = relative
        .components()
        .any(|c| matches!(c, Component::Normal(_)));
    if !named || !relative.components().all(plain) {
        return Err(denied());
    }
    let base =
        base.ok_or_else(|| Refusal::new("invalid", "this executable has no configured cwd"))?;
    let joined = base.join(relative);
    // A link below the folder may lead out of it.
    let real = |path: &Path| path.canonicalize().map_err(|_| denied());
    let (root, target) = (real(&base)?, real(&joined)?);
    if !target.starts_with(&root) || target == root || !target.is_dir() {
        return Err(denied());
    }
    Ok(Some(strip_verbatim(
        std::path::absolute(&joined).unwrap_or(joined),
    )))
}

fn runs(path: &Path) -> bool {
    let Ok(meta) = path.metadata() else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.is_file() && meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        meta.is_file()
    }
}

/// The endings a command may be found with. On Windows only startable extensions are tried, never
/// an extensionless Unix script beside an npm `.cmd` shim.
fn candidates(path: PathBuf, windows: bool, pathext: &str) -> Vec<PathBuf> {
    if !windows {
        return vec![path];
    }
    let own = path
        .file_name()
        .and_then(|n| n.to_str())
        .and_then(|n| n.rfind('.').map(|at| n[at..].to_ascii_lowercase()));
    let mut out = Vec::new();
    let push = |out: &mut Vec<PathBuf>, candidate: PathBuf| {
        if !out.contains(&candidate) {
            out.push(candidate);
        }
    };
    if own.as_deref().is_some_and(|ext| STARTABLE.contains(&ext)) {
        push(&mut out, path.clone());
    }
    let listed = if pathext.is_empty() {
        USUAL_PATHEXT
    } else {
        pathext
    };
    let with = |ext: &str| {
        let mut name = path.clone().into_os_string();
        name.push(ext);
        PathBuf::from(name)
    };
    let before = out.len();
    for ext in listed
        .split(';')
        .map(|e| e.trim().to_ascii_lowercase())
        .filter(|e| STARTABLE.contains(&e.as_str()))
    {
        push(&mut out, with(&ext));
    }
    if out.len() == before {
        for ext in STARTABLE {
            push(&mut out, with(ext));
        }
    }
    out
}

/// An absolute path, or a bare name in the absolute folders of `search`.
pub fn find_program_in(
    name: &str,
    search: &[PathBuf],
    windows: bool,
    pathext: &str,
    can_run: impl Fn(&Path) -> bool,
) -> Result<PathBuf, Refusal> {
    let is_abs = |p: &Path| {
        p.is_absolute()
            || (windows && {
                let bytes = p.as_os_str().as_encoded_bytes();
                bytes.len() >= 3
                    && bytes[0].is_ascii_alphabetic()
                    && bytes[1] == b':'
                    && matches!(bytes[2], b'\\' | b'/')
            })
    };
    let path = Path::new(name);
    let found = if is_abs(path) {
        candidates(path.to_owned(), windows, pathext)
            .into_iter()
            .find(|p| can_run(p))
    } else if path.components().count() == 1 && !name.contains(['/', '\\', ':']) {
        search
            .iter()
            .filter(|dir| is_abs(dir))
            .flat_map(|dir| candidates(dir.join(name), windows, pathext))
            .find(|p| can_run(p))
    } else {
        return Err(Refusal::new(
            "failed",
            "a program is named by itself or by an absolute path",
        ));
    };
    found.ok_or_else(|| Refusal::new("failed", format!("the program \"{name}\" was not found")))
}

/// Turns a spawn failure into a clear refusal, including Windows `.cmd`/`.bat` argument rejection.
pub fn spawn_error(error: std::io::Error) -> Refusal {
    if error.kind() == std::io::ErrorKind::InvalidInput {
        return Refusal::new(
            "failed",
            "the program is a .cmd or .bat file and an argument could not be passed to it safely",
        );
    }
    Refusal::new("failed", format!("could not start the program: {error}"))
}

/// The command for `argv`, in a process tree of its own, with every `env:` secret of the
/// configuration taken out of its environment but those it maps. May block on a secret store.
pub fn command(
    exe: &ExecutableConfig,
    argv: &[String],
    cwd: Option<&Path>,
    secrets: &dyn SecretResolver,
) -> Result<Command, Refusal> {
    let [name, args @ ..] = argv else {
        return Err(Refusal::new("failed", "the command is empty"));
    };
    let windows = cfg!(windows);
    let inherited = std::env::var_os("PATH");
    let configured = env_var(&exe.env, "PATH", windows).map(OsStr::new);
    let path = configured.or(inherited.as_deref()).unwrap_or_default();
    let inherited_ext = std::env::var("PATHEXT").ok();
    let pathext = env_var(&exe.env, "PATHEXT", windows)
        .or(inherited_ext.as_deref())
        .unwrap_or_default();
    let mut search: Vec<PathBuf> = exe.extra_path.iter().map(PathBuf::from).collect();
    search.extend(std::env::split_paths(path));
    let mut command = Command::new(find_program_in(name, &search, windows, pathext, runs)?);
    command.args(args);
    if let Some(cwd) = cwd {
        command.current_dir(cwd);
    }
    let secret_names = secrets.env_secret_names();
    if exe.clean_env {
        let kept: &[&str] = if windows { &KEPT_WINDOWS } else { &KEPT_UNIX };
        let is_kept = |key: &str| {
            kept.iter().any(|allowed| {
                if windows {
                    key.eq_ignore_ascii_case(allowed)
                } else {
                    key == *allowed
                }
            })
        };
        let is_secret = |key: &str| {
            secret_names.iter().any(|secret| {
                if windows {
                    key.eq_ignore_ascii_case(secret)
                } else {
                    key == secret
                }
            })
        };
        command.env_clear();
        for (key, value) in std::env::vars_os() {
            if let Some(name) = key.to_str()
                && is_kept(name)
                && !is_secret(name)
            {
                command.env(key, value);
            }
        }
    } else {
        for name in &secret_names {
            command.env_remove(name);
        }
    }
    command.envs(&exe.env);
    for (variable, dir) in &exe.env_paths {
        create_private_dir(dir).map_err(|error| {
            Refusal::new(
                "failed",
                format!(
                    "could not create env_paths folder \"{}\" for {variable}: {error}",
                    dir.display()
                ),
            )
        })?;
        let resolved = strip_verbatim(std::path::absolute(dir).unwrap_or_else(|_| dir.clone()));
        command.env(variable, resolved);
    }
    if !exe.extra_path.is_empty() {
        let joined = std::env::join_paths(&search)
            .map_err(|_| Refusal::new("failed", "extra_path holds a folder that PATH cannot"))?;
        command.env("PATH", joined);
    }
    for (variable, reference) in &exe.env_secrets {
        // The resolver's own words are left out: they must never carry a value.
        let secret = secrets.resolve(reference).map_err(|_| {
            Refusal::new(
                "failed",
                format!("the secret for {variable} cannot be read"),
            )
        })?;
        command.env(variable, secret.expose());
    }
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    process::prepare(&mut command);
    Ok(command)
}
