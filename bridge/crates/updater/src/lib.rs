//! Self-update from GitHub Releases, for a program installed where its user may write.
//!
//! A release has the tag `<prefix><semver>`, one archive per target, `SHA256SUMS` and
//! `SHA256SUMS.sig`, an Ed25519 signature over the former. Nothing is installed without a
//! signature of the key the program was built with: a checksum from the same place as the archive
//! proves only that the download is whole.
//!
//! The files are swapped by renaming, which also works for a program that runs, on Windows too:
//! what is there becomes `.old`, the new file takes its place, and every step is taken back if a
//! later one fails or the new program does not start. `.old` files that are still in use are
//! removed by [`remove_old`] at the next start.
//!
//! Of several newer releases the highest version is installed, not the one published last.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail};
use base64::Engine;
use ed25519_dalek::{Signature, VerifyingKey};
use self_update::{ArchiveKind, Compression, Extract, Release, ReleaseAsset};
use sha2::{Digest, Sha256};

pub const CHECKSUMS: &str = "SHA256SUMS";
pub const SIGNATURE: &str = "SHA256SUMS.sig";
/// A file an archive may hold that names, one on a line, more of its files to install: so that a
/// release can add a file without the installed program having to know its name. It is as much the
/// signer's as the rest of the archive.
pub const FILES: &str = "FILES";
const MAX_LISTED_FILES: usize = 32;
const MAX_SUMS_BYTES: u64 = 64 * 1024;
const MAX_SIGNATURE_BYTES: u64 = 1024;
/// How long a new program has to say its version.
const SMOKE: Duration = Duration::from_secs(20);

#[derive(Debug, Clone)]
pub struct Options {
    /// `owner/name` on GitHub.
    pub repository: (String, String),
    pub tag_prefix: String,
    /// The archive is `<prefix>-<target>.tar.gz`, `.zip` for Windows.
    pub archive_prefix: String,
    /// Files of the archive that must be there, by name.
    pub required: Vec<String>,
    /// Files that are installed when the release has them.
    pub optional: Vec<String>,
    /// The one whose `--version` must say the release's.
    pub program: String,
    pub current_version: String,
    pub install_dir: PathBuf,
    /// Instead of GitHub's, for tests: `http://127.0.0.1:…`.
    pub api_base_url: Option<String>,
    /// Without it nothing is installed.
    pub public_key: Option<[u8; 32]>,
    pub timeout: Duration,
    pub max_download_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Check {
    UpToDate,
    Available(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    UpToDate,
    Installed {
        version: String,
        files: Vec<PathBuf>,
    },
}

/// The target triple this was built for.
pub fn target() -> &'static str {
    self_update::get_target()
}

/// An Ed25519 public key, as 64 hex digits or base64.
pub fn parse_public_key(text: &str) -> Result<[u8; 32]> {
    let bytes = decode::<32>(text).context("the release key")?;
    let key = VerifyingKey::from_bytes(&bytes).context("the release key is not an Ed25519 key")?;
    if key.is_weak() {
        bail!("the release key is weak");
    }
    Ok(bytes)
}

/// Whether `signature`, 64 bytes as hex or base64, is the one `key` made over `message`.
pub fn verify_signature(key: &[u8; 32], message: &[u8], signature: &str) -> Result<()> {
    let signature = Signature::from_bytes(&decode::<64>(signature).context("the signature")?);
    VerifyingKey::from_bytes(key)?
        .verify_strict(message, &signature)
        .map_err(|_| anyhow!("the signature is not this key's"))
}

fn decode<const N: usize>(text: &str) -> Result<[u8; N]> {
    let text = text.trim();
    let bytes = if text.len() == 2 * N && text.bytes().all(|b| b.is_ascii_hexdigit()) {
        (0..N)
            .map(|i| u8::from_str_radix(&text[2 * i..2 * i + 2], 16))
            .collect::<Result<Vec<u8>, _>>()?
    } else {
        base64::engine::general_purpose::STANDARD
            .decode(text)
            .map_err(|_| anyhow!("is neither hex nor base64"))?
    };
    bytes
        .try_into()
        .map_err(|_| anyhow!("does not have {N} bytes"))
}

fn init_tls() {
    #[allow(deprecated)]
    let provider = rustls::crypto::ring::default_provider();
    // An error means that it is set already.
    let _ = provider.install_default();
}

/// Only GitHub's own hosts over HTTPS, or the base that was given instead of GitHub's.
fn check_url(url: &str, base: Option<&str>) -> Result<()> {
    let parsed = url::Url::parse(url).with_context(|| format!("\"{url}\" is not an address"))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        bail!("refusing an address with a user in it");
    }
    if let Some(base) = base {
        let base = url::Url::parse(base)?;
        let loopback = matches!(base.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
        if base.scheme() != "https" && !loopback {
            bail!("the release server must be reached over https");
        }
        if parsed.origin() == base.origin() {
            return Ok(());
        }
    }
    let host = parsed.host_str().unwrap_or_default();
    let github =
        matches!(host, "github.com" | "api.github.com") || host.ends_with(".githubusercontent.com");
    if parsed.scheme() == "https" && parsed.port_or_known_default() == Some(443) && github {
        return Ok(());
    }
    bail!("refusing to download from \"{url}\"");
}

fn latest(options: &Options) -> Result<Option<Release>> {
    init_tls();
    let mut builder = self_update::backends::github::Update::configure();
    builder
        .repo_owner(&options.repository.0)
        .repo_name(&options.repository.1)
        .bin_name(&options.archive_prefix)
        .tag_prefix(&options.tag_prefix)
        .target(target())
        .current_version(&options.current_version)
        .show_output(false)
        .no_confirm(true)
        .timeout(options.timeout)
        .retries(2);
    if let Some(base) = &options.api_base_url {
        check_url(base, Some(base))?;
        builder.api_base_url(base);
    }
    Ok(builder.build()?.is_update_available()?)
}

/// Whether there is a newer release. Downloads nothing.
pub fn check(options: &Options) -> Result<Check> {
    Ok(match latest(options)? {
        Some(release) => Check::Available(release.version().to_string()),
        None => Check::UpToDate,
    })
}

fn asset<'a>(release: &'a Release, name: &str) -> Result<&'a ReleaseAsset> {
    release
        .assets()
        .iter()
        .find(|a| a.name() == name)
        .with_context(|| format!("release {} has no {name}", release.version()))
}

fn download(options: &Options, asset: &ReleaseAsset, to: &Path, limit: u64) -> Result<()> {
    check_url(asset.download_url(), options.api_base_url.as_deref())?;
    let file = fs::File::create(to)?;
    let mut download = self_update::Download::from_url(asset.download_url());
    // GitHub answers an asset's API address with a description of it, unless the file itself
    // is asked for.
    download
        .request_header(
            self_update::http::header::ACCEPT,
            "application/octet-stream",
        )
        .show_download_progress(false)
        .timeout(options.timeout)
        .max_download_size(limit);
    download
        .download_to(file)
        .with_context(|| format!("downloading {}", asset.name()))?;
    Ok(())
}

fn read_whole(path: &Path, limit: u64) -> Result<Vec<u8>> {
    let mut data = Vec::new();
    fs::File::open(path)?
        .take(limit + 1)
        .read_to_end(&mut data)?;
    if data.len() as u64 > limit {
        bail!("{} is too large", path.display());
    }
    Ok(data)
}

fn sha256(path: &Path) -> Result<String> {
    let mut hasher = Sha256::new();
    let mut file = fs::File::open(path)?;
    let mut chunk = [0u8; 64 * 1024];
    loop {
        match file.read(&mut chunk)? {
            0 => break,
            read => hasher.update(&chunk[..read]),
        }
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
}

/// The checksum `SHA256SUMS` gives for `name`.
fn listed<'a>(sums: &'a str, name: &str) -> Option<&'a str> {
    sums.lines().find_map(|line| {
        let (sum, file) = line.split_once(char::is_whitespace)?;
        (file.trim().trim_start_matches('*') == name).then_some(sum)
    })
}

/// Downloads the archive of `release` into `work` and proves it is the signer's.
fn fetch(options: &Options, release: &Release, work: &Path, key: [u8; 32]) -> Result<PathBuf> {
    let ending = if target().contains("windows") {
        "zip"
    } else {
        "tar.gz"
    };
    let name = format!("{}-{}.{ending}", options.archive_prefix, target());
    let (sums, signature) = (work.join(CHECKSUMS), work.join(SIGNATURE));
    download(options, asset(release, CHECKSUMS)?, &sums, MAX_SUMS_BYTES)?;
    download(
        options,
        asset(release, SIGNATURE)?,
        &signature,
        MAX_SIGNATURE_BYTES,
    )?;
    let sums = read_whole(&sums, MAX_SUMS_BYTES)?;
    let signature = String::from_utf8(read_whole(&signature, MAX_SIGNATURE_BYTES)?)
        .map_err(|_| anyhow!("{SIGNATURE} is not text"))?;
    verify_signature(&key, &sums, &signature)
        .map_err(|_| anyhow!("the release is not signed with this program's key"))?;
    let sums = String::from_utf8(sums).map_err(|_| anyhow!("{CHECKSUMS} is not text"))?;
    let expected = listed(&sums, &name)
        .with_context(|| format!("{CHECKSUMS} does not list {name}"))?
        .to_ascii_lowercase();
    let archive = work.join(&name);
    download(
        options,
        asset(release, &name)?,
        &archive,
        options.max_download_bytes,
    )?;
    if sha256(&archive)? != expected {
        bail!("{name} is not the file that was signed: its checksum differs");
    }
    Ok(archive)
}

/// A name that stays in the folder it is put in and cannot be taken for a set-aside copy.
fn is_plain(name: &str) -> bool {
    name.len() <= 128
        && !name.starts_with('.')
        && !name.ends_with('.')
        && !name.contains(".old")
        && !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

/// The names [`FILES`] in `dir` lists, those that are plain ones. Empty without it.
pub fn listed_files(dir: &Path) -> Vec<String> {
    let Ok(text) = read_whole(&dir.join(FILES), MAX_SUMS_BYTES) else {
        return Vec::new();
    };
    String::from_utf8_lossy(&text)
        .lines()
        .map(str::trim)
        .filter(|name| *name != FILES && is_plain(name))
        .take(MAX_LISTED_FILES)
        .map(str::to_owned)
        .collect()
}

/// Takes one file out of the archive. False when it has no such file.
fn extract(archive: &Path, kind: ArchiveKind, into: &Path, name: &str) -> Result<bool> {
    let extracted = Extract::from_source(archive)
        .archive(kind)
        .extract_file(into, name);
    let file = into.join(name);
    let regular = fs::symlink_metadata(&file).is_ok_and(|m| m.is_file() && m.len() > 0);
    let found = extracted.is_ok() && regular;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if found {
            fs::set_permissions(&file, fs::Permissions::from_mode(0o755))?;
        }
    }
    Ok(found)
}

/// Takes the wanted files out of the archive, by name: those the program was built to expect, and
/// those [`FILES`] adds. Nothing else of it is written anywhere.
fn unpack(options: &Options, archive: &Path, into: &Path) -> Result<Vec<String>> {
    let kind = if archive.extension().is_some_and(|e| e == "zip") {
        ArchiveKind::Zip
    } else {
        ArchiveKind::Tar(Some(Compression::Gz))
    };
    let mut found = Vec::new();
    for (name, needed) in options
        .required
        .iter()
        .map(|n| (n, true))
        .chain(options.optional.iter().map(|n| (n, false)))
    {
        if extract(archive, kind, into, name)? {
            found.push(name.clone());
        } else if needed {
            bail!("the archive has no file {name}");
        }
    }
    if extract(archive, kind, into, FILES)? {
        found.push(FILES.to_owned());
        for name in listed_files(into) {
            if found.contains(&name) {
                continue;
            }
            if !extract(archive, kind, into, &name)? {
                bail!("the archive lists a file {name} it does not have");
            }
            found.push(name);
        }
    }
    Ok(found)
}

/// Runs `program --version`.
fn version_of(program: &Path) -> Result<String> {
    let mut child = Command::new(program)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .with_context(|| format!("{} cannot be started", program.display()))?;
    let until = Instant::now() + SMOKE;
    while child.try_wait()?.is_none() {
        if Instant::now() > until {
            let _ = child.kill();
            bail!("{} did not say its version", program.display());
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let mut said = String::new();
    if let Some(out) = child.stdout.take() {
        out.take(4096).read_to_string(&mut said)?;
    }
    Ok(said
        .split_whitespace()
        .last()
        .unwrap_or_default()
        .to_owned())
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(suffix);
    path.with_file_name(name)
}

/// A free `.old` name beside `path`: an earlier one may still be running.
fn old_of(path: &Path) -> Result<PathBuf> {
    for n in 0..16 {
        let suffix = if n == 0 {
            ".old".to_owned()
        } else {
            format!(".old{n}")
        };
        let old = with_suffix(path, &suffix);
        let _ = fs::remove_file(&old);
        if !old.exists() {
            return Ok(old);
        }
    }
    bail!("too many old copies of {} are in use", path.display());
}

/// What [`swap`] did, to take it back or to make it final.
#[derive(Debug, Default)]
pub struct Swapped {
    /// Each destination, and where what was there went.
    moved: Vec<(PathBuf, Option<PathBuf>)>,
}

impl Swapped {
    /// Puts back what was there.
    pub fn undo(self) {
        for (to, old) in self.moved.into_iter().rev() {
            // A program that runs cannot be removed on Windows, but it can be moved aside.
            if fs::remove_file(&to).is_err()
                && let Ok(aside) = old_of(&to)
            {
                let _ = fs::rename(&to, aside);
            }
            if let Some(old) = old {
                let _ = fs::rename(old, &to);
            }
        }
    }

    /// Removes the old files, as far as they are not in use.
    pub fn keep(self) {
        for old in self.moved.into_iter().filter_map(|(_, old)| old) {
            let _ = fs::remove_file(old);
        }
    }
}

/// Puts each `from` where its `to` is. All or nothing.
pub fn swap(plan: &[(PathBuf, PathBuf)]) -> Result<Swapped> {
    let mut done = Swapped::default();
    for (from, to) in plan {
        let step = (|| -> Result<Option<PathBuf>> {
            let old = if to.exists() {
                let old = old_of(to)?;
                fs::rename(to, &old)
                    .with_context(|| format!("cannot move {} aside", to.display()))?;
                Some(old)
            } else {
                None
            };
            if let Err(error) = fs::rename(from, to) {
                if let Some(old) = &old {
                    let _ = fs::rename(old, to);
                }
                return Err(error).with_context(|| format!("cannot write {}", to.display()));
            }
            Ok(old)
        })();
        match step {
            Ok(old) => done.moved.push((to.clone(), old)),
            Err(error) => {
                done.undo();
                return Err(error);
            }
        }
    }
    Ok(done)
}

/// Removes the `.old` files an update left of these names.
pub fn remove_old(dir: &Path, names: &[String]) {
    for name in names {
        for n in 0..16 {
            let suffix = if n == 0 {
                ".old".to_owned()
            } else {
                format!(".old{n}")
            };
            let _ = fs::remove_file(with_suffix(&dir.join(name), &suffix));
        }
    }
}

/// Installs the newest release, if it is newer than what runs. Blocks.
pub fn install(options: &Options) -> Result<Outcome> {
    let Some(release) = latest(options)? else {
        return Ok(Outcome::UpToDate);
    };
    let Some(key) = options.public_key else {
        bail!(
            "this build has no release key, so it cannot tell a real release from a forged one: download the release yourself"
        );
    };
    let version = release.version().to_string();
    fs::create_dir_all(&options.install_dir)?;
    // Beside the destination, so that every rename stays on one volume.
    let work = tempfile::Builder::new()
        .prefix(".update-")
        .tempdir_in(&options.install_dir)
        .with_context(|| format!("cannot write in {}", options.install_dir.display()))?;
    let archive = fetch(options, &release, work.path(), key)?;
    let staging = work.path().join("files");
    fs::create_dir(&staging)?;
    let files = unpack(options, &archive, &staging)?;
    let staged = version_of(&staging.join(&options.program))?;
    if staged != version {
        bail!("the program of release {version} says it is version {staged}");
    }
    let plan: Vec<(PathBuf, PathBuf)> = files
        .iter()
        .map(|name| (staging.join(name), options.install_dir.join(name)))
        .collect();
    let swapped = swap(&plan)?;
    // Once more where it will run from.
    match version_of(&options.install_dir.join(&options.program)) {
        Ok(said) if said == version => swapped.keep(),
        outcome => {
            swapped.undo();
            bail!(
                "the new program did not start ({}); the old one is back",
                outcome.map_or_else(|e| e.to_string(), |v| format!("it says {v}"))
            );
        }
    }
    Ok(Outcome::Installed {
        version,
        files: plan.into_iter().map(|(_, to)| to).collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn options(dir: &Path) -> Options {
        Options {
            repository: ("o".into(), "r".into()),
            tag_prefix: "bridge-v".into(),
            archive_prefix: "p".into(),
            required: vec!["a.exe".into()],
            optional: vec!["b.exe".into(), "c.exe".into()],
            program: "a.exe".into(),
            current_version: "0.1.0".into(),
            install_dir: dir.into(),
            api_base_url: None,
            public_key: None,
            timeout: Duration::from_secs(5),
            max_download_bytes: 1024 * 1024,
        }
    }

    #[test]
    fn a_zip_gives_only_the_files_that_are_wanted() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("p.zip");
        let mut zip = zip::ZipWriter::new(fs::File::create(&archive).unwrap());
        for name in ["a.exe", "b.exe", "../escaped", "unwanted"] {
            zip.start_file(name, zip::write::SimpleFileOptions::default())
                .unwrap();
            zip.write_all(name.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
        let into = dir.path().join("into");
        fs::create_dir(&into).unwrap();
        let found = unpack(&options(dir.path()), &archive, &into).unwrap();
        assert_eq!(found, ["a.exe", "b.exe"]);
        assert_eq!(fs::read_dir(&into).unwrap().count(), 2);
        assert!(!dir.path().join("escaped").exists());
    }

    #[test]
    fn what_the_archive_lists_is_installed_too() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("p.zip");
        let mut zip = zip::ZipWriter::new(fs::File::create(&archive).unwrap());
        let list = "a.exe\nnew-helper.dll\n../escaped\n.hidden\nx.old\n";
        for (name, text) in [
            ("a.exe", "a"),
            ("new-helper.dll", "new"),
            ("../escaped", "no"),
            (".hidden", "no"),
            ("x.old", "no"),
            ("unlisted", "no"),
            (FILES, list),
        ] {
            zip.start_file(name, zip::write::SimpleFileOptions::default())
                .unwrap();
            zip.write_all(text.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
        let into = dir.path().join("into");
        fs::create_dir(&into).unwrap();
        let found = unpack(&options(dir.path()), &archive, &into).unwrap();
        assert_eq!(found, ["a.exe", FILES, "new-helper.dll"]);
        assert_eq!(fs::read_dir(&into).unwrap().count(), 3);
        assert!(!dir.path().join("escaped").exists());
    }

    #[test]
    fn a_swap_that_fails_leaves_what_was_there() {
        let dir = tempfile::tempdir().unwrap();
        let at = |name: &str| dir.path().join(name);
        for (name, text) in [("one", "old one"), ("two", "old two"), ("new1", "new one")] {
            fs::write(at(name), text).unwrap();
        }
        let failed = swap(&[(at("new1"), at("one")), (at("missing"), at("two"))]);
        assert!(failed.is_err());
        assert_eq!(fs::read_to_string(at("one")).unwrap(), "old one");
        assert_eq!(fs::read_to_string(at("two")).unwrap(), "old two");

        fs::write(at("new1"), "new one").unwrap();
        let swapped = swap(&[(at("new1"), at("one"))]).unwrap();
        assert_eq!(fs::read_to_string(at("one")).unwrap(), "new one");
        assert_eq!(fs::read_to_string(at("one.old")).unwrap(), "old one");
        swapped.undo();
        assert_eq!(fs::read_to_string(at("one")).unwrap(), "old one");
        assert!(!at("one.old").exists());

        fs::write(at("one.old"), "left over").unwrap();
        fs::write(at("one.old3"), "left over").unwrap();
        remove_old(dir.path(), &["one".into()]);
        assert!(!at("one.old").exists() && !at("one.old3").exists());
    }

    #[test]
    fn only_github_or_the_given_server_is_downloaded_from() {
        for good in [
            "https://github.com/o/r/releases/download/x",
            "https://api.github.com/x",
            "https://release-assets.githubusercontent.com/x",
        ] {
            check_url(good, None).unwrap();
        }
        for bad in [
            "http://github.com/x",
            "https://github.com.evil.example/x",
            "https://user@github.com/x",
            "https://github.com:8443/x",
            "http://127.0.0.1:9/x",
        ] {
            assert!(check_url(bad, None).is_err(), "{bad}");
        }
        check_url("http://127.0.0.1:9/x", Some("http://127.0.0.1:9")).unwrap();
        assert!(check_url("http://127.0.0.1:8/x", Some("http://127.0.0.1:9")).is_err());
        assert!(check_url("http://mirror.example/x", Some("http://mirror.example")).is_err());
    }

    #[test]
    fn keys_and_sums_are_read() {
        assert_eq!(decode::<2>("0aFF").unwrap(), [10, 255]);
        assert_eq!(decode::<3>("AQID").unwrap(), [1, 2, 3]);
        assert!(decode::<3>("AQ==").is_err());
        assert_eq!(listed("ab  x.zip\ncd *y.zip\n", "y.zip"), Some("cd"));
        assert_eq!(listed("ab  x.zip\n", "z"), None);
    }
}
