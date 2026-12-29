//! The bounded record of what a `stdio-lines` process wrote, from which a page is served: the live
//! one as the lines come, a reloaded one from the oldest that is kept.

use std::collections::VecDeque;

use vr_lobby_minimal_bridge_proto::BridgeFrame;

pub const MAX_STDOUT_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_STDOUT_LINES: usize = 4096;
const MAX_STDERR_BYTES: usize = 64 * 1024;
const MAX_STDERR_LINES: usize = 512;

enum Output {
    Stdout { seq: u64, line: String },
    Stderr { text: String },
}

#[derive(Default)]
struct Kept {
    bytes: usize,
    lines: usize,
}

#[derive(Default)]
pub struct Buffer {
    /// Each with its place in the order of both outputs.
    entries: VecDeque<(u64, Output)>,
    next_place: u64,
    next_seq: u64,
    stdout: Kept,
    stderr: Kept,
    /// A line of the output is gone for good.
    pub truncated: bool,
    /// The place the attached page is at; `None` while no page is attached.
    pub cursor: Option<u64>,
    /// Changes with every `cursor` that is set from outside, so that a sender that was replaced,
    /// but still runs, cannot move the new one's.
    pub reader: u64,
    /// The exit code and signal, once all the output is in.
    pub exit: Option<(Option<i32>, Option<i32>)>,
}

impl Buffer {
    /// Whether another stdout line would push out one that the attached page has yet to get. The
    /// process is then made to wait.
    pub fn would_lose(&self, len: usize) -> bool {
        let full =
            self.stdout.lines >= MAX_STDOUT_LINES || self.stdout.bytes + len > MAX_STDOUT_BYTES;
        let oldest = self
            .entries
            .iter()
            .find(|(_, output)| matches!(output, Output::Stdout { .. }));
        full && matches!((self.cursor, oldest), (Some(at), Some((place, _))) if *place >= at)
    }

    pub fn push_stdout(&mut self, line: String) {
        self.stdout.bytes += line.len();
        self.stdout.lines += 1;
        let seq = self.next_seq;
        self.next_seq += 1;
        self.push(Output::Stdout { seq, line });
        while self.stdout.lines > MAX_STDOUT_LINES || self.stdout.bytes > MAX_STDOUT_BYTES {
            self.evict(true);
            self.truncated = true;
        }
    }

    /// A line that was too long to keep still takes its number, so that the page sees the gap.
    pub fn skip_stdout(&mut self) {
        self.next_seq += 1;
        self.truncated = true;
    }

    pub fn push_stderr(&mut self, text: String) {
        self.stderr.bytes += text.len();
        self.stderr.lines += 1;
        self.push(Output::Stderr { text });
        while self.stderr.lines > MAX_STDERR_LINES || self.stderr.bytes > MAX_STDERR_BYTES {
            self.evict(false);
        }
    }

    fn push(&mut self, output: Output) {
        self.entries.push_back((self.next_place, output));
        self.next_place += 1;
    }

    /// Drops the oldest entry of one of the outputs.
    fn evict(&mut self, stdout: bool) {
        let of_it = |(_, output): &(u64, Output)| matches!(output, Output::Stdout { .. }) == stdout;
        let Some((_, output)) = self
            .entries
            .iter()
            .position(of_it)
            .and_then(|at| self.entries.remove(at))
        else {
            return;
        };
        let (kept, len) = match output {
            Output::Stdout { line, .. } => (&mut self.stdout, line.len()),
            Output::Stderr { text } => (&mut self.stderr, text.len()),
        };
        kept.bytes -= len;
        kept.lines -= 1;
    }

    /// The place after all there is.
    pub fn end(&self) -> u64 {
        self.next_place
    }

    /// The first frame at or after `place`, and the place after it.
    pub fn frame_from(&self, place: u64, handle_id: &str) -> Option<(u64, BridgeFrame)> {
        let at = self.entries.partition_point(|(p, _)| *p < place);
        let (place, output) = self.entries.get(at)?;
        let handle_id = handle_id.to_owned();
        let frame = match output {
            Output::Stdout { seq, line } => BridgeFrame::ExecStdout {
                handle_id,
                seq: *seq,
                line: line.clone(),
            },
            Output::Stderr { text } => BridgeFrame::ExecStderr {
                handle_id,
                text: text.clone(),
            },
        };
        Some((place + 1, frame))
    }
}
