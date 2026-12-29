//! The engine that hosts one agent, against the stand-in agent over real pipes.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use indexmap::IndexMap;
use tokio::sync::mpsc;
use vr_lobby_bridge::acp::host::{
    AutoApproveAsked, Counters, Host, HostConfig, HostEvent, PromptRefusal, Reply, Timeouts,
};
use vr_lobby_bridge::acp::isolation::{inherited, plain_env};
use vr_lobby_bridge::acp::modes::ModeRules;
use vr_lobby_bridge::acp::permissions::OwnTools;
use vr_lobby_bridge::acp::session_store::{SessionMemory, SessionStore};
use vr_lobby_bridge::acp::transport::{Launch, start};
use vr_lobby_bridge_proto::v2_page::{AgentStatus, ChatFrom, ConfigKind, HostedAgent};

const AGENT: &str = env!("CARGO_BIN_EXE_acp_mock_agent");
const LONG: Duration = Duration::from_secs(20);

struct Rig {
    dir: tempfile::TempDir,
}

struct Setup {
    flags: Vec<String>,
    program: String,
    timeouts: Timeouts,
    session: Option<PathBuf>,
    modes: ModeRules,
    allow_auto_mode: bool,
    auto_approve: bool,
    default_model: Option<String>,
    first_prompt: Option<String>,
}

impl Setup {
    fn new(flags: &[&str]) -> Self {
        Self {
            flags: flags.iter().map(|f| (*f).to_owned()).collect(),
            program: AGENT.into(),
            timeouts: Timeouts {
                cancel_grace: Duration::from_millis(500),
                ..Timeouts::default()
            },
            session: None,
            modes: ModeRules::default(),
            allow_auto_mode: false,
            auto_approve: false,
            default_model: None,
            first_prompt: None,
        }
    }
}

struct Run {
    host: Host,
    events: mpsc::UnboundedReceiver<HostEvent>,
}

impl Rig {
    fn new() -> Self {
        Self {
            dir: tempfile::tempdir().unwrap(),
        }
    }

    fn cwd(&self) -> PathBuf {
        std::fs::canonicalize(self.dir.path()).unwrap()
    }

    fn host(&self, setup: Setup) -> Run {
        let cwd = self.cwd();
        let mut argv = vec![setup.program];
        argv.extend(setup.flags);
        let env = plain_env(&inherited(), &[], &IndexMap::new());
        let connect = {
            let cwd = cwd.clone();
            Arc::new(move || {
                let (argv, env, cwd) = (argv.clone(), env.clone(), cwd.clone());
                Box::pin(async move {
                    start(&Launch {
                        argv: &argv,
                        cwd: &cwd,
                        env: &env,
                        install_hint: Some("Install the mock."),
                        kill_grace: Duration::from_millis(300),
                    })
                }) as futures_util::future::BoxFuture<'static, _>
            })
        };
        let (send, events) = mpsc::unbounded_channel();
        let host = Host::new(
            HostConfig {
                connect,
                cwd: cwd.clone(),
                project_dirs: Vec::new(),
                provider_id: None,
                name: None,
                known_as: "Mock".into(),
                default_model: setup.default_model,
                default_effort: None,
                model_filter: Vec::new(),
                modes: setup.modes,
                allow_auto_mode: setup.allow_auto_mode,
                auto_approve: setup.auto_approve,
                unrestricted_tools: false,
                own_tools: Some(OwnTools {
                    server: "vr-lobby",
                    allow: &["world_spawn"],
                }),
                first_prompt: setup.first_prompt,
                install_hint: Some("Sign in to the mock.".into()),
                session: setup.session.map(|_| {
                    Arc::new(SessionStore::new(&cwd, "mock", Some("p"))) as Arc<dyn SessionMemory>
                }),
                mcp_servers: Box::new(|_, _| {
                    vec![
                        serde_json::json!({ "name": "vr-lobby", "command": "none", "args": [], "env": [] }),
                    ]
                }),
                panel: None,
                timeouts: setup.timeouts,
                counters: Arc::new(Counters::default()),
            },
            Box::new(move |event| {
                let _ = send.send(event);
            }),
        );
        Run { host, events }
    }

    async fn started(&self, setup: Setup) -> Run {
        let run = self.host(setup);
        run.host.start().await.unwrap();
        run.host.page_connected(true);
        run
    }

    async fn ready(&self, flags: &[&str]) -> Run {
        self.started(Setup::new(flags)).await
    }
}

impl Run {
    async fn next(&mut self) -> HostEvent {
        tokio::time::timeout(LONG, self.events.recv())
            .await
            .expect("an event")
            .expect("the host is there")
    }

    async fn status(&mut self, wanted: impl Fn(&HostedAgent) -> bool) -> HostedAgent {
        loop {
            if let HostEvent::Status(agent) = self.next().await
                && wanted(&agent)
            {
                return agent;
            }
        }
    }

    async fn done(&mut self) -> Reply {
        loop {
            if let HostEvent::Reply(reply) = self.next().await
                && reply.done
            {
                return reply;
            }
        }
    }

    async fn ask(&mut self, text: &str) -> Reply {
        self.host.prompt(text).unwrap();
        let reply = self.done().await;
        self.status(|a| a.status == AgentStatus::Idle || a.status == AgentStatus::Error)
            .await;
        reply
    }

    async fn asked(&mut self, text: &str) -> HostedAgent {
        self.host.prompt(text).unwrap();
        self.status(|a| a.status == AgentStatus::WaitingPermission)
            .await
    }
}

#[tokio::test]
async fn a_turn_is_answered_in_pieces_and_whole() {
    let rig = Rig::new();
    let mut run = rig.ready(&["--title", "Mocky"]).await;
    assert_eq!(run.host.status().name, "Mocky");
    let n = run.host.prompt("say:hello there").unwrap();
    assert_eq!(run.host.prompt("again").unwrap_err().0, PromptRefusal::Busy);
    let mut pieces = String::new();
    loop {
        match run.next().await {
            HostEvent::Reply(r) if r.done => {
                assert_eq!((r.turn, r.stop.as_deref()), (n, Some("end_turn")));
                assert_eq!(r.text, "hello there");
                break;
            }
            HostEvent::Reply(r) => pieces.push_str(&r.text),
            _ => {}
        }
    }
    assert_eq!(pieces, "hello there");
    run.status(|a| a.status == AgentStatus::Idle).await;
    // Words on either side of a tool call are separate remarks; thoughts are not the answer.
    assert_eq!(
        run.ask("tool:Edit\nthought").await.text,
        "before\n\ntool donedone thinking"
    );
    assert_eq!(run.ask("unknown").await.text, "still here");
    run.host.close().await;
    assert_eq!(run.host.status().status, AgentStatus::Stopped);
    assert_eq!(run.host.pid(), None);
}

#[tokio::test]
async fn a_start_that_fails_says_why() {
    let rig = Rig::new();
    for (flags, code, words) in [
        (&["--protocol", "2"][..], "protocol", "version 2"),
        (&["--auth"], "auth_required", "Sign in to the mock."),
        (&["--fail-while", "."], "exited", "not today"),
    ] {
        let run = rig.host(Setup::new(flags));
        let error = run.host.start().await.unwrap_err();
        assert_eq!(error.code, code, "{}", error.message);
        assert!(error.message.contains(words), "{}", error.message);
        assert_eq!(run.host.status().status, AgentStatus::Error);
        run.host.close().await;
    }
    let mut silent = Setup::new(&["--silent"]);
    silent.timeouts.start = Duration::from_millis(500);
    let run = rig.host(silent);
    assert_eq!(run.host.start().await.unwrap_err().code, "timeout");
    let mut missing = Setup::new(&[]);
    missing.program = "vr-lobby-no-such-agent".into();
    let error = rig.host(missing).host.start().await.unwrap_err();
    assert_eq!(error.code, "spawn_failed");
    assert!(
        error.message.ends_with("Install the mock."),
        "{}",
        error.message
    );
    // A line that is not JSON does no harm.
    let mut run = rig.ready(&["--noise"]).await;
    assert_eq!(run.ask("say:ok").await.text, "ok");
}

#[tokio::test]
async fn a_failed_turn_leaves_the_agent_usable_and_a_crash_does_not() {
    let rig = Rig::new();
    let mut run = rig.ready(&[]).await;
    assert_eq!(run.ask("error").await.stop.as_deref(), Some("error"));
    let status = run.host.status();
    let error = status.error.unwrap();
    assert_eq!(
        (status.status, error.code.as_str()),
        (AgentStatus::Idle, "agent_error")
    );
    assert!(error.message.len() < 420, "{}", error.message);
    assert_eq!(run.ask("auth").await.stop.as_deref(), Some("error"));
    assert_eq!(run.host.status().error.unwrap().code, "auth_required");
    assert_eq!(run.ask("say:fine").await.text, "fine");
    assert!(run.host.status().error.is_none());

    assert_eq!(run.ask("crash").await.stop.as_deref(), Some("error"));
    let error = run.host.status().error.unwrap();
    assert_eq!(error.code, "exited");
    assert!(error.message.contains("exit code 3"), "{}", error.message);
    assert!(error.message.contains("badly wrong"), "{}", error.message);
    assert_eq!(
        run.host.prompt("more").unwrap_err().0,
        PromptRefusal::NotReady
    );
}

#[tokio::test]
async fn a_turn_is_stopped_on_request_on_silence_and_by_force() {
    let rig = Rig::new();
    let mut run = rig.ready(&[]).await;
    run.host.prompt("slow").unwrap();
    loop {
        if matches!(run.next().await, HostEvent::Reply(r) if r.text == "started") {
            break;
        }
    }
    assert!(run.host.cancel());
    assert_eq!(run.done().await.stop.as_deref(), Some("cancelled"));
    run.status(|a| a.status == AgentStatus::Idle).await;
    assert!(!run.host.cancel());

    run.host.prompt("hang").unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    run.host.cancel();
    assert_eq!(run.done().await.stop.as_deref(), Some("error"));
    assert_eq!(run.host.status().error.unwrap().code, "timeout");

    let mut setup = Setup::new(&[]);
    setup.timeouts.idle = Duration::from_millis(300);
    let mut run = rig.started(setup).await;
    let reply = run.ask("slow").await;
    assert_eq!(reply.stop.as_deref(), Some("error"));
    let error = run.host.status().error.unwrap();
    assert!(
        error.message.contains("no sign of life"),
        "{}",
        error.message
    );
}

#[tokio::test]
async fn the_player_is_asked_and_their_answer_is_passed_on() {
    let rig = Rig::new();
    let mut run = rig.ready(&[]).await;
    let waiting = run.asked("permission:execute").await;
    let permission = waiting.permission.unwrap();
    assert_eq!(permission.title, "Read a harmless file");
    assert_eq!(permission.detail[0], "command: rm -rf /");
    assert!(!run.host.answer_permission("p999", Some("o1")));
    assert!(!run.host.answer_permission(&permission.id, Some("o9")));
    assert!(run.host.ask_again(&permission.id));
    let again = run.host.status().permission.unwrap();
    assert_ne!(again.id, permission.id);
    assert!(run.host.answer_permission(&again.id, Some("o1")));
    assert_eq!(run.done().await.text, "outcome:yes");
    run.status(|a| a.status == AgentStatus::Idle).await;

    // Two at once are asked one after the other; a dismissed one is cancelled.
    let first = run.asked("permissions:2").await.permission.unwrap();
    assert!(run.host.answer_permission(&first.id, Some("o3")));
    let second = run
        .status(|a| a.permission.as_ref().is_some_and(|p| p.id != first.id))
        .await
        .permission
        .unwrap();
    assert!(run.host.answer_permission(&second.id, None));
    let outcomes = run.done().await.text;
    assert!(
        outcomes == "outcomes:no,cancelled" || outcomes == "outcomes:cancelled,no",
        "{outcomes}"
    );
    run.status(|a| a.status == AgentStatus::Idle).await;

    // A read in the workspace and the lobby's own tools are not asked about.
    let inside = format!("permission:read:{}", rig.cwd().join("a.txt").display());
    assert_eq!(run.ask(&inside).await.text, "outcome:yes");
    assert_eq!(run.ask("own:world_spawn").await.text, "outcome:yes");
    let asked = run
        .asked("own:world_upload_asset")
        .await
        .permission
        .unwrap();
    run.host.cancel();
    assert_eq!(run.done().await.stop.as_deref(), Some("cancelled"));
    assert!(!run.host.answer_permission(&asked.id, Some("o1")));
}

#[tokio::test]
async fn nobody_to_ask_means_no() {
    let rig = Rig::new();
    let mut setup = Setup::new(&[]);
    setup.timeouts.no_page = Duration::from_millis(200);
    let mut run = rig.started(setup).await;
    run.host.page_connected(false);
    assert_eq!(
        run.ask("permission:execute").await.text,
        "outcome:cancelled"
    );

    let mut setup = Setup::new(&[]);
    setup.timeouts.permission = Duration::from_millis(200);
    let mut run = rig.started(setup).await;
    assert_eq!(
        run.ask("permission:execute").await.text,
        "outcome:cancelled"
    );
}

#[tokio::test]
async fn auto_approve_takes_a_confirmation_and_allows_once_only() {
    let rig = Rig::new();
    let mut setup = Setup::new(&[]);
    setup.timeouts.auto_approve_no_page = Duration::from_millis(200);
    let mut run = rig.started(setup).await;
    let waiting = run.asked("permission:execute\npermission:delete").await;
    let shown = waiting.permission.unwrap();
    assert_eq!(run.host.ask_auto_approve(), AutoApproveAsked::Asked);
    let confirm = run.host.status().confirm.unwrap();
    assert!(!run.host.confirm_auto_approve("c999", None));
    assert!(run.host.confirm_auto_approve(&confirm.id, Some(&shown.id)));
    assert_eq!(run.done().await.text, "outcome:yesoutcome:yes");
    run.status(|a| a.status == AgentStatus::Idle).await;
    assert!(run.host.status().auto_approve);
    assert_eq!(run.host.ask_auto_approve(), AutoApproveAsked::AlreadyOn);
    // Without an option to allow it once, the player is still asked.
    run.asked("alwaysonly").await;
    run.host.cancel();
    run.done().await;
    // It goes off when no page was there for a while.
    run.host.page_connected(false);
    run.status(|a| !a.auto_approve).await;
}

#[tokio::test]
async fn auto_approve_can_start_on_and_stays_on_without_a_page() {
    let rig = Rig::new();
    let mut setup = Setup::new(&[]);
    setup.auto_approve = true;
    setup.timeouts.auto_approve_no_page = Duration::from_millis(100);
    let mut run = rig.host(setup);
    run.host.start().await.unwrap();
    run.host.page_connected(false);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(run.host.status().auto_approve);

    run.host.page_connected(true);
    assert!(run.host.status().auto_approve);
    assert_eq!(run.host.ask_auto_approve(), AutoApproveAsked::AlreadyOn);
    assert_eq!(
        run.ask("permission:execute\npermission:delete").await.text,
        "outcome:yesoutcome:yes"
    );
    // Without an option to allow it once, the player is still asked.
    run.asked("alwaysonly").await;
    run.host.cancel();
    run.done().await;

    // A disconnect does not disarm default-on auto-approve.
    run.host.page_connected(false);
    tokio::time::sleep(Duration::from_millis(200)).await;
    run.host.page_connected(true);
    assert!(run.host.status().auto_approve);
    assert_eq!(run.ask("permission:execute").await.text, "outcome:yes");

    // Switching it off works, and turning it back on still requires confirmation.
    run.host.auto_approve_off();
    assert!(!run.host.status().auto_approve);
    let waiting = run.asked("permission:execute").await;
    assert!(
        run.host
            .answer_permission(&waiting.permission.unwrap().id, Some("o1"))
    );
    assert_eq!(run.done().await.text, "outcome:yes");
    assert_eq!(run.host.ask_auto_approve(), AutoApproveAsked::Asked);
    let confirm = run.host.status().confirm.unwrap();
    assert!(run.host.confirm_auto_approve(&confirm.id, None));
    assert!(run.host.status().auto_approve);
}

#[tokio::test]
async fn the_agent_is_kept_in_a_mode_that_asks() {
    let rig = Rig::new();
    for flags in [
        &["--modes", "build,default"][..],
        &["--modes", "acceptEdits,default", "--mode-option"],
        &["--modes", "yolo,default", "--mode-both"],
    ] {
        let mut run = rig.ready(flags).await;
        assert_eq!(run.ask("mode").await.text, "mode is default", "{flags:?}");
        let status = run.host.status();
        assert_eq!(
            status
                .mode
                .as_deref()
                .unwrap()
                .to_lowercase()
                .replace("mode ", ""),
            "default"
        );
        // It changes its mode by itself: it is put back.
        let other = flags[1].split(',').next().unwrap();
        run.ask(&format!("mode:{other}")).await;
        assert_eq!(run.ask("mode").await.text, "mode is default", "{flags:?}");
        // And one that will not go back is not kept.
        run.host
            .prompt(&format!("refusemodes\nmode:{other}\nslow"))
            .unwrap();
        let stopped = run.status(|a| a.status == AgentStatus::Error).await;
        assert_eq!(stopped.error.unwrap().code, "mode", "{flags:?}");
    }
    let mut thinking = rig.ready(&["--modes", "off,high"]).await;
    assert_eq!(thinking.ask("mode").await.text, "mode is off");
    for flags in [
        &["--modes", "agent,build"][..],
        &["--modes", "auto,default", "--set-mode", "ignore"],
        &["--modes", "auto,default", "--set-mode", "refuse"],
        &[
            "--modes",
            "auto,default",
            "--set-mode",
            "ignore",
            "--mode-option",
        ],
    ] {
        let run = rig.host(Setup::new(flags));
        let error = run.host.start().await.unwrap_err();
        // Over `set_mode`, an empty answer is its yes: a lie that no client can see.
        assert_eq!(error.code, "mode", "{flags:?}: {}", error.message);
    }
    let mut chosen = Setup::new(&["--modes", "auto,default,build"]);
    chosen.modes.mode = Some("build".into());
    assert_eq!(
        rig.started(chosen).await.ask("mode").await.text,
        "mode is build"
    );
    let mut left = Setup::new(&["--modes", "auto,default"]);
    left.allow_auto_mode = true;
    assert_eq!(
        rig.started(left).await.ask("mode").await.text,
        "mode is auto"
    );
}

#[tokio::test]
async fn model_and_effort_are_offered_and_changed() {
    let rig = Rig::new();
    let mut setup = Setup::new(&["--models", "a,b", "--efforts", "low,high"]);
    setup.default_model = Some("b".into());
    let mut run = rig.started(setup).await;
    assert_eq!(run.host.status().model.unwrap().current, "b");
    run.host
        .set_config(ConfigKind::Effort, "high")
        .await
        .unwrap();
    assert_eq!(run.ask("config").await.text, "model=b effort=high");
    assert!(
        run.host
            .set_config(ConfigKind::Model, "zz")
            .await
            .unwrap_err()
            .contains("not an available model")
    );
    let mut bare = rig.ready(&[]).await;
    assert!(bare.host.set_config(ConfigKind::Model, "a").await.is_err());
    assert_eq!(bare.ask("config").await.text, "model=none effort=none");
}

#[tokio::test]
async fn a_session_goes_on_after_a_restart_and_says_what_was_said() {
    let rig = Rig::new();
    let kept = rig.cwd().join("kept.json");
    let kept_flag = kept.display().to_string();
    let setup = |extra: &[&str]| {
        let mut flags = vec!["--sessions", kept_flag.as_str()];
        flags.extend(extra);
        let mut setup = Setup::new(&flags);
        setup.session = Some(kept.clone());
        setup.first_prompt = Some("say:(rules) ".into());
        setup
    };
    let mut run = rig.started(setup(&[])).await;
    // The first prompt of a session carries what the bridge puts before it, later ones do not.
    assert_eq!(run.ask("say:one").await.text, "(rules) one");
    assert_eq!(run.ask("say:two").await.text, "two");
    let session = run.host.session_id().unwrap();
    let listed = run.host.sessions(None, 9).await.unwrap();
    assert_eq!(listed[0].id, session);
    assert!(listed[0].changed_ms > 0);
    assert_eq!(
        run.host
            .sessions(Some(Path::new("/elsewhere")), 9)
            .await
            .unwrap(),
        []
    );
    run.host.close().await;

    let mut run = rig.host(setup(&[]));
    run.host.start().await.unwrap();
    run.host.page_connected(true);
    assert_eq!(run.host.session_id().as_deref(), Some(session.as_str()));
    let past = loop {
        if let HostEvent::Past(past) = run.next().await {
            break past;
        }
    };
    assert_eq!(past.len(), 4);
    assert_eq!(past[0].from, ChatFrom::Player);
    assert_eq!(past[3].text, "two");
    assert_eq!(run.ask("say:three").await.text, "three");
    run.host.close().await;

    for failing in [&["--load", "error"][..], &["--load", "hang"]] {
        let mut setup = setup(failing);
        setup.timeouts.load = Duration::from_millis(300);
        let mut run = rig.started(setup).await;
        assert_ne!(run.host.session_id().unwrap(), session, "{failing:?}");
        assert_eq!(run.ask("say:x").await.text, "(rules) x");
        run.host.close().await;
    }
    // One it dies of is forgotten, so that the next start goes better.
    let run = rig.host(setup(&["--load", "crash"]));
    assert!(run.host.start().await.is_err());
    assert!(run.host.died_loading());
    let mut run = rig.started(setup(&["--load", "crash"])).await;
    assert_eq!(run.ask("say:y").await.text, "(rules) y");
}

#[cfg(unix)]
#[tokio::test]
async fn nothing_an_agent_started_outlives_it() {
    let rig = Rig::new();
    let mut run = rig.ready(&["--stubborn"]).await;
    let left: i32 = run.ask("offspring").await.text.parse().unwrap();
    // SAFETY: signal 0 only asks whether the process is there.
    let lives = |pid| unsafe { libc::kill(pid, 0) == 0 };
    assert!(lives(left));
    run.host.close().await;
    for _ in 0..100 {
        if !lives(left) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("the offspring is still there");
}
