//! The thread scripts run on, and the queue that feeds it.

use std::collections::HashMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicU8, AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, SyncSender, TrySendError, sync_channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::sync::oneshot;

use super::{
    CALL_LIMIT, Ctl, Failure, Program, QUEUE, Returned, STRIKES, WAIT_LIMIT, Why, Within,
    handler_of,
};
use crate::ext::strings::Strings;
use crate::ext::trust::Cleared;

/// Deep calls of a script are counted and refused long before this is used up.
const STACK_BYTES: usize = 16 * 1024 * 1024;
/// A thread that does not come back from a call although it was told to stop is left behind
/// and another takes its place, this many times. After that no script is called any more.
const MAX_THREADS: u32 = 4;
/// How long past its time a call may be before its thread counts as lost.
const LOST_AFTER: Duration = Duration::from_millis(250);

/// A script in use.
pub struct Script {
    /// The file, as the owner knows it: `extensions/mine/archive.rhai`.
    pub name: String,
    pub program: Box<dyn Program>,
    /// The agent is asked for its list of conversations before the script is called.
    pub fresh_list: bool,
    /// Why it may run: what the gate said when it was read.
    pub cleared: Cleared,
    /// Calls in a row that had to be stopped.
    strikes: AtomicU32,
}

impl Script {
    /// `cleared`: the gate's word ([`crate::ext::trust::clear`]). There is no script without it.
    pub fn new(
        name: String,
        program: Box<dyn Program>,
        fresh_list: bool,
        cleared: Cleared,
    ) -> Self {
        Self {
            name,
            program,
            fresh_list,
            cleared,
            strikes: AtomicU32::new(0),
        }
    }
}

struct Job {
    script: Arc<Script>,
    handler: String,
    input: Value,
    within: Within,
    reply: oneshot::Sender<Result<Returned, Failure>>,
}

/// The thread, as those who feed it see it.
struct Worker {
    jobs: SyncSender<Box<Job>>,
    /// When the call it runs began, in milliseconds since `Scripts::born`, plus one; 0 while it
    /// waits for work.
    busy_since: Arc<AtomicU64>,
}

/// Takes a call out of the list of those under way, however its caller ends.
struct Listed<'a> {
    scripts: &'a Scripts,
    ctl: Arc<Ctl>,
}

impl Drop for Listed<'_> {
    fn drop(&mut self) {
        // Nobody waits for it any more.
        self.ctl.stop(Why::Timeout);
        let mut live = self.scripts.live.lock().unwrap_or_else(|e| e.into_inner());
        live.retain(|ctl| !Arc::ptr_eq(ctl, &self.ctl));
    }
}

/// The scripts of the extensions in use, and the one thread they run on.
pub struct Scripts {
    all: Vec<Arc<Script>>,
    /// The script that takes each action.
    by_action: HashMap<String, usize>,
    worker: Mutex<Option<Worker>>,
    threads: AtomicU32,
    /// Set to stop every call, now and from now on.
    stop: Arc<AtomicU8>,
    /// The calls that wait or run.
    live: Mutex<Vec<Arc<Ctl>>>,
    born: Instant,
}

impl Default for Scripts {
    fn default() -> Self {
        Self::of(Vec::new())
    }
}

impl Scripts {
    /// `scripts`: each with the actions it takes. Of two that take the same action, the later
    /// one does.
    pub fn of(scripts: Vec<(Script, Vec<String>)>) -> Self {
        let mut by_action = HashMap::new();
        let mut all = Vec::new();
        for (at, (script, actions)) in scripts.into_iter().enumerate() {
            all.push(Arc::new(script));
            for action in actions {
                by_action.insert(action, at);
            }
        }
        Self {
            all,
            by_action,
            worker: Mutex::new(None),
            threads: AtomicU32::new(0),
            stop: Arc::new(AtomicU8::new(0)),
            live: Mutex::new(Vec::new()),
            born: Instant::now(),
        }
    }

    /// Whether a script takes this action.
    pub fn takes(&self, action: &str) -> bool {
        self.by_action.contains_key(action)
    }

    pub fn script_for(&self, action: &str) -> Option<&Arc<Script>> {
        self.by_action.get(action).map(|at| &self.all[*at])
    }

    /// Stops every call that waits or runs, and takes no more. The thread ends after the call
    /// it is in, which the switch ends at its next step.
    pub fn stop(&self, why: Why) {
        let _ = self
            .stop
            .compare_exchange(0, why as u8, Ordering::Relaxed, Ordering::Relaxed);
        self.worker.lock().unwrap_or_else(|e| e.into_inner()).take();
    }

    /// Stops the calls made for a conversation that is closed.
    pub fn conversation_ended(&self, key: &str) {
        let live = self.live.lock().unwrap_or_else(|e| e.into_inner());
        for ctl in live.iter().filter(|c| c.convo.as_deref() == Some(key)) {
            ctl.stop(Why::ConversationEnded);
        }
    }

    /// Whether the thread is in a call right now. Tests wait for this instead of sleeping.
    #[cfg(test)]
    pub(crate) fn running(&self) -> bool {
        let worker = self.worker.lock().unwrap_or_else(|e| e.into_inner());
        worker
            .as_ref()
            .is_some_and(|w| w.busy_since.load(Ordering::Relaxed) != 0)
    }

    /// The calls that wait or run.
    #[cfg(test)]
    pub(crate) fn under_way(&self) -> usize {
        self.live.lock().unwrap_or_else(|e| e.into_inner()).len()
    }

    fn millis(&self) -> u64 {
        u64::try_from(self.born.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    /// Hands a job to the thread, which is started when there is none. Never waits.
    fn hand(&self, job: Box<Job>) -> Result<(), Failure> {
        let mut worker = self.worker.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(why) = Why::of(self.stop.load(Ordering::Relaxed)) {
            return Err(Failure::Stopped(why));
        }
        // A thread that is long past the time of its call does not answer its switch: it is
        // left behind, and ends by itself if it ever comes back.
        let lost = worker.as_ref().is_some_and(|w| {
            let since = w.busy_since.load(Ordering::Relaxed);
            let limit = (CALL_LIMIT + LOST_AFTER).as_millis();
            since != 0 && u128::from(self.millis().saturating_sub(since - 1)) > limit
        });
        if lost {
            tracing::error!("the thread of the scripts does not answer; another takes its place");
            worker.take();
        }
        if worker.is_none() {
            if self.threads.fetch_add(1, Ordering::Relaxed) >= MAX_THREADS {
                return Err(Failure::Error(
                    "the threads of the scripts are used up".into(),
                ));
            }
            let (jobs, queue) = sync_channel(QUEUE);
            let busy_since = Arc::new(AtomicU64::new(0));
            let (busy, born) = (busy_since.clone(), self.born);
            std::thread::Builder::new()
                .name("scripts".into())
                .stack_size(STACK_BYTES)
                .spawn(move || work(&queue, &busy, born))
                .map_err(|e| Failure::Error(format!("no thread for the scripts: {e}")))?;
            *worker = Some(Worker { jobs, busy_since });
        }
        let sent = worker.as_ref().map(|w| w.jobs.try_send(job));
        match sent {
            Some(Ok(())) => Ok(()),
            Some(Err(TrySendError::Full(_))) => Err(Failure::Busy),
            // It ended; the next call starts another.
            Some(Err(TrySendError::Disconnected(_))) | None => {
                worker.take();
                Err(Failure::Error("the thread of the scripts ended".into()))
            }
        }
    }

    /// Has the script that takes `action` handle it, and waits for that at most
    /// [`WAIT_LIMIT`]. `convo`: the conversation it is for; when that is closed the call is
    /// stopped. Whatever goes wrong is in the answer and in the log, and nothing is left running.
    pub async fn call(
        &self,
        action: &str,
        input: Value,
        convo: Option<String>,
        strings: Arc<Strings>,
    ) -> Result<Returned, Failure> {
        let script = self.script_for(action).ok_or(Failure::Missing)?;
        if script.strikes.load(Ordering::Relaxed) >= STRIKES {
            return Err(Failure::Disabled);
        }
        let ctl = Arc::new(Ctl::new(self.stop.clone(), convo));
        self.live
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(ctl.clone());
        let _listed = Listed {
            scripts: self,
            ctl: ctl.clone(),
        };
        let (reply, answer) = oneshot::channel();
        let job = Box::new(Job {
            script: script.clone(),
            handler: handler_of(action),
            input,
            within: Within {
                ctl: ctl.clone(),
                strings,
            },
            reply,
        });
        let result = match self.hand(job) {
            Err(failure) => Err(failure),
            Ok(()) => match tokio::time::timeout(WAIT_LIMIT, answer).await {
                Ok(Ok(result)) => result,
                Ok(Err(_)) => Err(Failure::Error("the thread of the scripts ended".into())),
                Err(_) => {
                    ctl.stop(Why::Timeout);
                    Err(Failure::Stopped(Why::Timeout))
                }
            },
        };
        if let Err(failure) = &result {
            tracing::warn!(
                "the script {} did not do \"{action}\": {failure}",
                script.name
            );
        }
        result
    }
}

impl Drop for Scripts {
    fn drop(&mut self) {
        self.stop(Why::Reload);
    }
}

/// The thread: one call after the other, until nobody can send it one any more.
fn work(queue: &Receiver<Box<Job>>, busy_since: &AtomicU64, born: Instant) {
    for job in queue {
        let Job {
            script,
            handler,
            input,
            within,
            reply,
        } = *job;
        let ctl = within.ctl.clone();
        // Stopped while it waited: it never ran, and that is not held against the script.
        if let Some(why) = ctl.told() {
            let _ = reply.send(Err(Failure::Stopped(why)));
            continue;
        }
        let since = u64::try_from(born.elapsed().as_millis()).unwrap_or(u64::MAX - 1);
        busy_since.store(since + 1, Ordering::Relaxed);
        ctl.start(CALL_LIMIT);
        let began = Instant::now();
        let result = catch_unwind(AssertUnwindSafe(|| {
            script.program.call(&handler, &input, within)
        }))
        .unwrap_or_else(|_| Err(Failure::Error("it broke down".into())));
        busy_since.store(0, Ordering::Relaxed);
        match &result {
            Err(failure) if failure.killed() => {
                let strikes = script.strikes.fetch_add(1, Ordering::Relaxed) + 1;
                tracing::warn!(
                    "the script {} was stopped after {} ms in \"{handler}\": {failure}",
                    script.name,
                    began.elapsed().as_millis()
                );
                if strikes == STRIKES {
                    tracing::error!(
                        "the script {} was stopped {STRIKES} times in a row: it is not called \
                         again until its files are read anew",
                        script.name
                    );
                }
            }
            // One that was stopped for a reason of the bridge's own says nothing about it.
            Err(Failure::Stopped(_)) => {}
            _ => script.strikes.store(0, Ordering::Relaxed),
        }
        let _ = reply.send(result);
    }
}
