//! Spawns the allowlisted programs (`stdio-lines`, `stdio-bytes`, `pty` and `oneshot-file`) and
//! passes their bytes on. What they mean is the page's alone.

pub mod argv;
pub mod buffer;
pub mod launch;
mod oneshot;
mod page_env;
mod pty;
mod stdio;

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::anyhow;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use tokio::sync::Semaphore;
use tokio::task::AbortHandle;
use vr_lobby_minimal_bridge_proto::{ActiveExecHandle, BridgeFrame, PageFrame, TerminalSize};

use self::stdio::Process;
use crate::contracts::{
    BridgeState, ExecutableConfig, ExecutableKind, FeatureSeam, FrameSink, PageSession, PageSlot,
    locked, random_id, send_error,
};

pub use crate::contracts::Refusal;

/// `stdio-lines` processes at one time, those in their grace time included.
const MAX_PROCESSES: usize = 32;
/// `exec.run`s at one time.
const MAX_RUNS: usize = 8;

struct Entry {
    process: Arc<Process>,
    /// Sends its output to the current page.
    sender: Option<AbortHandle>,
    /// Ends it, unless a page attaches first.
    grace: Option<AbortHandle>,
    grace_ttl: Duration,
    /// Counts the changes of attachment, so that a timer that is late does nothing.
    epoch: u64,
}

/// What `exec.spawn` asks for, beside the request's number.
struct Spawn {
    id: String,
    args_extra: Vec<String>,
    cwd_subpath: Option<String>,
    /// Variables and folders of the page's choosing.
    env: BTreeMap<String, String>,
    env_dirs: BTreeMap<String, String>,
    terminal: Option<TerminalSize>,
}

#[derive(Default)]
struct Shared {
    processes: HashMap<String, Entry>,
    /// Spawns that have yet to give a process.
    starting: usize,
}

impl Shared {
    /// Leaves every process to its grace time.
    fn leave(&mut self, shared: &Arc<Mutex<Shared>>) {
        for (handle_id, entry) in &mut self.processes {
            let Some(sender) = entry.sender.take() else {
                continue;
            };
            sender.abort();
            entry.process.set_cursor(None);
            entry.epoch += 1;
            let (shared, handle_id) = (shared.clone(), handle_id.clone());
            let (epoch, ttl) = (entry.epoch, entry.grace_ttl);
            let timer = tokio::spawn(async move {
                tokio::time::sleep(ttl).await;
                expire(&shared, &handle_id, epoch);
            });
            entry.grace = Some(timer.abort_handle());
        }
    }
}

fn expire(shared: &Mutex<Shared>, handle_id: &str, epoch: u64) {
    let mut shared = locked(shared);
    if shared
        .processes
        .get(handle_id)
        .is_some_and(|e| e.epoch == epoch)
        && let Some(entry) = shared.processes.remove(handle_id)
    {
        entry.process.close();
    }
}

/// Sends a process's output from `cursor` on to `sink`, in place of whoever did. Forgets the
/// process once the page has its exit.
fn attach(
    shared: &Arc<Mutex<Shared>>,
    entry: &mut Entry,
    sink: FrameSink,
    cursor: u64,
    first: Option<BridgeFrame>,
) {
    if let Some(old) = entry.sender.take() {
        old.abort();
    }
    if let Some(timer) = entry.grace.take() {
        timer.abort();
    }
    entry.epoch += 1;
    let reader = entry.process.set_cursor(Some(cursor));
    let (shared, process, epoch) = (shared.clone(), entry.process.clone(), entry.epoch);
    let task = tokio::spawn(async move {
        if process.serve(&sink, reader, first).await {
            let mut shared = locked(&shared);
            let id = &process.handle_id;
            if shared.processes.get(id).is_some_and(|e| e.epoch == epoch) {
                shared.processes.remove(id);
            }
        }
    });
    entry.sender = Some(task.abort_handle());
}

pub struct ExecFeature {
    pub state: BridgeState,
    /// Replaced only while `shared` is locked.
    session: PageSlot,
    shared: Arc<Mutex<Shared>>,
    runs: Arc<Semaphore>,
}

impl ExecFeature {
    pub fn new(state: BridgeState) -> Self {
        Self {
            state,
            session: PageSlot::default(),
            shared: Arc::default(),
            runs: Arc::new(Semaphore::new(MAX_RUNS)),
        }
    }

    /// The page came or went. The runs of the one before end, as their answers have nowhere to go.
    fn end_session(&self, next: Option<FrameSink>) {
        let mut shared = locked(&self.shared);
        shared.leave(&self.shared);
        self.session.replace(next);
    }

    fn executable(&self, id: &str, once: bool) -> Result<ExecutableConfig, Refusal> {
        let executables = &self.state.config.features.executables;
        let exe = executables
            .iter()
            .find(|e| e.id == id)
            .ok_or_else(|| Refusal::new("unknown_id", "there is no such executable"))?;
        if (exe.kind == ExecutableKind::OneshotFile) != once {
            return Err(Refusal::new(
                "invalid",
                "the executable is of the other kind",
            ));
        }
        Ok(exe.clone())
    }

    fn spawn(&self, session: PageSession, req_id: u32, asked: Spawn) -> Result<(), Refusal> {
        let mut exe = self.executable(&asked.id, false)?;
        page_env::apply(&mut exe, asked.env, asked.env_dirs)?;
        let cwd = launch::resolve_cwd(&exe, asked.cwd_subpath.as_deref())?;
        let mut argv =
            argv::split(&exe.command).map_err(|e| Refusal::new("failed", e.to_string()))?;
        argv.extend(asked.args_extra);
        let terminal = asked.terminal;
        let handle_id = random_id().map_err(|_| Refusal::new("failed", "no random numbers"))?;
        {
            let mut shared = locked(&self.shared);
            if shared.processes.len() + shared.starting >= MAX_PROCESSES {
                return Err(Refusal::new("limit", "too many processes are running"));
            }
            shared.starting += 1;
        }
        let (shared, secrets) = (self.shared.clone(), self.state.secrets.clone());
        tokio::spawn(async move {
            // A secret store may block.
            let grace_ttl = Duration::from_secs(exe.grace_ttl_s().into());
            let prepared = tokio::task::spawn_blocking(move || {
                let command = launch::command(&exe, &argv, cwd.as_deref(), secrets.as_ref())?;
                let cwd = cwd.or_else(|| {
                    std::env::current_dir()
                        .ok()
                        .map(crate::paths::strip_verbatim)
                });
                let cwd = cwd.unwrap_or_default().to_string_lossy().into_owned();
                Ok::<_, Refusal>((command, cwd, exe.id, exe.kind, exe.clean_env))
            })
            .await
            .unwrap_or_else(|_| Err(Refusal::new("failed", "the program could not be prepared")));
            let refused = {
                let mut guard = locked(&shared);
                guard.starting -= 1;
                // A page that went never learns the handle: nothing is started for it.
                if session.cancel.is_cancelled() {
                    return;
                }
                prepared
                    .and_then(|(command, cwd, id, kind, clean)| {
                        let names = [handle_id.clone(), id, cwd];
                        if kind == ExecutableKind::Pty {
                            return pty::start(&command, clean, terminal, names);
                        }
                        let [handle_id, id, cwd] = names;
                        let bytes = kind == ExecutableKind::StdioBytes;
                        Process::start(command, handle_id, id, cwd, bytes)
                    })
                    .map(|process| {
                        let first = BridgeFrame::ExecSpawned {
                            req_id,
                            handle_id: handle_id.clone(),
                            cwd: process.cwd.clone(),
                        };
                        let mut entry = Entry {
                            process,
                            sender: None,
                            grace: None,
                            grace_ttl,
                            epoch: 0,
                        };
                        attach(&shared, &mut entry, session.sink.clone(), 0, Some(first));
                        guard.processes.insert(handle_id, entry);
                    })
                    .err()
            };
            if let Some(refusal) = refused {
                session.refuse(req_id, refusal);
            }
        });
        Ok(())
    }

    fn run(
        &self,
        session: PageSession,
        req_id: u32,
        id: &str,
        request: oneshot::Request,
    ) -> Result<(), Refusal> {
        let exe = self.executable(id, true)?;
        let permit = self.runs.clone().try_acquire_owned();
        let permit = permit.map_err(|_| Refusal::new("limit", "too many commands are running"))?;
        let secrets = self.state.secrets.clone();
        session.answer(req_id, permit, async move {
            oneshot::run(req_id, &exe, request, secrets).await
        });
        Ok(())
    }

    /// Runs `act` on a process that the page names.
    fn with_process<T>(
        &self,
        handle_id: &str,
        act: impl FnOnce(&mut Entry) -> Result<T, Refusal>,
    ) -> Result<T, Refusal> {
        let mut shared = locked(&self.shared);
        let entry = shared.processes.get_mut(handle_id);
        act(entry.ok_or_else(|| Refusal::new("not_found", "there is no such process"))?)
    }

    fn reattach(&self, sink: FrameSink, req_id: u32, handle_id: &str) -> Result<(), Refusal> {
        self.with_process(handle_id, |entry| {
            let first = BridgeFrame::ExecAttached {
                req_id,
                handle_id: handle_id.to_owned(),
                cwd: entry.process.cwd.clone(),
                truncated: entry.process.buffer().truncated,
            };
            attach(&self.shared, entry, sink, 0, Some(first));
            Ok(())
        })
    }

    fn close(&self, sink: FrameSink, handle_id: &str) -> Result<(), Refusal> {
        self.with_process(handle_id, |entry| {
            // One that this page never attached to still tells it of its end.
            if entry.sender.is_none() {
                let end = entry.process.buffer().end();
                attach(&self.shared, entry, sink, end, None);
            }
            entry.process.close();
            Ok(())
        })
    }

    fn list(&self, req_id: u32) -> BridgeFrame {
        let shared = locked(&self.shared);
        let mut handles: Vec<ActiveExecHandle> = shared
            .processes
            .values()
            .map(|entry| ActiveExecHandle {
                handle_id: entry.process.handle_id.clone(),
                id: entry.process.id.clone(),
                cwd: entry.process.cwd.clone(),
            })
            .collect();
        handles.sort_by(|a, b| a.handle_id.cmp(&b.handle_id));
        BridgeFrame::ExecListed { req_id, handles }
    }
}

impl FeatureSeam for ExecFeature {
    fn page_connected(&self, sink: FrameSink) {
        self.end_session(Some(sink));
    }

    /// Answers a refused request itself, so that the `error` frame has its `code`.
    fn page_frame(&self, frame: PageFrame) -> anyhow::Result<()> {
        let session = self.session.current()?;
        let sink = session.sink.clone();
        let out = sink.clone();
        let (req_id, done) = match frame {
            PageFrame::ExecSpawn {
                req_id,
                id,
                args_extra,
                cwd_subpath,
                env,
                env_dirs,
                terminal,
            } => {
                let asked = Spawn {
                    id,
                    args_extra: args_extra.unwrap_or_default(),
                    cwd_subpath,
                    env: env.unwrap_or_default(),
                    env_dirs: env_dirs.unwrap_or_default(),
                    terminal,
                };
                (Some(req_id), self.spawn(session, req_id, asked))
            }
            PageFrame::ExecAttach { req_id, handle_id } => {
                (Some(req_id), self.reattach(sink, req_id, &handle_id))
            }
            PageFrame::ExecWrite { handle_id, line } => {
                let done = self.with_process(&handle_id, |entry| entry.process.write(line));
                (None, done)
            }
            PageFrame::ExecWriteBytes {
                handle_id,
                data_b64,
            } => {
                let done = STANDARD
                    .decode(data_b64)
                    .map_err(|_| Refusal::new("invalid", "data_b64 is not base64"))
                    .and_then(|data| {
                        self.with_process(&handle_id, |entry| entry.process.write_bytes(data))
                    });
                (None, done)
            }
            PageFrame::ExecResize { handle_id, size } => {
                let done = self.with_process(&handle_id, |entry| entry.process.resize(size));
                (None, done)
            }
            PageFrame::ExecClose { handle_id } => (None, self.close(sink, &handle_id)),
            PageFrame::ExecList { req_id } => {
                session.send(self.list(req_id));
                (Some(req_id), Ok(()))
            }
            PageFrame::ExecRun {
                req_id,
                id,
                placeholders,
                stdin_b64,
                input_file_b64,
                timeout_ms,
            } => {
                let request = oneshot::Request {
                    placeholders: placeholders.unwrap_or_default(),
                    stdin_b64,
                    input_file_b64,
                    timeout_ms,
                };
                (Some(req_id), self.run(session, req_id, &id, request))
            }
            _ => return Err(anyhow!("not a frame of exec")),
        };
        if let Err(refusal) = done {
            send_error(&out, req_id, refusal);
        }
        Ok(())
    }

    fn page_disconnected(&self) {
        self.end_session(None);
    }

    fn cancel(&self, req_id: u32) {
        self.session.cancel(req_id);
    }
}

impl Drop for ExecFeature {
    fn drop(&mut self) {
        let mut shared = locked(&self.shared);
        self.session.replace(None);
        for (_, entry) in shared.processes.drain() {
            for task in [entry.sender, entry.grace].into_iter().flatten() {
                task.abort();
            }
            entry.process.kill();
        }
    }
}
