//! The executable forwarder against real `.cmd` shims and job objects on Windows.
#![cfg(windows)]
#![expect(clippy::unwrap_used, reason = "the helpers of a test fail it too")]

use std::collections::BTreeMap;
use std::fs;
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use tokio::sync::mpsc;
use tokio::time::{sleep, timeout};
use vr_lobby_minimal_bridge::contracts::{
    BridgeState, Config, FeatureSeam, Secret, SecretRef, SecretResolver, StreamRegistry,
    VideoWsRegistry,
};
use vr_lobby_minimal_bridge::exec::ExecFeature;
use vr_lobby_minimal_bridge_proto::{BridgeFrame, PageFrame};

struct NoSecrets;

impl SecretResolver for NoSecrets {
    fn env_secret_names(&self) -> Vec<String> {
        Vec::new()
    }

    fn resolve(&self, _reference: &SecretRef) -> anyhow::Result<Secret> {
        anyhow::bail!("no secrets in this test")
    }
}

fn feature(executables: &str) -> ExecFeature {
    let text = format!(
        "schema_version = 1\n[server]\nbind = \"127.0.0.1:0\"\norigins = []\n{executables}"
    );
    let config: Config = toml::from_str(&text).expect("a configuration");
    ExecFeature::new(BridgeState {
        config: Arc::new(config),
        secrets: Arc::new(NoSecrets),
        streams: Arc::new(StreamRegistry::default()),
        video_sockets: Arc::new(VideoWsRegistry::default()),
    })
}

struct Page(mpsc::Receiver<BridgeFrame>);

fn connect(feature: &ExecFeature) -> Page {
    let (sink, frames) = mpsc::channel(64);
    feature.page_connected(sink);
    Page(frames)
}

impl Page {
    async fn next(&mut self) -> BridgeFrame {
        let frame = timeout(Duration::from_secs(15), self.0.recv()).await;
        frame.expect("a frame in time").expect("an open sink")
    }

    async fn stdout(&mut self) -> (u64, String) {
        loop {
            match self.next().await {
                BridgeFrame::ExecStdout { seq, line, .. } => return (seq, line),
                BridgeFrame::ExecStderr { .. } => {}
                other => panic!("{other:?}"),
            }
        }
    }

    async fn exited(&mut self) -> Option<i32> {
        loop {
            if let BridgeFrame::ExecExited { code, .. } = self.next().await {
                return code;
            }
        }
    }

    async fn error(&mut self) -> (String, String) {
        match self.next().await {
            BridgeFrame::Error { code, message, .. } => (code, message),
            other => panic!("{other:?}"),
        }
    }
}

fn spawn(feature: &ExecFeature, id: &str, cwd_subpath: Option<&str>) {
    let frame = PageFrame::ExecSpawn {
        req_id: 1,
        id: id.to_owned(),
        args_extra: None,
        env: None,
        env_dirs: None,
        cwd_subpath: cwd_subpath.map(str::to_owned),
        terminal: None,
    };
    feature.page_frame(frame).expect("a frame of exec");
}

async fn spawned(page: &mut Page) -> (String, String) {
    match page.next().await {
        BridgeFrame::ExecSpawned { handle_id, cwd, .. } => (handle_id, cwd),
        other => panic!("{other:?}"),
    }
}

fn write(feature: &ExecFeature, handle_id: &str, line: &str) {
    feature
        .page_frame(PageFrame::ExecWrite {
            handle_id: handle_id.to_owned(),
            line: line.to_owned(),
        })
        .expect("a frame of exec");
}

async fn handles(feature: &ExecFeature, page: &mut Page) -> Vec<String> {
    feature
        .page_frame(PageFrame::ExecList { req_id: 9 })
        .expect("a frame of exec");
    loop {
        if let BridgeFrame::ExecListed { handles, .. } = page.next().await {
            return handles.into_iter().map(|h| h.handle_id).collect();
        }
    }
}

fn close(feature: &ExecFeature, handle_id: &str) {
    feature
        .page_frame(PageFrame::ExecClose {
            handle_id: handle_id.to_owned(),
        })
        .expect("a frame of exec");
}

fn attach(feature: &ExecFeature, handle_id: &str) {
    feature
        .page_frame(PageFrame::ExecAttach {
            req_id: 2,
            handle_id: handle_id.to_owned(),
        })
        .expect("a frame of exec");
}

fn alive(pid: u32) -> bool {
    let output = std::process::Command::new("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
        .output()
        .expect("tasklist runs");
    String::from_utf8_lossy(&output.stdout).contains(&format!("\"{pid}\""))
}

async fn gone(pid: u32) {
    let start = Instant::now();
    while alive(pid) {
        assert!(
            start.elapsed() < Duration::from_secs(10),
            "{pid} still runs"
        );
        sleep(Duration::from_millis(100)).await;
    }
}

fn write_cmd_wrapper(dir: &std::path::Path, name: &str, script: &str) {
    let ps1 = format!("{name}.ps1");
    fs::write(dir.join(&ps1), script).unwrap();
    let cmd = format!(
        "@echo off\r\npowershell.exe -NoProfile -ExecutionPolicy Bypass -File \"%~dp0{ps1}\" %*\r\n"
    );
    fs::write(dir.join(format!("{name}.cmd")), cmd).unwrap();
}

#[tokio::test]
async fn cmd_shim_spawn_write_attach_and_close() {
    let root = tempfile::tempdir().unwrap();
    let bin = root.path().join("bin");
    let work = root.path().join("work");
    let sub = work.join("sub");
    fs::create_dir_all(&bin).unwrap();
    fs::create_dir_all(&sub).unwrap();
    // Extensionless file beside `shim.cmd` must be skipped, and `planted.cmd` in `cwd` ignored.
    fs::write(bin.join("shim"), "not a windows executable").unwrap();
    write_cmd_wrapper(
        &bin,
        "shim",
        r#"
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ($line -eq 'quit') { break }
  [Console]::Out.WriteLine("got:$line")
  [Console]::Error.WriteLine('note')
}
"#,
    );
    write_cmd_wrapper(&work, "planted", "[Console]::Out.WriteLine('bad')\n");
    let inherited = std::env::var("PATH").unwrap_or_default();
    let mixed_path = format!("{};{}", bin.display(), inherited);
    let missing = root.path().join("missing");
    let config = format!(
        r#"
[[features.executables]]
id = "shim"
kind = "stdio-lines"
command = "shim"
cwd = '''{work}'''
env = {{ Path = '''{mixed_path}''' }}
grace_ttl_s = 30

[[features.executables]]
id = "planted"
kind = "stdio-lines"
command = "planted"
cwd = '''{work}'''

[[features.executables]]
id = "missing"
kind = "stdio-lines"
command = "shim"
cwd = '''{missing}'''
extra_path = ['''{bin}''']
"#,
        work = work.display(),
        bin = bin.display(),
        missing = missing.display(),
    );
    let feature = feature(&config);
    let mut page = connect(&feature);

    spawn(&feature, "planted", None);
    assert_eq!(page.error().await.0, "failed");

    spawn(&feature, "missing", None);
    let (code, message) = page.error().await;
    assert_eq!(code, "failed");
    assert!(message.contains("cwd"), "{message}");

    spawn(&feature, "shim", Some("..\\bin"));
    assert_eq!(page.error().await.0, "denied");
    spawn(&feature, "shim", Some("nope"));
    assert_eq!(page.error().await.0, "denied");

    spawn(&feature, "shim", Some("sub"));
    let (handle, cwd) = spawned(&mut page).await;
    assert!(!cwd.starts_with(r"\\?\"), "{cwd}");
    assert!(cwd.ends_with("sub"), "{cwd}");

    write(&feature, &handle, "one");
    let (seq, line) = page.stdout().await;
    assert_eq!((seq, line.as_str()), (0, "got:one"));
    assert_eq!(
        handles(&feature, &mut page).await,
        std::slice::from_ref(&handle)
    );

    feature.page_disconnected();
    sleep(Duration::from_millis(200)).await;
    let mut page = connect(&feature);
    attach(&feature, &handle);
    match page.next().await {
        BridgeFrame::ExecAttached { cwd, truncated, .. } => {
            assert!(!cwd.starts_with(r"\\?\"), "{cwd}");
            assert!(!truncated);
        }
        other => panic!("{other:?}"),
    }
    assert_eq!(page.stdout().await, (0, "got:one".to_owned()));

    close(&feature, &handle);
    page.exited().await;
    sleep(Duration::from_millis(100)).await;
    assert!(handles(&feature, &mut page).await.is_empty());
}

#[tokio::test]
async fn job_object_kills_grandchild_on_close() {
    let root = tempfile::tempdir().unwrap();
    let bin = root.path().join("bin");
    fs::create_dir_all(&bin).unwrap();
    write_cmd_wrapper(
        &bin,
        "tree",
        r#"
$child = Start-Process powershell.exe -ArgumentList '-NoProfile','-Command','Start-Sleep 60' -PassThru -WindowStyle Hidden
[Console]::Out.WriteLine($child.Id)
[Console]::Out.Flush()
Start-Sleep 60
"#,
    );
    let config = format!(
        r#"
[[features.executables]]
id = "tree"
kind = "stdio-lines"
command = "tree"
extra_path = ['''{bin}''']
"#,
        bin = bin.display(),
    );
    let feature = feature(&config);
    let mut page = connect(&feature);
    spawn(&feature, "tree", None);
    let (handle, _) = spawned(&mut page).await;
    let (_, pid_text) = page.stdout().await;
    let grandchild: u32 = pid_text.trim().parse().expect("grandchild pid");
    assert!(
        alive(grandchild),
        "grandchild {grandchild} should be running"
    );

    close(&feature, &handle);
    page.exited().await;
    gone(grandchild).await;
}

#[tokio::test]
async fn oneshot_file_runs_cmd_shim() {
    let root = tempfile::tempdir().unwrap();
    let bin = root.path().join("bin");
    fs::create_dir_all(&bin).unwrap();
    write_cmd_wrapper(
        &bin,
        "tagfile",
        r#"
param([string]$File, [string]$Tag)
$stdin = [Console]::In.ReadToEnd()
$existing = if (Test-Path $File) { [IO.File]::ReadAllText($File) } else { '' }
[IO.File]::WriteAllText($File, "$Tag|$stdin|$existing", [Text.UTF8Encoding]::new($false))
[Console]::Out.Write("ok:$Tag")
"#,
    );
    let config = format!(
        r#"
[[features.executables]]
id = "tagfile"
kind = "oneshot-file"
command = "tagfile {{file}} {{tag}}"
allowed_placeholders = ["tag"]
extra_path = ['''{bin}''']
"#,
        bin = bin.display(),
    );
    let feature = feature(&config);
    let mut page = connect(&feature);

    let bad_frame = PageFrame::ExecRun {
        req_id: 3,
        id: "tagfile".to_owned(),
        placeholders: Some(BTreeMap::from([("tag".to_owned(), "a;b".to_owned())])),
        stdin_b64: None,
        input_file_b64: None,
        timeout_ms: None,
    };
    feature.page_frame(bad_frame).unwrap();
    assert_eq!(page.error().await.0, "invalid");

    let run_frame = PageFrame::ExecRun {
        req_id: 4,
        id: "tagfile".to_owned(),
        placeholders: Some(BTreeMap::from([("tag".to_owned(), "win_1".to_owned())])),
        stdin_b64: Some(BASE64.encode("hello")),
        input_file_b64: Some(BASE64.encode("wave")),
        timeout_ms: Some(15_000),
    };
    feature.page_frame(run_frame).unwrap();
    match page.next().await {
        BridgeFrame::ExecResult {
            ok,
            stdout_b64,
            output_file_b64,
            error,
            ..
        } => {
            assert!(ok, "{error:?}");
            assert_eq!(BASE64.decode(stdout_b64.unwrap()).unwrap(), b"ok:win_1");
            assert_eq!(
                BASE64.decode(output_file_b64.unwrap()).unwrap(),
                b"win_1|hello|wave"
            );
        }
        other => panic!("{other:?}"),
    }
}

#[tokio::test]
async fn cmd_shim_clean_env_and_env_paths() {
    let root = tempfile::tempdir().unwrap();
    let bin = root.path().join("bin");
    let work = root.path().join("work");
    let iso = root.path().join("iso");
    fs::create_dir_all(&bin).unwrap();
    fs::create_dir_all(&work).unwrap();
    write_cmd_wrapper(
        &bin,
        "envcheck",
        r#"
[Console]::Out.WriteLine("$($env:USERPROFILE)|$($env:APPDATA)|$($env:LOCALAPPDATA)|$($env:CLAUDE_CONFIG_DIR)|$($env:TMP)|$($env:TEMP)|$($env:USERNAME)|$($env:CUSTOM)")
"#,
    );
    let config = format!(
        r#"
[[features.executables]]
id = "envcheck"
kind = "stdio-lines"
command = "envcheck"
cwd = '''{work}'''
extra_path = ['''{bin}''']
clean_env = true
env = {{ CUSTOM = "ok" }}
env_paths = {{ USERPROFILE = '''{iso}\home''', APPDATA = '''{iso}\appdata''', LOCALAPPDATA = '''{iso}\local''', CLAUDE_CONFIG_DIR = '''{iso}\config''', TMP = '''{iso}\tmp''', TEMP = '''{iso}\tmp''' }}
"#,
        work = work.display(),
        bin = bin.display(),
        iso = iso.display(),
    );
    let feature = feature(&config);
    let mut page = connect(&feature);
    spawn(&feature, "envcheck", None);
    let (_, cwd) = spawned(&mut page).await;
    assert!(!cwd.starts_with(r"\\?\"), "{cwd}");
    let (_, line) = page.stdout().await;
    let parts: Vec<&str> = line.split('|').collect();
    assert_eq!(parts.len(), 8, "{line}");
    for part in &parts[..6] {
        assert!(!part.starts_with(r"\\?\"), "{part}");
        assert!(std::path::Path::new(part).is_dir(), "{part} missing");
    }
    assert_eq!(parts[6], "");
    assert_eq!(parts[7], "ok");
    page.exited().await;
}
