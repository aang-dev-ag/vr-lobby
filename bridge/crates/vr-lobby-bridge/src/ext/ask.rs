//! Asks the owner, in the lobby, whether a script the gate holds back may run ([`super::trust`]).
//!
//! The question is the bridge's own. What it says is made here, from what the bridge found out
//! itself about the script; no extension, pack, override, script or agent has a file, a tool or a
//! call that words it, shows it, hides it or answers it. It goes to one place, the lobby page
//! that is connected with this bridge's pairing token, and only if that page said it knows the
//! question (`script_approval`); the page draws it with its own code.
//!
//! One answer is taken, and only when all of this holds:
//!
//! - it came as `script.answer` over the connection the question was sent on, which is still
//!   the page;
//! - it names the id made for that question on that connection (128 random bits, never shown
//!   to anyone but that page), and the hash and language that were asked about;
//! - the question was not answered before: the id is used once, and any answer that does not
//!   fit ends the question, which is then asked again under a new id;
//! - for a yes, the question had been up for [`MIN_WAIT`]: an answer faster than a person reads
//!   is not the owner's;
//! - the script is still there, word for word, when the answer arrives.
//!
//! Nothing else leads to [`Asks::answer`]: it is called from the reader of the page's socket
//! and from nowhere else. A script that waits while no such page is connected goes on waiting,
//! blocked.
//!
//! What this does not hold back: the page itself. It is code published from the repository's
//! `main`, and a page that was changed there could send the answer without the owner. Every
//! approval is therefore said out loud where the page has no hand: a line in the log, and a
//! notice on the desktop from the tray.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};

use subtle::ConstantTimeEq;
use vr_lobby_bridge_proto::script_ask::{ScriptAnswer, ScriptPrompt};
use vr_lobby_bridge_proto::v2_page::BridgeMessage;

use super::trust::Blocked;
use super::{Loaded, approve};
use crate::hub::Hub;

/// How long a question has to have been up before a yes to it counts. The page arms its buttons
/// a little later than this, so a person's press is never too early.
pub const MIN_WAIT: Duration = Duration::from_millis(1000);

/// The question that is up.
struct Shown {
    id: String,
    script: Blocked,
    /// The connection it was sent on.
    page: u64,
    since: Instant,
}

struct State {
    /// Held back and not refused, the one that is up left out: asked one after the other.
    waiting: VecDeque<Blocked>,
    shown: Option<Shown>,
    /// Answered, and being written down: not to be asked about again in between.
    deciding: Option<Blocked>,
    /// What the page was last told: the id of the question that is up and how many wait behind
    /// it. `None`: that nothing is asked, which a page that just connected knows by itself.
    told: Option<(String, usize)>,
    min_wait: Duration,
}

/// What became of an answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Answered {
    /// The script is approved and in use.
    Runs,
    /// The script stays blocked, and the owner is not asked about it again.
    Refused,
    /// The answer counted for nothing; the script stays blocked and the owner is asked again.
    Void(&'static str),
}

type Notice = Arc<dyn Fn(&str) + Send + Sync>;

/// The questions about scripts, of one bridge.
pub struct Asks {
    state: Mutex<State>,
    /// Tells the owner on the desktop, where there is a tray.
    notice: Mutex<Option<Notice>>,
}

impl Default for Asks {
    fn default() -> Self {
        Self {
            state: Mutex::new(State {
                waiting: VecDeque::new(),
                shown: None,
                deciding: None,
                told: None,
                min_wait: MIN_WAIT,
            }),
            notice: Mutex::new(None),
        }
    }
}

/// An id nobody can guess, or none when the system gives no randomness: then nothing is asked.
fn new_id() -> Option<String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).ok()?;
    Some(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// The first eight characters of a hash, as the owner compares them.
pub fn fingerprint(hash: &str) -> String {
    let short: String = hash.chars().take(8).collect();
    match short.char_indices().nth(4) {
        Some((at, _)) => format!("{} {}", &short[..at], &short[at..]),
        None => short,
    }
}

fn same_text(a: &Blocked, b: &Blocked) -> bool {
    a.hash == b.hash && a.language == b.language
}

/// Has the questions follow the files: call once, before the files are first read.
pub fn watch(hub: &Arc<Hub>) {
    let weak: Weak<Hub> = Arc::downgrade(hub);
    hub.ext.watch(move |loaded| {
        if let Some(hub) = weak.upgrade() {
            hub.script_asks.follow(&hub, loaded);
        }
    });
}

impl Asks {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Where an approval is also said on the desktop.
    pub fn set_notice(&self, notice: impl Fn(&str) + Send + Sync + 'static) {
        *self.notice.lock().unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(notice));
    }

    #[cfg(test)]
    pub(crate) fn set_min_wait(&self, wait: Duration) {
        self.lock().min_wait = wait;
    }

    /// How many scripts wait for an answer, the one that is up among them.
    pub fn pending(&self) -> usize {
        let state = self.lock();
        state.waiting.len() + usize::from(state.shown.is_some())
    }

    /// The files were read: what they hold back is what is asked about. A question about a
    /// script that is no longer held back as it was (changed, gone, approved or refused at a
    /// terminal) is over, and its id with it.
    fn follow(&self, hub: &Hub, loaded: &Loaded) {
        let mut state = self.lock();
        let mut wanted: Vec<&Blocked> = Vec::new();
        for script in loaded.blocked.iter().filter(|b| !b.refused) {
            // The same text in two places is one question, as it is one approval.
            if !wanted.iter().any(|w| same_text(w, script)) {
                wanted.push(script);
            }
        }
        let still = |script: &Blocked| wanted.iter().any(|w| w.same_as(script));
        if state.shown.as_ref().is_some_and(|s| !still(&s.script)) {
            state.shown = None;
        }
        let up = state.shown.as_ref().map(|s| s.script.clone());
        let deciding = state.deciding.clone();
        let taken = |script: &Blocked| {
            up.as_ref().is_some_and(|s| same_text(s, script))
                || deciding.as_ref().is_some_and(|s| same_text(s, script))
        };
        state.waiting = wanted
            .into_iter()
            .filter(|script| !taken(script))
            .cloned()
            .collect();
        Self::tell(hub, &mut state);
    }

    /// Puts the question that is up back among those that wait: its id is dead.
    fn back(state: &mut State) {
        if let Some(shown) = state.shown.take() {
            state.waiting.push_front(shown.script);
        }
    }

    /// Shows the page what is to be asked now, if it does not show that already.
    fn tell(hub: &Hub, state: &mut State) {
        let Some(page) = hub.page.asks_scripts() else {
            // No page that knows the question: nothing is up, and everything waits.
            Self::back(state);
            state.told = None;
            return;
        };
        if state.shown.as_ref().is_some_and(|s| s.page != page) {
            Self::back(state);
            state.told = None;
        }
        if state.shown.is_none()
            && !state.waiting.is_empty()
            && let Some(id) = new_id()
            && let Some(script) = state.waiting.pop_front()
        {
            state.shown = Some(Shown {
                id,
                script,
                page,
                since: Instant::now(),
            });
        }
        let waiting = state.waiting.len();
        let now = state.shown.as_ref().map(|s| (s.id.clone(), waiting));
        if now == state.told {
            return;
        }
        state.told = now;
        let prompt = state.shown.as_ref().map(|shown| ScriptPrompt {
            id: shown.id.clone(),
            name: shown.script.name.clone(),
            extension: shown.script.extension.clone(),
            origin: shown.script.origin.to_string(),
            runtime: shown.script.language.clone(),
            hash: shown.script.hash.clone(),
            waiting: u32::try_from(waiting).unwrap_or(u32::MAX),
        });
        hub.page.notify(&BridgeMessage::ScriptPrompt { prompt });
    }

    /// A page connected: it is asked what waits, under ids of its own.
    pub fn page_came(&self, hub: &Hub) {
        Self::tell(hub, &mut self.lock());
    }

    /// The connection `page` is gone, and with it the question that was up on it.
    pub fn page_gone(&self, page: u64) {
        let mut state = self.lock();
        // A page that was replaced ends after its successor was asked: that question stays.
        if state.shown.as_ref().is_some_and(|s| s.page == page) {
            Self::back(&mut state);
            state.told = None;
        }
    }

    /// The answer in a `script.answer` frame that the connection `page` sent. This is the one
    /// way a question is answered; see the top of this file for what an answer has to be.
    pub fn answer(&self, hub: &Hub, page: u64, answer: &ScriptAnswer) -> Answered {
        let script = {
            let mut state = self.lock();
            let fits = hub.page.asks_scripts() == Some(page)
                && state.shown.as_ref().is_some_and(|shown| {
                    let id: bool = shown.id.as_bytes().ct_eq(answer.id.as_bytes()).into();
                    id && shown.page == page
                        && shown.script.hash == answer.hash
                        && shown.script.language == answer.runtime
                });
            if !fits {
                // Whatever sent it knows something of the question or guesses at it: the
                // question that is up ends here and is asked again under a new id.
                tracing::warn!("an answer about a script fits no question that is up; ignored");
                Self::back(&mut state);
                Self::tell(hub, &mut state);
                return Answered::Void("it fits no question that is up");
            }
            let Some(shown) = state.shown.take() else {
                return Answered::Void("it fits no question that is up");
            };
            if answer.run && shown.since.elapsed() < state.min_wait {
                tracing::warn!(
                    "{}: approved sooner than a person reads the question; not taken",
                    shown.script.name
                );
                state.waiting.push_front(shown.script);
                Self::tell(hub, &mut state);
                return Answered::Void("it came sooner than a person reads the question");
            }
            state.deciding = Some(shown.script.clone());
            shown.script
        };
        // The files as they are at this moment: an answer is for the text that was asked about.
        let written = match (hub.ext.paths(), hub.ext.read_now()) {
            (Some(paths), Some(now)) => {
                approve::write_answer(paths, &now.blocked, &script, answer.run)
                    .map_err(|e| e.to_string())
            }
            _ => Err("there is no configuration directory".to_owned()),
        };
        self.lock().deciding = None;
        let answered = match (&written, answer.run) {
            (Ok(()), true) => {
                let said = format!(
                    "A script was approved in the lobby and now runs NOT sandboxed: {} (extension \
                     {}, from {}, {}). If that was not you, take it back: vr-lobby-bridge scripts \
                     revoke {}",
                    script.name,
                    script.extension,
                    script.origin,
                    fingerprint(&script.hash),
                    script.hash
                );
                tracing::warn!("{said}");
                let notice = self
                    .notice
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone();
                if let Some(notice) = notice {
                    notice(&said);
                }
                Answered::Runs
            }
            (Ok(()), false) => {
                tracing::info!(
                    "{}: refused in the lobby; it stays blocked (hash {})",
                    script.name,
                    script.hash
                );
                Answered::Refused
            }
            (Err(why), _) => {
                tracing::warn!("{}: the answer was not taken: {why}", script.name);
                Answered::Void("the script changed, or the answer could not be written down")
            }
        };
        // Into use at once, and on to the next question.
        hub.ext.reload();
        answered
    }
}
