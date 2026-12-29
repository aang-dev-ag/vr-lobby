use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::*;

/// The gate's word for a script of a sandboxed runtime.
fn sandboxed() -> crate::ext::trust::Cleared {
    use crate::ext::trust::{Origin, clear};
    clear(Confinement::Sandboxed, &Origin::ThisPc, false).unwrap()
}

fn rhai(source: &str) -> Box<dyn Program> {
    runtime("rhai").unwrap().load(source).unwrap()
}

/// Scripts in which each function `a_b` takes the action `a.b`.
fn scripts(source: &str, actions: &[&str]) -> Scripts {
    let script = Script::new(
        "extensions/test/test.rhai".into(),
        rhai(source),
        false,
        sandboxed(),
    );
    Scripts::of(vec![(
        script,
        actions.iter().map(|a| (*a).to_owned()).collect(),
    )])
}

async fn call(scripts: &Scripts, action: &str, input: Value) -> Result<Returned, Failure> {
    scripts.call(action, input, None, Arc::default()).await
}

#[tokio::test]
async fn a_handler_gets_its_data_and_asks_for_things() {
    let scripts = scripts(
        r#"
        fn test_archive(ctx) {
            if ctx.front == () { return "nothing is open"; }
            archive(ctx.front.id);
            note(text("note.now_in", #{ title: ctx.front.title }));
            `put away ${ctx.front.title}`
        }
        "#,
        &["test.archive"],
    );
    let input = json!({ "front": { "id": "s1", "title": "Boats" } });
    let got = call(&scripts, "test.archive", input).await.unwrap();
    assert_eq!(got.said.as_deref(), Some("put away Boats"));
    let strings = crate::ext::strings::Strings::default();
    assert_eq!(
        got.asked,
        [
            Asked::Archive("s1".into()),
            Asked::Note {
                text: strings.get("note.now_in", &[("title", "Boats")]),
                convo: None
            }
        ]
    );
    let none = call(&scripts, "test.archive", json!({ "front": null })).await;
    assert_eq!(none.unwrap().said.as_deref(), Some("nothing is open"));
    assert_eq!(
        call(&scripts, "test.other", json!({})).await,
        Err(Failure::Missing)
    );
}

#[test]
fn what_reaches_outside_is_not_in_the_language() {
    let runtime = runtime("rhai").unwrap();
    for source in [
        "import \"other\" as o;",
        "fn a(ctx) { eval(\"1 + 1\") }",
        "fn a(ctx) { undefined_name }",
        "fn a(ctx) { let n = 1; [1, 2].map(|x| x + n) }",
    ] {
        assert!(runtime.load(source).is_err(), "{source}");
    }
    let big = format!("fn a(ctx) {{ \"{}\" }}", "x".repeat(MAX_SOURCE_BYTES));
    assert!(runtime.load(&big).is_err());
    let deep = format!("fn a(ctx) {{ {}1{} }}", "(".repeat(200), ")".repeat(200));
    assert!(runtime.load(&deep).is_err());
}

#[tokio::test]
async fn files_processes_the_clock_and_the_environment_are_not_there() {
    for body in [
        "open_file(\"C:/secret.txt\")",
        "timestamp()",
        "sleep(1)",
        "sleep(1.5)",
        "exit()",
        "env(\"PATH\")",
        "exec(\"cmd\")",
        "http_get(\"http://example.org\")",
        "new_conversation(ctx)",
        "text(\"no.such.text\")",
    ] {
        let scripts = scripts(&format!("fn t_x(ctx) {{ {body} }}"), &["t.x"]);
        let failed = call(&scripts, "t.x", json!({})).await;
        assert!(
            matches!(failed, Err(Failure::Error(_))),
            "{body}: {failed:?}"
        );
    }
}

#[tokio::test]
async fn a_script_that_never_ends_is_stopped_and_the_next_call_works() {
    let scripts = scripts(
        "fn t_spin(ctx) { loop { } }\nfn t_fine(ctx) { \"fine\" }",
        &["t.spin", "t.fine"],
    );
    let began = Instant::now();
    let stopped = call(&scripts, "t.spin", json!({})).await;
    let took = began.elapsed();
    assert_eq!(stopped, Err(Failure::Stopped(Why::Timeout)));
    eprintln!(
        "time to kill a script that never ends: {} ms (its time is {} ms)",
        took.as_millis(),
        CALL_LIMIT.as_millis()
    );
    assert!(took >= CALL_LIMIT);
    // Whoever called would have given up at this point at the latest.
    assert!(took < WAIT_LIMIT, "{took:?}");
    let fine = call(&scripts, "t.fine", json!({})).await.unwrap();
    assert_eq!(fine.said.as_deref(), Some("fine"));
}

#[tokio::test]
async fn deep_calls_and_huge_values_are_refused_by_the_limits() {
    let source = r#"
        fn down(n) { down(n + 1) }
        fn t_deep(ctx) { down(0) }
        fn t_text(ctx) { let s = "xxxxxxxx"; loop { s += s; } }
        fn t_list(ctx) { let a = [1]; loop { a += a; } }
        fn t_map(ctx) { let m = #{}; let i = 0; loop { m[`k${i}`] = i; i += 1; } }
        fn t_asks(ctx) { loop { note("again"); } }
        "#;
    for action in ["t.deep", "t.text", "t.list", "t.map"] {
        let scripts = scripts(source, &[action]);
        let refused = call(&scripts, action, json!({})).await;
        assert!(
            matches!(refused, Err(Failure::Limit(_))),
            "{action}: {refused:?}"
        );
    }
    let scripts = scripts(source, &["t.asks"]);
    let asks = call(&scripts, "t.asks", json!({})).await;
    assert!(matches!(asks, Err(Failure::Error(_))), "{asks:?}");
}

#[tokio::test]
async fn a_script_stopped_three_times_in_a_row_is_off() {
    let scripts = scripts("fn t_deep(ctx) { t_deep(ctx) }", &["t.deep"]);
    for _ in 0..STRIKES {
        let refused = call(&scripts, "t.deep", json!({})).await;
        assert!(matches!(refused, Err(Failure::Limit(_))), "{refused:?}");
    }
    assert_eq!(
        call(&scripts, "t.deep", json!({})).await,
        Err(Failure::Disabled)
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reload_a_closed_conversation_and_a_shutdown_stop_a_running_script() {
    for why in [Why::Reload, Why::ConversationEnded, Why::Shutdown] {
        let scripts = Arc::new(scripts("fn t_spin(ctx) { loop { } }", &["t.spin"]));
        let running = {
            let scripts = scripts.clone();
            tokio::spawn(async move {
                let convo = Some("c2".to_owned());
                scripts
                    .call("t.spin", json!({}), convo, Arc::default())
                    .await
            })
        };
        tokio::time::sleep(Duration::from_millis(20)).await;
        let began = Instant::now();
        match why {
            Why::ConversationEnded => {
                // Another conversation's end is nothing to it.
                scripts.conversation_ended("c1");
                scripts.conversation_ended("c2");
            }
            why => scripts.stop(why),
        }
        assert_eq!(running.await.unwrap(), Err(Failure::Stopped(why)));
        let took = began.elapsed();
        eprintln!("stopped for \"{why}\" after {} µs", took.as_micros());
        // The reason says that it was not its time that ended it.
        assert!(took < Duration::from_secs(2), "{why}: {took:?}");
        if why != Why::ConversationEnded {
            assert_eq!(
                call(&scripts, "t.spin", json!({})).await,
                Err(Failure::Stopped(why))
            );
        }
    }
}

/// A program that does not look at its switch until it is let go.
struct Deaf(Arc<AtomicBool>);

impl Program for Deaf {
    fn has(&self, _: &str) -> bool {
        true
    }

    fn call(&self, _: &str, _: &Value, _: Within) -> Result<Returned, Failure> {
        while !self.0.load(Ordering::Relaxed) {
            std::thread::sleep(Duration::from_millis(5));
        }
        Ok(Returned::default())
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_full_queue_refuses_at_once_and_a_thread_that_is_lost_is_replaced() {
    let let_go = Arc::new(AtomicBool::new(false));
    let deaf = Script::new(
        "deaf".into(),
        Box::new(Deaf(let_go.clone())),
        false,
        sandboxed(),
    );
    let fine = Script::new(
        "fine".into(),
        rhai("fn t_fine(ctx) { \"fine\" }"),
        false,
        sandboxed(),
    );
    let scripts = Arc::new(Scripts::of(vec![
        (deaf, vec!["t.deaf".into()]),
        (fine, vec!["t.fine".into()]),
    ]));
    // One runs and does not come back; the queue fills behind it.
    let deaf = || {
        let scripts = scripts.clone();
        tokio::spawn(async move { call(&scripts, "t.deaf", json!({})).await })
    };
    let mut waiting = vec![deaf()];
    tokio::time::sleep(Duration::from_millis(30)).await;
    waiting.extend((0..QUEUE).map(|_| deaf()));
    tokio::time::sleep(Duration::from_millis(30)).await;
    let began = Instant::now();
    assert_eq!(
        call(&scripts, "t.fine", json!({})).await,
        Err(Failure::Busy)
    );
    // Refused, not waited for: far less than the time a call is waited for.
    assert!(began.elapsed() < WAIT_LIMIT / 2);
    // Whoever waited gives up in time, though the thread is still in its call.
    for waited in waiting {
        assert_eq!(waited.await.unwrap(), Err(Failure::Stopped(Why::Timeout)));
    }
    assert!(began.elapsed() < WAIT_LIMIT + Duration::from_secs(2));
    // The thread is long past its time: the next call gets a new one.
    let fine = call(&scripts, "t.fine", json!({})).await.unwrap();
    assert_eq!(fine.said.as_deref(), Some("fine"));
    let_go.store(true, Ordering::Relaxed);
}

#[tokio::test]
async fn a_call_is_there_and_back_in_a_few_milliseconds() {
    let scripts = scripts(
        r#"
        fn t_list(ctx) {
            let lines = [];
            for (c, i) in ctx.conversations {
                lines.push(`${i + 1}. ${c.title}`);
            }
            let list = "";
            for line in lines { list += (if list == "" { "" } else { " · " }) + line; }
            note(text("note.list", #{ list: list }));
            text("ack.list")
        }
        "#,
        &["t.list"],
    );
    let conversations: Vec<Value> = (0..20)
        .map(|i| json!({ "id": format!("s{i}"), "title": format!("Conversation {i}") }))
        .collect();
    let input = json!({ "conversations": conversations });
    // The first starts the thread.
    call(&scripts, "t.list", input.clone()).await.unwrap();
    let began = Instant::now();
    const CALLS: u32 = 200;
    for _ in 0..CALLS {
        call(&scripts, "t.list", input.clone()).await.unwrap();
    }
    let each = began.elapsed() / CALLS;
    eprintln!("a script call, there and back: {} µs", each.as_micros());
    assert!(each < Duration::from_millis(20), "{each:?}");
}

mod sandbox;

#[test]
fn names_of_actions_and_handlers() {
    for name in ["conversation.archive_this", "a.b.c2"] {
        assert!(is_action(name), "{name}");
    }
    for name in ["archive", "Conversation.x", "a..b", "a.2b", "a.b-c", ""] {
        assert!(!is_action(name), "{name}");
    }
    assert_eq!(
        handler_of("conversation.archive_this"),
        "conversation_archive_this"
    );
    assert_eq!(language_of("x.rhai"), Some("rhai"));
    assert_eq!(language_of("x.lua"), None);
    assert!(runtime("lua").is_none());
}
