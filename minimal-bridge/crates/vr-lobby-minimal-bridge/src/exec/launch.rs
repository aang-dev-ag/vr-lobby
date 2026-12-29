//! Turns an allowlisted executable into a command: where it runs, which file it is, and what its
//! environment holds. A bare name is looked up in `extra_path` and `PATH` only, never in the folder
//! it runs in.

use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;

use tokio::process::Command;

use super::Refusal;
use crate::contracts::{ExecutableConfig, SecretResolver};
use crate::process;

/// The folder to run in: the configured one, or a folder below it that the page names. `None`
/// leaves the bridge's own.
pub fn resolve_cwd(
    exe: &ExecutableConfig,
    subpath: Option<&str>,
) -> Result<Option<PathBuf>, Refusal> {
    let base = exe.cwd.as_ref().map(PathBuf::from);
    let Some(subpath) = subpath else {
        return Ok(base);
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
    Ok(Some(joined))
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

/// The endings a command may be found with. On Windows a file without one is no program.
fn candidates(path: PathBuf) -> Vec<PathBuf> {
    if !cfg!(windows) || path.extension().is_some() {
        return vec![path];
    }
    let endings = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_owned());
    let with = |ending: &str| {
        let mut name = path.clone().into_os_string();
        name.push(ending);
        PathBuf::from(name)
    };
    endings
        .split(';')
        .filter(|e| !e.is_empty())
        .map(with)
        .collect()
}

/// An absolute path, or a bare name in the absolute folders of `search`.
fn find_program(name: &str, search: &[PathBuf]) -> Result<PathBuf, Refusal> {
    let path = Path::new(name);
    let found = if path.is_absolute() {
        candidates(path.to_owned()).into_iter().find(|p| runs(p))
    } else if path.components().count() == 1 && !name.contains(['/', '\\', ':']) {
        search
            .iter()
            .filter(|dir| dir.is_absolute())
            .flat_map(|dir| candidates(dir.join(name)))
            .find(|p| runs(p))
    } else {
        return Err(Refusal::new(
            "failed",
            "a program is named by itself or by an absolute path",
        ));
    };
    found.ok_or_else(|| Refusal::new("failed", format!("the program \"{name}\" was not found")))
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
    let inherited = std::env::var_os("PATH");
    let configured = exe.env.get("PATH").map(OsStr::new);
    let path = configured.or(inherited.as_deref()).unwrap_or_default();
    let mut search: Vec<PathBuf> = exe.extra_path.iter().map(PathBuf::from).collect();
    search.extend(std::env::split_paths(path));
    let mut command = Command::new(find_program(name, &search)?);
    command.args(args);
    if let Some(cwd) = cwd {
        command.current_dir(cwd);
    }
    for name in secrets.env_secret_names() {
        command.env_remove(name);
    }
    command.envs(&exe.env);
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
