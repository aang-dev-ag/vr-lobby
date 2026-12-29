//! The question about a script in the lobby ([`crate::ext::ask`]), driven with the runtime
//! without a sandbox and the files from elsewhere of `trust.rs`. Neither exists outside the
//! tests.

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
use tokio::sync::mpsc;
use vr_lobby_bridge_proto::script_ask::{ScriptAnswer, ScriptPrompt};
use vr_lobby_bridge_proto::v2_page::{BridgeMessage, PageMessage};

use super::trust::{ACT, elsewhere, shared, with_plain};
use super::write;
use crate::ext::approve::revoke;
use crate::ext::ask::{self, Answered, MIN_WAIT, fingerprint};
use crate::ext::trust::{APPROVALS_FILE, Approvals, hash_of};
use crate::hub::Hub;
use crate::page_link::Outbound;
use crate::paths::Paths;

/// A page as the bridge sees it: a connection, and what was sent down it.
struct Page {
    serial: u64,
    frames: mpsc::Receiver<Outbound>,
}

impl Page {
    /// A page that knows the question, or one from before it.
    fn connect(hub: &Hub, knows: bool) -> Self {
        let (serial, frames) = hub.page.attach();
        if knows {
            hub.page.set_asks_scripts(serial);
        }
        hub.script_asks.page_came(hub);
        Self { serial, frames }
    }

    /// Every `script.prompt` sent since the last look, and nothing else of this feature.
    fn prompts(&mut self) -> Vec<Option<ScriptPrompt>> {
        let mut prompts = Vec::new();
        while let Ok(Outbound::Frame(text)) = self.frames.try_recv() {
            if let Ok(BridgeMessage::ScriptPrompt { prompt }) = serde_json::from_str(&text) {
                prompts.push(prompt);
            }
        }
        prompts
    }

    /// The one question that was just asked.
    fn asked(&mut self) -> ScriptPrompt {
        let mut prompts = self.prompts();
        assert_eq!(prompts.len(), 1, "{prompts:?}");
        prompts.remove(0).expect("a question")
    }
}

/// A bridge whose files came from elsewhere, with the runtime without a sandbox.
fn bridge(paths: &Paths) -> Arc<Hub> {
    let hub = Arc::new(Hub::default());
    hub.ext.read_as(elsewhere(), with_plain);
    hub.script_asks.set_min_wait(Duration::ZERO);
    ask::watch(&hub);
    hub.ext.keep_in(paths.clone());
    hub
}

fn answer_to(prompt: &ScriptPrompt, run: bool) -> ScriptAnswer {
    ScriptAnswer {
        id: prompt.id.clone(),
        hash: prompt.hash.clone(),
        runtime: prompt.runtime.clone(),
        run,
    }
}

fn runs(hub: &Hub) -> bool {
    hub.ext.current().scripts.takes("shared.act")
}

fn approvals(paths: &Paths) -> Approvals {
    std::fs::read_to_string(paths.approved_scripts())
        .map(|text| Approvals::parse(&text).unwrap())
        .unwrap_or_default()
}

#[test]
fn a_blocked_script_is_asked_about_once_and_in_the_bridges_words() {
    let (_dir, paths) = shared("first text");
    let hub = bridge(&paths);
    let mut page = Page::connect(&hub, true);
    let prompt = page.asked();
    assert_eq!(prompt.name, ACT);
    assert_eq!(prompt.extension, "shared");
    assert_eq!(prompt.origin, "elsewhere (a pack of the tests)");
    assert_eq!(prompt.runtime, "plain");
    assert_eq!(prompt.hash, hash_of("first text"));
    assert_eq!(prompt.waiting, 0);
    // 128 random bits, in hex.
    assert_eq!(prompt.id.len(), 32);
    assert!(prompt.id.chars().all(|c| c.is_ascii_hexdigit()));
    // Reading the files again, any number of times, asks nothing again.
    for _ in 0..3 {
        hub.ext.reload();
        hub.ext.fresh();
    }
    assert_eq!(page.prompts(), []);
    assert_eq!(hub.script_asks.pending(), 1);
    assert!(!runs(&hub));
}

#[tokio::test]
async fn a_yes_is_written_down_as_the_terminal_writes_it_and_runs_at_once() {
    let (_dir, paths) = shared("first text");
    let hub = bridge(&paths);
    let said = Arc::new(Mutex::new(Vec::new()));
    let heard = said.clone();
    hub.script_asks
        .set_notice(move |text| heard.lock().unwrap().push(text.to_owned()));
    let mut page = Page::connect(&hub, true);
    let prompt = page.asked();
    assert!(!runs(&hub));
    assert_eq!(
        hub.script_asks
            .answer(&hub, page.serial, &answer_to(&prompt, true)),
        Answered::Runs
    );
    // In use without a restart, and the question is gone.
    assert!(runs(&hub));
    assert_eq!(page.prompts(), [None]);
    assert_eq!(hub.script_asks.pending(), 0);
    // The same store, keyed the same way: this text, in this language.
    let written = approvals(&paths);
    assert!(written.has(&hash_of("first text"), "plain"));
    assert_eq!(written.approved.len(), 1);
    assert_eq!(written.approved[0].name, ACT);
    assert!(written.refused.is_empty());
    // Said on the desktop, with what it was.
    let said = said.lock().unwrap();
    assert_eq!(said.len(), 1);
    for part in [ACT, "NOT sandboxed", "shared", &fingerprint(&prompt.hash)] {
        assert!(said[0].contains(part), "{part}: {}", said[0]);
    }
}

#[test]
fn a_no_keeps_it_blocked_and_is_remembered_until_it_is_taken_back() {
    let (_dir, paths) = shared("first text");
    let hub = bridge(&paths);
    let mut page = Page::connect(&hub, true);
    let prompt = page.asked();
    assert_eq!(
        hub.script_asks
            .answer(&hub, page.serial, &answer_to(&prompt, false)),
        Answered::Refused
    );
    assert!(!runs(&hub));
    assert_eq!(page.prompts(), [None]);
    let written = approvals(&paths);
    assert!(written.approved.is_empty());
    assert!(written.is_refused(&hash_of("first text"), "plain"));
    // Not asked again: not at a reload, not by a page that connects later, not after a restart.
    hub.ext.reload();
    assert_eq!(page.prompts(), []);
    let mut later = Page::connect(&hub, true);
    assert_eq!(later.prompts(), []);
    let restarted = bridge(&paths);
    let mut page = Page::connect(&restarted, true);
    assert_eq!(page.prompts(), []);
    assert!(!runs(&restarted));
    assert!(restarted.ext.current().blocked[0].refused);
    // Taken back, it is asked about again.
    assert_eq!(revoke(&paths, &prompt.hash).unwrap(), 1);
    restarted.ext.reload();
    assert_eq!(page.asked().hash, prompt.hash);
    // And a changed script is another script: asked about, whatever was said of the old text.
    let hub = bridge(&paths);
    let mut page = Page::connect(&hub, true);
    let prompt = page.asked();
    hub.script_asks
        .answer(&hub, page.serial, &answer_to(&prompt, false));
    write(&paths.dir, ACT, "second text");
    hub.ext.reload();
    assert_eq!(
        page.prompts().last().unwrap().as_ref().unwrap().hash,
        hash_of("second text")
    );
}

#[test]
fn a_script_that_changed_ends_the_question_about_it() {
    let (_dir, paths) = shared("first text");
    let hub = bridge(&paths);
    let mut page = Page::connect(&hub, true);
    let first = page.asked();

    // Changed and read again: the old question is over, and a new one is asked.
    write(&paths.dir, ACT, "second text");
    hub.ext.reload();
    let second = page.asked();
    assert_ne!(second.id, first.id);
    assert_eq!(second.hash, hash_of("second text"));
    assert_eq!(
        hub.script_asks
            .answer(&hub, page.serial, &answer_to(&first, true)),
        Answered::Void("it fits no question that is up")
    );
    assert!(!runs(&hub) && !paths.approved_scripts().exists());

    // Changed while the question is up, before the bridge has read it again: the yes is for a
    // text that is no longer there, and counts for nothing.
    let second = page.asked();
    write(&paths.dir, ACT, "third text");
    let answered = hub
        .script_asks
        .answer(&hub, page.serial, &answer_to(&second, true));
    assert!(matches!(answered, Answered::Void(_)), "{answered:?}");
    assert!(!runs(&hub) && !paths.approved_scripts().exists());
    // The new text is what is asked about now.
    assert_eq!(page.asked().hash, hash_of("third text"));
}

#[test]
fn only_the_answer_to_the_question_that_is_up_counts_and_only_once() {
    let (_dir, paths) = shared("first text");
    let hub = bridge(&paths);
    let mut page = Page::connect(&hub, true);
    let prompt = page.asked();
    let wrong = |change: &dyn Fn(&mut ScriptAnswer)| {
        let mut answer = answer_to(&prompt, true);
        change(&mut answer);
        answer
    };
    let void = Answered::Void("it fits no question that is up");

    // A guessed id, another text, another language.
    let mut up = prompt.clone();
    for answer in [
        wrong(&|a| a.id = "0".repeat(32)),
        wrong(&|a| a.id.clear()),
        wrong(&|a| a.hash = hash_of("other")),
        wrong(&|a| a.runtime = "rhai".into()),
    ] {
        assert_eq!(hub.script_asks.answer(&hub, page.serial, &answer), void);
        assert!(!runs(&hub) && !paths.approved_scripts().exists());
        // An answer that does not fit ends the question: it is asked again under a new id.
        let again = page.asked();
        assert_ne!(again.id, up.id);
        up = again;
    }
    // The id that was first shown is dead by now.
    assert_eq!(
        hub.script_asks
            .answer(&hub, page.serial, &answer_to(&prompt, true)),
        void
    );
    let up = page.asked();

    // From a connection that is not the page: one that was never it, and one that was replaced.
    assert_eq!(
        hub.script_asks
            .answer(&hub, page.serial + 7, &answer_to(&up, true)),
        void
    );
    let up = page.asked();
    let mut next = Page::connect(&hub, true);
    let theirs = next.asked();
    assert_ne!(theirs.id, up.id);
    assert_eq!(
        hub.script_asks
            .answer(&hub, page.serial, &answer_to(&up, true)),
        void
    );
    assert_eq!(
        hub.script_asks
            .answer(&hub, page.serial, &answer_to(&theirs, true)),
        void
    );
    assert!(!runs(&hub) && !paths.approved_scripts().exists());
    // The replaced page ending does not take the new page's question away.
    hub.script_asks.page_gone(page.serial);
    assert_eq!(hub.script_asks.pending(), 1);

    // The right answer, once. The same answer again is an answer to nothing.
    let theirs = next.prompts().pop().flatten().unwrap_or(theirs);
    let yes = answer_to(&theirs, true);
    assert_eq!(
        hub.script_asks.answer(&hub, next.serial, &yes),
        Answered::Runs
    );
    assert_eq!(hub.script_asks.answer(&hub, next.serial, &yes), void);
    assert_eq!(approvals(&paths).approved.len(), 1);
    // Used: a no under the id that approved it takes nothing back.
    assert_eq!(
        hub.script_asks
            .answer(&hub, next.serial, &answer_to(&theirs, false)),
        void
    );
    assert!(runs(&hub));
}

#[test]
fn a_yes_faster_than_a_person_reads_is_not_taken() {
    let (_dir, paths) = shared("first text");
    let hub = bridge(&paths);
    hub.script_asks.set_min_wait(Duration::from_secs(3600));
    let mut page = Page::connect(&hub, true);
    let prompt = page.asked();
    let answered = hub
        .script_asks
        .answer(&hub, page.serial, &answer_to(&prompt, true));
    assert_eq!(
        answered,
        Answered::Void("it came sooner than a person reads the question")
    );
    assert!(!runs(&hub) && !paths.approved_scripts().exists());
    // Asked again under a new id; a no is safe, and is taken at once.
    let again = page.asked();
    assert_ne!(again.id, prompt.id);
    assert_eq!(
        hub.script_asks
            .answer(&hub, page.serial, &answer_to(&again, false)),
        Answered::Refused
    );
    // The bridge as it is built waits a second, less than the page takes to arm its buttons.
    assert_eq!(MIN_WAIT, Duration::from_millis(1000));
}

#[test]
fn without_a_page_that_knows_the_question_it_waits_blocked() {
    let (_dir, paths) = shared("first text");
    let hub = bridge(&paths);
    // No page at all.
    assert_eq!(hub.script_asks.pending(), 1);
    assert!(!runs(&hub));
    // A page from before this question: it is sent nothing, and its answer is not one.
    let mut old = Page::connect(&hub, false);
    hub.ext.reload();
    assert_eq!(old.prompts(), []);
    let guess = ScriptAnswer {
        id: String::new(),
        hash: hash_of("first text"),
        runtime: "plain".into(),
        run: true,
    };
    assert!(matches!(
        hub.script_asks.answer(&hub, old.serial, &guess),
        Answered::Void(_)
    ));
    assert_eq!(old.prompts(), []);
    assert!(!runs(&hub) && !paths.approved_scripts().exists());
    assert_eq!(hub.script_asks.pending(), 1);
    // A page that knows it connects: now it is asked.
    let mut page = Page::connect(&hub, true);
    let prompt = page.asked();
    // It goes away and comes back: asked again, under another id, and the old one is dead.
    hub.script_asks.page_gone(page.serial);
    let mut back = Page::connect(&hub, true);
    let again = back.asked();
    assert_ne!(again.id, prompt.id);
    assert!(matches!(
        hub.script_asks
            .answer(&hub, back.serial, &answer_to(&prompt, true)),
        Answered::Void(_)
    ));
    assert!(!runs(&hub));
}

#[test]
fn several_blocked_scripts_are_asked_about_one_after_the_other() {
    let (_dir, paths) = shared("first text");
    write(
        &paths.dir,
        "extensions/shared/extension.toml",
        "api = 2\nprovides = [\"scripts\"]\n\
         [[script]]\nfile = \"act.plain\"\nlanguage = \"plain\"\nactions = [\"shared.act\"]\n\
         [[script]]\nfile = \"more.plain\"\nlanguage = \"plain\"\nactions = [\"shared.more\"]\n\
         [[script]]\nfile = \"copy.plain\"\nlanguage = \"plain\"\nactions = [\"shared.copy\"]\n",
    );
    write(&paths.dir, "extensions/shared/more.plain", "more text");
    // The same text in a second place: one question, as it is one approval.
    write(&paths.dir, "extensions/shared/copy.plain", "first text");
    let hub = bridge(&paths);
    let mut page = Page::connect(&hub, true);
    let first = page.asked();
    assert_eq!((first.name.as_str(), first.waiting), (ACT, 1));
    assert_eq!(hub.script_asks.pending(), 2);
    hub.script_asks
        .answer(&hub, page.serial, &answer_to(&first, true));
    let second = page.asked();
    assert_eq!(second.name, "extensions/shared/more.plain");
    assert_eq!(second.waiting, 0);
    let scripts = &hub.ext.current().scripts;
    assert!(scripts.takes("shared.act") && scripts.takes("shared.copy"));
    assert!(!scripts.takes("shared.more"));
    hub.script_asks
        .answer(&hub, page.serial, &answer_to(&second, false));
    assert_eq!(page.prompts(), [None]);
}

#[test]
fn an_old_approvals_file_still_reads_and_what_comes_with_a_pack_decides_nothing() {
    let (_dir, paths) = shared("first text");
    let hash = hash_of("first text");
    // As a bridge from before the question wrote it: approvals only.
    write(
        &paths.dir,
        APPROVALS_FILE,
        &format!("[[approved]]\nhash = \"{hash}\"\nruntime = \"plain\"\nname = \"{ACT}\"\n"),
    );
    let hub = bridge(&paths);
    assert!(runs(&hub));
    assert_eq!(hub.script_asks.pending(), 0);
}

/// Every source file of the bridge that is not a test.
fn sources(dir: &Path, into: &mut Vec<(String, String)>) {
    for entry in std::fs::read_dir(dir).unwrap().flatten() {
        let path = entry.path();
        let name = path.to_string_lossy().replace('\\', "/");
        if path.is_dir() {
            if !name.ends_with("/tests") {
                sources(&path, into);
            }
        } else if name.ends_with(".rs") && !name.ends_with("_test.rs") {
            into.push((name, std::fs::read_to_string(&path).unwrap()));
        }
    }
}

#[test]
fn nothing_but_the_pages_socket_leads_to_an_answer() {
    let mut all = Vec::new();
    sources(&Path::new(env!("CARGO_MANIFEST_DIR")).join("src"), &mut all);
    let users = |needle: &str| -> Vec<&str> {
        let found = all.iter().filter(|(_, text)| text.contains(needle));
        found
            .map(|(name, _)| name.rsplit("/src/").next().unwrap())
            .collect()
    };
    // The answer is taken in one place: the reader of the page's socket, which hands it the
    // serial of the connection the frame came on. No tool of an agent (`mcp/`), no hosted agent
    // or its auto-approve (`acp/`, `hosted/`), no persona, no script host function calls it.
    assert_eq!(users("script_asks.answer("), ["http.rs"]);
    assert_eq!(users("PageMessage::ScriptAnswer"), ["http.rs"]);
    // The answer is written down by one function, which only the question calls; the terminal
    // is the other way to the same store, and asks for a typed word.
    assert_eq!(users("approve::write_answer("), ["ext/ask.rs"]);
    assert_eq!(users("fn write_answer("), ["ext/approve.rs"]);
    // Who opens the file: the writer, and the reader of the files (which only reads it).
    let mut writers = users("approved_scripts()");
    writers.sort_unstable();
    assert_eq!(writers, ["ext/approve.rs", "ext/mod.rs"]);
    // The question is made in one place, from what the gate found out.
    assert_eq!(users("BridgeMessage::ScriptPrompt"), ["ext/ask.rs"]);
    // No tool, as built, is about approving a script, and no op of the page is.
    let tools = include_str!("../../../assets/tools.json");
    let tools: Value = serde_json::from_str(tools).unwrap();
    let text = tools.to_string();
    for word in [
        "script.answer",
        "script_answer",
        "script_approv",
        "scripts approve",
    ] {
        assert!(!text.contains(word), "{word}");
    }
    // A frame the page sends is an answer only in the one shape, which no other frame has.
    let frame =
        r#"{"type":"script.answer","answer":{"id":"x","hash":"y","runtime":"z","run":true}}"#;
    assert!(matches!(
        serde_json::from_str::<PageMessage>(frame),
        Ok(PageMessage::ScriptAnswer { .. })
    ));
}
