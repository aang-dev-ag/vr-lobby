//! The parts that need no server: secrets, stream tickets, the splitting of commands, the output
//! buffer and the checks of addresses.

#![expect(clippy::unwrap_used, reason = "the helpers of a test fail it too")]

use std::collections::BTreeMap;
use std::net::{IpAddr, Ipv4Addr};
use std::path::PathBuf;

use axum::extract::ws::WebSocket;
use futures_util::future::BoxFuture;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use vr_lobby_minimal_bridge::config;
use vr_lobby_minimal_bridge::contracts::{
    MAX_STREAM_TICKETS, Secret, SecretRef, StreamRegistry, StreamTarget,
};
use vr_lobby_minimal_bridge::exec::argv::{self, ArgvError, expand, split};
use vr_lobby_minimal_bridge::exec::buffer::{Buffer, MAX_STDOUT_LINES};
use vr_lobby_minimal_bridge::exec::launch::find_program_in;
use vr_lobby_minimal_bridge::optional::open_url::opener;
use vr_lobby_minimal_bridge::optional::web_fetch::{fetch, is_public_ip};
use vr_lobby_minimal_bridge::optional::web_url;
use vr_lobby_minimal_bridge::paths::strip_verbatim;
use vr_lobby_minimal_bridge::tls::ensure_crypto_provider;
use vr_lobby_minimal_bridge_proto::BridgeFrame;

#[test]
fn a_secret_never_prints() {
    let secret = Secret::new("hunter2");
    assert_eq!(format!("{secret} {secret:?}"), "[redacted] [redacted]");
    assert_eq!(secret.expose(), "hunter2");
}

#[test]
fn references() {
    assert_eq!("keyring:a".parse(), Ok(SecretRef::Keyring("a".into())));
    assert_eq!("env:KEY".parse(), Ok(SecretRef::Env("KEY".into())));
    assert_eq!(
        "file:/x/y".parse(),
        Ok(SecretRef::File(PathBuf::from("/x/y")))
    );
    for bad in ["", "hunter2", "env:", "keyring:", "vault:a", "env:A=B"] {
        let error = bad.parse::<SecretRef>().unwrap_err();
        assert!(bad.is_empty() || !error.to_string().contains("hunter2"));
    }
}

struct Nothing;

impl StreamTarget for Nothing {
    fn run(self: Box<Self>, _socket: WebSocket) -> BoxFuture<'static, ()> {
        Box::pin(async {})
    }
}

#[test]
fn a_ticket_is_taken_once() {
    let registry = StreamRegistry::default();
    let id = registry.register(Box::new(Nothing)).unwrap();
    assert_eq!(id.len(), 32);
    assert!(registry.take(&id).is_some());
    assert!(registry.take(&id).is_none());
    assert_eq!(registry.expire(), 0);
}

#[test]
fn tickets_are_limited() {
    let registry = StreamRegistry::default();
    for _ in 0..MAX_STREAM_TICKETS {
        registry.register(Box::new(Nothing)).unwrap();
    }
    assert!(registry.register(Box::new(Nothing)).is_err());
    registry.clear();
    assert!(registry.register(Box::new(Nothing)).is_ok());
}

#[test]
fn splits_without_a_shell() {
    let split = |line| split(line).unwrap();
    assert_eq!(split("npx -y  pi-acp"), ["npx", "-y", "pi-acp"]);
    assert_eq!(
        split(r#""C:\Program Files\a.exe" 'x y' a\ b C:\t\a.exe"#),
        [r"C:\Program Files\a.exe", "x y", "a b", r"C:\t\a.exe"]
    );
    assert_eq!(
        split(r#"a "q\"uo\\te" $HOME * '' x';'y"#),
        ["a", r#"q"uo\te"#, "$HOME", "*", "", "x;y"]
    );
    assert_eq!(
        split(r#""\\nas\a.exe" \\nas\x"#),
        [r"\\nas\a.exe", r"\\nas\x"]
    );
    assert_eq!(argv::split("a 'b"), Err(ArgvError::Unclosed('\'')));
    assert_eq!(argv::split("  "), Err(ArgvError::Empty));
    assert_eq!(argv::split("'' x"), Err(ArgvError::Empty));
}

#[test]
fn fills_only_what_is_allowed() {
    let argv = split(r#"{voice} -v={voice} {file}.txt '{"a":1}' ${HOME}"#).unwrap();
    let allowed = vec!["voice".to_owned()];
    let one = |name: &str, value: &str| BTreeMap::from([(name.into(), value.into())]);
    assert_eq!(
        expand(&argv, &allowed, &one("voice", "af_1-b"), "/t/f").unwrap(),
        ["{voice}", "-v=af_1-b", "/t/f.txt", r#"{"a":1}"#, "${HOME}"]
    );
    for bad in ["", "a b", "a;b", "{file}", "../x", &"a".repeat(65)] {
        let refused = expand(&argv, &allowed, &one("voice", bad), "f");
        assert_eq!(refused, Err(ArgvError::BadValue("voice".into())), "{bad}");
    }
    for name in ["file", "other"] {
        let refused = expand(&argv, &allowed, &one(name, "a"), "f");
        assert_eq!(refused, Err(ArgvError::NotAllowed(name.into())));
    }
    let missing = expand(&argv, &allowed, &BTreeMap::new(), "f");
    assert_eq!(missing, Err(ArgvError::Missing("voice".into())));
}

#[test]
fn the_oldest_go_and_the_attached_page_is_waited_for() {
    let mut buffer = Buffer::default();
    buffer.cursor = Some(0);
    buffer.push_stderr("e".into());
    for n in 0..MAX_STDOUT_LINES {
        assert!(!buffer.would_lose(1));
        buffer.push_stdout(n.to_string());
    }
    assert!(buffer.would_lose(1));
    assert!(!buffer.truncated);
    buffer.cursor = None;
    assert!(!buffer.would_lose(1));
    buffer.push_stdout("last".into());
    assert!(buffer.truncated);
    let (next, first) = buffer.frame_from(0, "h").unwrap();
    assert!(matches!(first, BridgeFrame::ExecStderr { .. }));
    let (_, second) = buffer.frame_from(next, "h").unwrap();
    assert!(matches!(second, BridgeFrame::ExecStdout { seq: 1, .. }));
    assert!(buffer.frame_from(buffer.end(), "h").is_none());
}

#[test]
fn only_web_addresses_become_an_argument() {
    for bad in [
        "",
        "-a Calculator",
        "file:///etc/passwd",
        "javascript:alert(1)",
        "vscode://x",
        "https://a.example/\n",
        "http://",
    ] {
        assert!(web_url(bad).is_none(), "{bad}");
    }
    let url = web_url("HTTPS://a.example/?q=a b&x=\"y\"").unwrap();
    let command = opener(&url);
    let last = command.as_std().get_args().last().unwrap();
    assert_eq!(last, "https://a.example/?q=a%20b&x=%22y%22");
}

#[test]
fn only_public_addresses() {
    for bad in [
        "0.0.0.0",
        "10.0.0.1",
        "100.64.0.1",
        "127.0.0.1",
        "169.254.169.254",
        "172.16.0.1",
        "192.168.1.1",
        "192.0.2.1",
        "198.18.0.1",
        "224.0.0.1",
        "255.255.255.255",
        "::",
        "::1",
        "::ffff:127.0.0.1",
        "::ffff:8.8.8.8",
        "fc00::1",
        "fe80::1",
        "ff02::1",
        "2001:db8::1",
        "2001::1",
        "2002:7f00:1::",
        "64:ff9b::7f00:1",
    ] {
        assert!(!is_public_ip(bad.parse().unwrap()), "{bad}");
    }
    for good in ["1.1.1.1", "8.8.8.8", "2606:4700::1111", "64:ff9b::808:808"] {
        assert!(is_public_ip(good.parse().unwrap()), "{good}");
    }
}

/// Answers every connection with `response`.
async fn server(response: &'static str) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let _ = socket.read(&mut [0; 1024]).await;
            let _ = socket.write_all(response.as_bytes()).await;
        }
    });
    format!("http://{address}/")
}

/// Stands in for the public internet: the test server's address alone.
fn test_server_only(ip: IpAddr) -> bool {
    ip == IpAddr::V4(Ipv4Addr::LOCALHOST)
}

#[tokio::test]
async fn every_redirect_hop_is_web_url() {
    ensure_crypto_provider();
    let url =
        server("HTTP/1.1 302 Found\r\nLocation: http://127.0.0.2:9/\r\nContent-Length: 0\r\n\r\n")
            .await;
    let error = fetch(&url, test_server_only).await.err().unwrap();
    assert_eq!(error, "only public addresses can be fetched");
}

#[tokio::test]
async fn bytes_and_type_as_they_are() {
    ensure_crypto_provider();
    let url =
        server("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 8\r\n\r\n<b>x</b>")
            .await;
    let page = fetch(&url, test_server_only).await.unwrap();
    assert_eq!(page.body, b"<b>x</b>");
    assert_eq!(page.content_type.as_deref(), Some("text/html"));
    assert!(!page.truncated);
}

#[test]
fn strips_windows_verbatim_drive_prefix_only() {
    assert_eq!(
        strip_verbatim(PathBuf::from(r"\\?\C:\work\sub")),
        PathBuf::from(r"C:\work\sub")
    );
    assert_eq!(
        strip_verbatim(PathBuf::from(r"\\?\d:/work")),
        PathBuf::from("d:/work")
    );
    assert_eq!(
        strip_verbatim(PathBuf::from(r"\\?\UNC\server\share\file")),
        PathBuf::from(r"\\?\UNC\server\share\file")
    );
    assert_eq!(
        strip_verbatim(PathBuf::from("/tmp/x")),
        PathBuf::from("/tmp/x")
    );
}

#[test]
fn windows_program_lookup_uses_startable_pathext_and_ignores_relative_dirs() {
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("bin");
    std::fs::create_dir(&bin).unwrap();
    for file in ["npx", "npx.js", "npx.vbs", "npx.cmd", "my.tool.cmd"] {
        std::fs::write(bin.join(file), "x").unwrap();
    }
    let search = [PathBuf::from("."), bin.clone()];
    let exists = |p: &std::path::Path| p.is_file();
    let pathext = ".JS;.VBS;.CMD;.EXE";
    assert_eq!(
        find_program_in("npx", &search, true, pathext, exists).unwrap(),
        bin.join("npx.cmd")
    );
    assert_eq!(
        find_program_in("npx.cmd", &search, true, pathext, exists).unwrap(),
        bin.join("npx.cmd")
    );
    assert_eq!(
        find_program_in("my.tool", &search, true, pathext, exists).unwrap(),
        bin.join("my.tool.cmd")
    );
    assert_eq!(
        find_program_in("npx", &search, true, ".JS;.VBS", exists).unwrap(),
        bin.join("npx.cmd")
    );
    assert!(find_program_in("npx", &[PathBuf::from(".")], true, pathext, exists).is_err());
    assert!(find_program_in("npx.js", &search, true, ".JS", exists).is_err());
}

#[test]
fn config_resolves_env_paths_and_rejects_bad_keys() {
    let dir = tempfile::tempdir().unwrap();
    let cfg_path = dir.path().join("config.toml");
    let good = r#"
schema_version = 1
[server]
bind = "127.0.0.1:47815"
origins = ["https://example.com"]
[[features.executables]]
id = "sandboxed"
kind = "stdio-lines"
command = "echo"
clean_env = true
env_paths = { REL = "iso/home", TILDE = "~/iso-home" }
"#;
    std::fs::write(&cfg_path, good).unwrap();
    let loaded = config::load(&cfg_path).unwrap();
    let exe = &loaded.features.executables[0];
    assert!(exe.clean_env);
    let rel = &exe.env_paths["REL"];
    assert_eq!(
        rel,
        &std::path::absolute(dir.path()).unwrap().join("iso/home")
    );
    assert!(!rel.to_string_lossy().starts_with(r"\\?\"));
    let tilde = &exe.env_paths["TILDE"];
    assert!(tilde.is_absolute());
    assert!(tilde.ends_with("iso-home"));

    for bad_key in [r#""""#, r#""A=B""#] {
        let bad = good.replace("REL", bad_key);
        std::fs::write(&cfg_path, bad).unwrap();
        assert!(config::load(&cfg_path).is_err(), "{bad_key}");
    }
}
