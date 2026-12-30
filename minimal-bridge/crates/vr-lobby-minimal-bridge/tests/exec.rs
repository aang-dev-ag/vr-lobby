//! The executable forwarder against real programs, through the seam the server uses.
#![cfg(unix)]

use std::collections::BTreeMap;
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

/// `HOME` stands for a secret the bridge got from its environment.
struct FakeSecrets;

impl SecretResolver for FakeSecrets {
    fn env_secret_names(&self) -> Vec<String> {
        vec!["HOME".to_owned()]
    }

    fn resolve(&self, _reference: &SecretRef) -> anyhow::Result<Secret> {
        Ok(Secret::new("mapped-value"))
    }
}

fn feature(executables: &str) -> ExecFeature {
    let text = format!(
        "schema_version = 1\n[server]\nbind = \"127.0.0.1:0\"\norigins = []\n{executables}"
    );
    let config: Config = toml::from_str(&text).expect("a configuration");
    ExecFeature::new(BridgeState {
        config: Arc::new(config),
        secrets: Arc::new(FakeSecrets),
        streams: Arc::new(StreamRegistry::default()),
        video_sockets: Arc::new(VideoWsRegistry::default()),
    })
}

/// An executable that runs `script` in `sh`.
fn shell(id: &str, kind: &str, script: &str, extra: &str) -> String {
    format!(
        "[[features.executables]]\nid = \"{id}\"\nkind = \"{kind}\"\n\
         command = '''sh -c \"{script}\"'''\n{extra}\n"
    )
}

struct Page(mpsc::Receiver<BridgeFrame>);

fn connect(feature: &ExecFeature) -> Page {
    let (sink, frames) = mpsc::channel(64);
    feature.page_connected(sink);
    Page(frames)
}

impl Page {
    async fn next(&mut self) -> BridgeFrame {
        let frame = timeout(Duration::from_secs(10), self.0.recv()).await;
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

    async fn exited(&mut self) -> (Option<i32>, Option<i32>) {
        loop {
            if let BridgeFrame::ExecExited { code, signal, .. } = self.next().await {
                return (code, signal);
            }
        }
    }

    async fn error_code(&mut self) -> String {
        match self.next().await {
            BridgeFrame::Error { code, .. } => code,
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
    let frame = PageFrame::ExecWrite {
        handle_id: handle_id.to_owned(),
        line: line.to_owned(),
    };
    feature.page_frame(frame).expect("a frame of exec");
}

async fn handles(feature: &ExecFeature, page: &mut Page) -> Vec<String> {
    let frame = PageFrame::ExecList { req_id: 9 };
    feature.page_frame(frame).expect("a frame of exec");
    loop {
        if let BridgeFrame::ExecListed { handles, .. } = page.next().await {
            return handles.into_iter().map(|h| h.handle_id).collect();
        }
    }
}

fn close(feature: &ExecFeature, handle_id: &str) {
    let handle_id = handle_id.to_owned();
    feature
        .page_frame(PageFrame::ExecClose { handle_id })
        .expect("a frame of exec");
}

fn attach(feature: &ExecFeature, handle_id: &str) {
    let handle_id = handle_id.to_owned();
    let frame = PageFrame::ExecAttach {
        req_id: 2,
        handle_id,
    };
    feature.page_frame(frame).expect("a frame of exec");
}

fn alive(pid: &str) -> bool {
    let status = std::process::Command::new("kill")
        .args(["-0", pid])
        .stderr(std::process::Stdio::null())
        .status();
    status.expect("kill runs").success()
}

async fn gone(pid: &str) {
    let start = Instant::now();
    while alive(pid) {
        assert!(start.elapsed() < Duration::from_secs(8), "{pid} still runs");
        sleep(Duration::from_millis(50)).await;
    }
}

const ECHO: &str = "while read l; do echo got:$l; echo note >&2; done";

#[tokio::test]
async fn spawn_write_list_close() {
    let feature = feature(&shell("echo", "stdio-lines", ECHO, ""));
    let mut page = connect(&feature);
    spawn(&feature, "echo", None);
    let (handle, cwd) = spawned(&mut page).await;
    assert_eq!(handle.len(), 32);
    assert!(!cwd.is_empty());

    write(&feature, &handle, "one");
    let (mut out, mut noted) = (None, false);
    while out.is_none() || !noted {
        match page.next().await {
            BridgeFrame::ExecStdout { seq, line, .. } => out = Some((seq, line)),
            BridgeFrame::ExecStderr { text, .. } => noted = text == "note",
            other => panic!("{other:?}"),
        }
    }
    assert_eq!(out, Some((0, "got:one".to_owned())));
    assert_eq!(
        handles(&feature, &mut page).await,
        std::slice::from_ref(&handle)
    );

    close(&feature, &handle);
    page.exited().await;
    sleep(Duration::from_millis(100)).await;
    assert!(handles(&feature, &mut page).await.is_empty());
    write(&feature, &handle, "late");
    assert_eq!(page.error_code().await, "not_found");
}

#[tokio::test]
async fn a_reloaded_page_attaches_and_is_replayed() {
    // More lines than the buffer holds, written once the page is gone.
    let script = "echo $$; read l; seq 1 5000; echo done >&2; read l";
    let feature = feature(&shell("agent", "stdio-lines", script, "grace_ttl_s = 30"));
    let mut page = connect(&feature);
    spawn(&feature, "agent", None);
    let (handle, _) = spawned(&mut page).await;
    let (_, pid) = page.stdout().await;
    write(&feature, &handle, "go");
    feature.page_disconnected();
    sleep(Duration::from_millis(1000)).await;
    assert!(alive(&pid));

    let mut page = connect(&feature);
    assert_eq!(
        handles(&feature, &mut page).await,
        std::slice::from_ref(&handle)
    );
    attach(&feature, &handle);
    match page.next().await {
        BridgeFrame::ExecAttached { truncated, .. } => assert!(truncated),
        other => panic!("{other:?}"),
    }
    let (first, line) = page.stdout().await;
    assert!(first > 0);
    assert_eq!(line, first.to_string());
    let mut last = first;
    while last < 5000 {
        let (seq, _) = page.stdout().await;
        assert_eq!(seq, last + 1);
        last = seq;
    }
    write(&feature, &handle, "end");
    assert_eq!(page.exited().await, (Some(0), None));
}

#[tokio::test]
async fn a_slow_attached_page_loses_nothing() {
    let feature = feature(&shell("many", "stdio-lines", "read l; seq 1 9000", ""));
    let mut page = connect(&feature);
    spawn(&feature, "many", None);
    let (handle, _) = spawned(&mut page).await;
    write(&feature, &handle, "go");
    sleep(Duration::from_millis(500)).await;
    for expected in 0..9000 {
        assert_eq!(page.stdout().await.0, expected);
    }
    page.exited().await;
}

#[tokio::test]
async fn the_grace_time_ends_the_whole_tree() {
    let script = "sleep 60 & echo $!; echo $$; wait";
    let feature = feature(&shell("tree", "stdio-lines", script, "grace_ttl_s = 1"));
    let mut page = connect(&feature);
    spawn(&feature, "tree", None);
    spawned(&mut page).await;
    let (_, child) = page.stdout().await;
    let (_, parent) = page.stdout().await;
    feature.page_disconnected();
    assert!(alive(&child));
    gone(&parent).await;
    gone(&child).await;
    let mut page = connect(&feature);
    assert!(handles(&feature, &mut page).await.is_empty());
}

#[tokio::test]
async fn dropping_the_feature_ends_its_processes() {
    let feature = feature(&shell(
        "tree",
        "stdio-lines",
        "sleep 60 & echo $!; wait",
        "",
    ));
    let mut page = connect(&feature);
    spawn(&feature, "tree", None);
    spawned(&mut page).await;
    let (_, child) = page.stdout().await;
    drop(feature);
    gone(&child).await;
}

#[tokio::test]
async fn secrets_are_stripped_unless_mapped() {
    let script = "echo ${HOME:-none} ${TOKEN:-none} $PLAIN";
    let mapped = "env = { PLAIN = \"p\" }\nenv_secrets = { TOKEN = \"env:HOME\" }";
    let feature = feature(&shell("env", "stdio-lines", script, mapped));
    let mut page = connect(&feature);
    spawn(&feature, "env", None);
    spawned(&mut page).await;
    assert_eq!(page.stdout().await.1, "none mapped-value p");
}

#[tokio::test]
async fn cwd_subpath_stays_inside_and_cwd_is_never_searched() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let root = tempfile::tempdir().unwrap();
    let base = root.path().join("base");
    std::fs::create_dir_all(base.join("inner")).unwrap();
    symlink(root.path(), base.join("out")).unwrap();
    let planted = base.join("planted-program");
    std::fs::write(&planted, "#!/bin/sh\necho ran\n").unwrap();
    std::fs::set_permissions(&planted, std::fs::Permissions::from_mode(0o755)).unwrap();
    let cwd = format!("cwd = \"{}\"", base.display());
    let config = shell("pwd", "stdio-lines", "pwd", &cwd)
        + &format!(
            "[[features.executables]]\nid = \"planted\"\nkind = \"stdio-lines\"\n\
             command = \"planted-program\"\n{cwd}\n"
        );
    let feature = feature(&config);
    let mut page = connect(&feature);
    for bad in ["", ".", "..", "inner/../..", "/tmp", "out", "missing"] {
        spawn(&feature, "pwd", Some(bad));
        assert_eq!(page.error_code().await, "denied", "{bad}");
    }
    spawn(&feature, "planted", None);
    assert_eq!(page.error_code().await, "failed");
    spawn(&feature, "nothing", None);
    assert_eq!(page.error_code().await, "unknown_id");

    spawn(&feature, "pwd", Some("inner"));
    let (_, reported) = spawned(&mut page).await;
    assert!(reported.ends_with("inner"));
    assert!(page.stdout().await.1.ends_with("base/inner"));
}

struct Outcome {
    ok: bool,
    stdout: Vec<u8>,
    file: Option<Vec<u8>>,
    stderr: String,
    error: String,
}

fn run(
    feature: &ExecFeature,
    id: &str,
    placeholders: &[(&str, &str)],
    stdin: Option<&str>,
    input: Option<&str>,
    timeout_ms: Option<u32>,
) {
    let values: BTreeMap<String, String> = placeholders
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect();
    let frame = PageFrame::ExecRun {
        req_id: 3,
        id: id.to_owned(),
        placeholders: Some(values),
        stdin_b64: stdin.map(|s| BASE64.encode(s)),
        input_file_b64: input.map(|s| BASE64.encode(s)),
        timeout_ms,
    };
    feature.page_frame(frame).expect("a frame of exec");
}

async fn result(page: &mut Page) -> Outcome {
    let decode = |s: String| BASE64.decode(s).expect("base64");
    match page.next().await {
        BridgeFrame::ExecResult {
            ok,
            stdout_b64,
            output_file_b64,
            stderr,
            error,
            ..
        } => Outcome {
            ok,
            stdout: stdout_b64.map(decode).unwrap_or_default(),
            file: output_file_b64.map(decode),
            stderr: stderr.unwrap_or_default(),
            error: error.unwrap_or_default(),
        },
        other => panic!("{other:?}"),
    }
}

#[tokio::test]
async fn oneshot_takes_input_and_gives_the_file() {
    let voice = "allowed_placeholders = [\"voice\"]";
    let tts = "{ echo $1; cat; } > $0; stat -f %Lp $0 2>/dev/null || stat -c %a $0; echo warn >&2";
    let config = format!(
        "[[features.executables]]\nid = \"tts\"\nkind = \"oneshot-file\"\n\
         command = '''sh -c '{tts}' {{file}} {{voice}}'''\n{voice}\n"
    ) + "[[features.executables]]\nid = \"stt\"\nkind = \"oneshot-file\"\n\
         command = \"cat {file}\"\n";
    let feature = feature(&config);
    let mut page = connect(&feature);

    run(
        &feature,
        "tts",
        &[("voice", "af_1")],
        Some("hello"),
        None,
        None,
    );
    let made = result(&mut page).await;
    assert!(made.ok, "{}", made.error);
    assert_eq!(made.file.as_deref(), Some(&b"af_1\nhello"[..]));
    assert_eq!(made.stderr, "warn\n");

    // What only read its input does not get it back.
    run(&feature, "stt", &[], None, Some("sound"), None);
    let heard = result(&mut page).await;
    assert!(heard.ok);
    assert_eq!(heard.stdout, b"sound");
    assert_eq!(heard.file, None);

    for bad in [
        ("voice", "a; rm -rf /"),
        ("voice", "../x"),
        ("file", "x"),
        ("other", "x"),
    ] {
        run(&feature, "tts", &[bad], None, None, None);
        assert_eq!(page.error_code().await, "invalid", "{bad:?}");
    }
    run(&feature, "tts", &[], None, None, None);
    assert_eq!(page.error_code().await, "invalid");
}

#[tokio::test]
async fn oneshot_is_killed_at_its_time_limit_with_all_it_started() {
    let script = "sleep 60 & echo $!; wait";
    let failing = shell("fail", "oneshot-file", "echo why >&2; exit 3", "");
    let feature = feature(&(shell("slow", "oneshot-file", script, "") + &failing));
    let mut page = connect(&feature);
    let start = Instant::now();
    run(&feature, "slow", &[], None, None, Some(500));
    let slow = result(&mut page).await;
    assert!(!slow.ok);
    assert!(slow.error.contains("longer than 500 ms"), "{}", slow.error);
    assert!(start.elapsed() < Duration::from_secs(10));
    gone(String::from_utf8(slow.stdout).unwrap().trim()).await;

    run(&feature, "fail", &[], None, None, None);
    let failed = result(&mut page).await;
    assert!(!failed.ok);
    assert_eq!(failed.stderr, "why\n");
}

#[tokio::test]
async fn clean_env_and_env_paths_isolate_the_executable() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let iso_home = dir.path().join("iso-home");
    let iso_cfg = dir.path().join("iso-cfg");
    let config = format!(
        "[[features.executables]]\nid = \"iso\"\nkind = \"stdio-lines\"\ncommand = \"env\"\n         clean_env = true\nenv = {{ CUSTOM = \"ok\" }}\n         env_paths = {{ HOME = \"{}\", CLAUDE_CONFIG_DIR = \"{}\" }}\n",
        iso_home.display(),
        iso_cfg.display(),
    );
    let feature = feature(&config);
    let mut page = connect(&feature);
    spawn(&feature, "iso", None);
    spawned(&mut page).await;
    let mut seen = BTreeMap::new();
    loop {
        match page.next().await {
            BridgeFrame::ExecStdout { line, .. } => {
                if let Some((k, v)) = line.split_once('=') {
                    seen.insert(k.to_owned(), v.to_owned());
                }
            }
            BridgeFrame::ExecExited { .. } => break,
            BridgeFrame::ExecStderr { .. } => {}
            other => panic!("{other:?}"),
        }
    }
    let allowed = [
        "PATH",
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
        "HOME",
        "CLAUDE_CONFIG_DIR",
        "CUSTOM",
    ];
    for key in seen.keys() {
        assert!(allowed.contains(&key.as_str()), "unexpected env var {key}");
    }
    assert_eq!(seen["HOME"], iso_home.display().to_string());
    assert_eq!(seen["CLAUDE_CONFIG_DIR"], iso_cfg.display().to_string());
    assert_eq!(seen["CUSTOM"], "ok");
    assert!(iso_home.is_dir());
    assert!(iso_cfg.is_dir());
    assert_eq!(
        std::fs::metadata(&iso_cfg).unwrap().permissions().mode() & 0o777,
        0o700
    );
}

fn spawn_with(feature: &ExecFeature, id: &str, env: &[(&str, &str)], dirs: &[(&str, &str)]) {
    let map = |pairs: &[(&str, &str)]| -> BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect()
    };
    let frame = PageFrame::ExecSpawn {
        req_id: 1,
        id: id.to_owned(),
        args_extra: None,
        cwd_subpath: None,
        env: Some(map(env)),
        env_dirs: Some(map(dirs)),
        terminal: None,
    };
    // A refusal is answered with an `error` frame.
    let _ = feature.page_frame(frame);
}

#[tokio::test]
async fn the_page_sets_variables_only_where_allowed() {
    let script = "echo $FROM_PAGE $OWN";
    let exes = shell(
        "open",
        "stdio-lines",
        script,
        "page_env = true\nenv = { OWN = \"config\" }",
    ) + &shell("shut", "stdio-lines", script, "");
    let feature = feature(&exes);
    let mut page = connect(&feature);

    spawn_with(
        &feature,
        "open",
        &[("FROM_PAGE", "page"), ("OWN", "page")],
        &[],
    );
    spawned(&mut page).await;
    assert_eq!(page.stdout().await.1, "page config");
    page.exited().await;

    spawn_with(&feature, "shut", &[("FROM_PAGE", "page")], &[]);
    assert_eq!(page.error_code().await, "denied");
    spawn_with(&feature, "open", &[("NODE_OPTIONS", "--require x")], &[]);
    assert_eq!(page.error_code().await, "denied");
    spawn_with(&feature, "open", &[("PATH", "/tmp")], &[]);
    assert_eq!(page.error_code().await, "denied");
    spawn_with(&feature, "open", &[], &[("HOME_DIR", "../outside")]);
    assert_eq!(page.error_code().await, "invalid");
}
