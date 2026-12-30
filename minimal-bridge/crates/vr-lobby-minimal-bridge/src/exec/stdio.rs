//! One `stdio-lines` process: the tasks that write its input, read its output into the [`Buffer`],
//! see it end, and send what is buffered to a page.

use std::process::ExitStatus;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{mpsc, watch};
use tokio::time::{sleep, timeout};
use vr_lobby_minimal_bridge_proto::{BridgeFrame, TerminalSize};

use super::Refusal;
use super::buffer::Buffer;
use super::pty::Terminal;
use crate::contracts::{FrameSink, locked};
use crate::process::Tree;

/// Bytes of output that one `exec.output` carries at most.
const CHUNK: usize = 32 * 1024;
const MAX_STDOUT_LINE: usize = 4 * 1024 * 1024;
const MAX_STDERR_LINE: usize = 8 * 1024;
/// Input that waits for the process to read it.
const MAX_QUEUED_BYTES: usize = 16 * 1024 * 1024;
const MAX_QUEUED_LINES: usize = 1024;
/// How long a process that was asked to end may take.
const END_GRACE: Duration = Duration::from_secs(2);
/// How long output is still read after the process ended, from whoever holds its pipes.
const DRAIN: Duration = Duration::from_secs(1);

pub struct Process {
    pub handle_id: String,
    /// The executable it was spawned from.
    pub id: String,
    pub cwd: String,
    buffer: Mutex<Buffer>,
    /// Told of every change of the buffer and of its cursor.
    changed: watch::Sender<()>,
    input: Mutex<Option<mpsc::Sender<Vec<u8>>>>,
    /// Its output is bytes as they come, not lines.
    bytes: bool,
    /// The terminal it runs in.
    terminal: Option<Terminal>,
    queued: AtomicUsize,
    closing: watch::Sender<bool>,
    ended: watch::Sender<bool>,
    tree: Tree,
}

impl Process {
    /// Starts `command`, which [`super::launch::command`] made.
    pub fn start(
        mut command: Command,
        handle_id: String,
        id: String,
        cwd: String,
        bytes: bool,
    ) -> Result<Arc<Self>, Refusal> {
        command.stdin(std::process::Stdio::piped());
        let mut child = command.spawn().map_err(super::launch::spawn_error)?;
        let tree = Tree::of(&child);
        let (Some(stdin), Some(stdout), Some(stderr)) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take())
        else {
            return Err(Refusal::new("failed", "the program has no pipes"));
        };
        let (process, lines) = Self::new([handle_id, id, cwd], tree, bytes, None);
        tokio::spawn(write_input(process.clone(), stdin, lines));
        let readers = [
            tokio::spawn(read_output(process.clone(), stdout, true)),
            tokio::spawn(read_output(process.clone(), stderr, false)),
        ];
        tokio::spawn(supervise(process.clone(), child, readers));
        Ok(process)
    }

    /// The record of a running program, and what is written to it.
    pub fn new(
        [handle_id, id, cwd]: [String; 3],
        tree: Tree,
        bytes: bool,
        terminal: Option<Terminal>,
    ) -> (Arc<Self>, mpsc::Receiver<Vec<u8>>) {
        let (input, lines) = mpsc::channel(MAX_QUEUED_LINES);
        let process = Arc::new(Self {
            handle_id,
            id,
            cwd,
            buffer: Mutex::default(),
            changed: watch::Sender::new(()),
            input: Mutex::new(Some(input)),
            bytes,
            terminal,
            queued: AtomicUsize::new(0),
            closing: watch::Sender::new(false),
            ended: watch::Sender::new(false),
            tree,
        });
        (process, lines)
    }

    pub fn tree(&self) -> &Tree {
        &self.tree
    }

    /// Told when the program is to be ended.
    pub fn closing(&self) -> watch::Receiver<bool> {
        self.closing.subscribe()
    }

    /// Takes no more input.
    pub fn stop_input(&self) {
        locked(&self.input).take();
    }

    /// The program has ended and all its output is in.
    pub fn exited(&self, code: Option<i32>, signal: Option<i32>) {
        self.ended.send_replace(true);
        self.buffer().exit = Some((code, signal));
        self.changed.send_replace(());
    }

    /// `count` bytes of the input were written.
    pub fn written(&self, count: usize) {
        self.queued.fetch_sub(count, Ordering::SeqCst);
    }

    pub fn resize(&self, size: TerminalSize) -> Result<(), Refusal> {
        let terminal = self.terminal.as_ref();
        let terminal = terminal.ok_or_else(|| Refusal::new("invalid", "it has no terminal"))?;
        terminal.resize(size)
    }

    /// Its terminal is closed, so that its output ends.
    pub fn hang_up(&self) {
        if let Some(terminal) = &self.terminal {
            terminal.close();
        }
    }

    pub fn buffer(&self) -> MutexGuard<'_, Buffer> {
        locked(&self.buffer)
    }

    /// Points the buffer at a new page, or at none. Gives the number its sender goes by.
    pub fn set_cursor(&self, cursor: Option<u64>) -> u64 {
        let reader = {
            let mut buffer = self.buffer();
            buffer.cursor = cursor;
            buffer.reader += 1;
            buffer.reader
        };
        self.changed.send_replace(());
        reader
    }

    pub fn write(&self, mut line: String) -> Result<(), Refusal> {
        if line.contains('\n') {
            return Err(Refusal::new("invalid", "a line must not hold a newline"));
        }
        line.push('\n');
        self.queue(line.into_bytes())
    }

    pub fn write_bytes(&self, data: Vec<u8>) -> Result<(), Refusal> {
        if !self.bytes {
            return Err(Refusal::new("invalid", "the program takes lines"));
        }
        self.queue(data)
    }

    fn queue(&self, data: Vec<u8>) -> Result<(), Refusal> {
        let input = locked(&self.input);
        let input = input
            .as_ref()
            .ok_or_else(|| Refusal::new("not_found", "the process takes no more input"))?;
        let len = data.len();
        let full = || Refusal::new("limit", "the process does not read its input");
        if self.queued.fetch_add(len, Ordering::SeqCst) + len > MAX_QUEUED_BYTES
            || input.try_send(data).is_err()
        {
            self.queued.fetch_sub(len, Ordering::SeqCst);
            return Err(full());
        }
        Ok(())
    }

    /// Ends the process tree, gently first. `exec.exited` follows through the buffer.
    pub fn close(&self) {
        self.closing.send_replace(true);
        self.changed.send_replace(());
    }

    /// Ends the process tree at once.
    pub fn kill(&self) {
        self.tree.kill();
    }

    /// Sends `first`, then what is buffered from the cursor on, then the exit. Returns when the
    /// exit is sent; `false` if the page went, or another sender took over, before that.
    pub async fn serve(&self, sink: &FrameSink, reader: u64, first: Option<BridgeFrame>) -> bool {
        let mut changed = self.changed.subscribe();
        if let Some(first) = first
            && sink.send(first).await.is_err()
        {
            return false;
        }
        loop {
            changed.mark_unchanged();
            let (next, exit) = {
                let buffer = self.buffer();
                let current = buffer.cursor.filter(|_| buffer.reader == reader);
                let Some(cursor) = current else {
                    return false;
                };
                (buffer.frame_from(cursor, &self.handle_id), buffer.exit)
            };
            if let Some((place, frame)) = next {
                // What a program of bytes wrote is kept as base64, in the place of a line.
                let frame = match frame {
                    BridgeFrame::ExecStdout {
                        handle_id,
                        seq,
                        line,
                    } if self.bytes => BridgeFrame::ExecOutput {
                        handle_id,
                        seq,
                        data_b64: line,
                    },
                    other => other,
                };
                if sink.send(frame).await.is_err() {
                    return false;
                }
                let mut buffer = self.buffer();
                if buffer.reader != reader {
                    return false;
                }
                buffer.cursor = Some(place);
                drop(buffer);
                self.changed.send_replace(());
            } else if let Some((code, signal)) = exit {
                let handle_id = self.handle_id.clone();
                let exited = BridgeFrame::ExecExited {
                    handle_id,
                    code,
                    signal,
                };
                return sink.send(exited).await.is_ok();
            } else if changed.changed().await.is_err() {
                return false;
            }
        }
    }

    pub async fn keep_stdout(&self, line: String) {
        let mut changed = self.changed.subscribe();
        loop {
            changed.mark_unchanged();
            {
                let mut buffer = self.buffer();
                if *self.closing.borrow() || !buffer.would_lose(line.len()) {
                    buffer.push_stdout(line);
                    break;
                }
            }
            if changed.changed().await.is_err() {
                return;
            }
        }
        self.changed.send_replace(());
    }
}

async fn write_input(
    process: Arc<Process>,
    mut stdin: ChildStdin,
    mut lines: mpsc::Receiver<Vec<u8>>,
) {
    let mut ended = process.ended.subscribe();
    let write = async {
        while let Some(line) = lines.recv().await {
            if stdin.write_all(&line).await.is_err() || stdin.flush().await.is_err() {
                break;
            }
            process.written(line.len());
        }
    };
    tokio::select! {
        () = write => {}
        _ = ended.wait_for(|ended| *ended) => {}
    }
}

/// One line without its end. `Some(false)` is a line that was longer than `max`, of which `line`
/// holds the start; `None` is the end.
async fn next_line(
    reader: &mut (impl AsyncBufRead + Unpin),
    line: &mut Vec<u8>,
    max: usize,
) -> Option<bool> {
    line.clear();
    let mut whole = true;
    let mut any = false;
    loop {
        let chunk = reader.fill_buf().await.ok()?;
        if chunk.is_empty() {
            return any.then_some(whole);
        }
        any = true;
        let newline = chunk.iter().position(|b| *b == b'\n');
        let part = &chunk[..newline.unwrap_or(chunk.len())];
        let room = max - line.len();
        whole &= part.len() <= room;
        line.extend_from_slice(&part[..part.len().min(room)]);
        let used = newline.map_or(chunk.len(), |at| at + 1);
        reader.consume(used);
        if newline.is_some() {
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            return Some(whole);
        }
    }
}

/// Passes the output on as it comes.
async fn read_bytes(process: Arc<Process>, mut pipe: impl AsyncRead + Unpin) {
    let mut chunk = vec![0u8; CHUNK];
    let mut ended = process.ended.subscribe();
    loop {
        let given_up = async {
            let _ = ended.wait_for(|ended| *ended).await;
            sleep(DRAIN).await;
        };
        let read = tokio::select! {
            biased;
            read = pipe.read(&mut chunk) => read,
            () = given_up => return,
        };
        let Ok(length @ 1..) = read else {
            return;
        };
        process.keep_stdout(STANDARD.encode(&chunk[..length])).await;
    }
}

async fn read_output(process: Arc<Process>, pipe: impl AsyncRead + Unpin, stdout: bool) {
    if stdout && process.bytes {
        return read_bytes(process, pipe).await;
    }
    let max = if stdout {
        MAX_STDOUT_LINE
    } else {
        MAX_STDERR_LINE
    };
    let mut reader = BufReader::new(pipe);
    let mut line = Vec::new();
    let mut ended = process.ended.subscribe();
    loop {
        let given_up = async {
            let _ = ended.wait_for(|ended| *ended).await;
            sleep(DRAIN).await;
        };
        let whole = tokio::select! {
            biased;
            whole = next_line(&mut reader, &mut line, max) => whole,
            () = given_up => None,
        };
        let Some(whole) = whole else {
            return;
        };
        let text = String::from_utf8_lossy(&line).into_owned();
        if !stdout {
            process.buffer().push_stderr(text);
        } else if whole {
            process.keep_stdout(text).await;
            continue;
        } else {
            process.buffer().skip_stdout();
        }
        process.changed.send_replace(());
    }
}

fn signal_of(status: ExitStatus) -> Option<i32> {
    #[cfg(unix)]
    {
        std::os::unix::process::ExitStatusExt::signal(&status)
    }
    #[cfg(not(unix))]
    {
        let _ = status;
        None
    }
}

async fn supervise(
    process: Arc<Process>,
    mut child: Child,
    readers: [tokio::task::JoinHandle<()>; 2],
) {
    let mut closing = process.closing.subscribe();
    let own = tokio::select! {
        status = child.wait() => Some(status),
        _ = closing.wait_for(|closing| *closing) => None,
    };
    let status = match own {
        Some(status) => status,
        None => {
            // Closing its input is how a program is asked to end on Windows.
            locked(&process.input).take();
            process.ended.send_replace(true);
            process.tree.terminate();
            match timeout(END_GRACE, child.wait()).await {
                Ok(status) => status,
                Err(_) => {
                    process.tree.kill();
                    let _ = child.start_kill();
                    child.wait().await
                }
            }
        }
    };
    process.tree.finish();
    locked(&process.input).take();
    process.ended.send_replace(true);
    for reader in readers {
        let _ = reader.await;
    }
    let exit = status.map_or((None, None), |s| (s.code(), signal_of(s)));
    process.buffer().exit = Some(exit);
    process.changed.send_replace(());
}
