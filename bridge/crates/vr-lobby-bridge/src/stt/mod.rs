//! Speech to text: one streaming protocol towards the client ([`vr_lobby_bridge_proto::stt`]),
//! whatever writes it down behind it.
//!
//! A recording has no length limit. It is kept until it has been written down: a backend that
//! fails is given all of it again, and after a failure that does not pass the next `Finalize`
//! tries once more.

pub mod audio;
mod batch;
mod check;
mod deepgram;
mod realtime;
mod serve;
mod utterance;
pub(crate) mod wyoming;

use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tokio::sync::{Semaphore, mpsc};
use tokio::time::Instant;
use tokio_util::task::AbortOnDropHandle;
use vr_lobby_bridge_proto::discovery::SttInfo;
use vr_lobby_bridge_proto::stt::ListenEvent;

use self::audio::{BYTES_PER_SECOND, clean_transcript, ends_in_pause, seconds};
pub use self::check::check;
pub use self::serve::{socket, status_of, transcribe_upload};
use self::utterance::Utterance;
use crate::acp::argv::split_command_line;
use crate::config::{RealtimeDialect, SttProtocol, SttSection};
use crate::paths::Paths;
use crate::secrets::{KeyStore, Secret, SecretRef, resolve};

/// A longer recording is written down in parts of about this much, cut at a pause: ten minutes,
/// which every server takes in one upload.
const SEGMENT_BYTES: usize = 600 * BYTES_PER_SECOND;
/// Where the search for a pause to cut at begins.
const SEGMENT_PAUSE_FROM: usize = SEGMENT_BYTES - 30 * BYTES_PER_SECOND;
/// Less than a quarter second is a slip of the finger, not speech.
const MIN_BYTES: usize = BYTES_PER_SECOND / 4;

#[derive(Debug, Clone, thiserror::Error)]
#[error("{detail}")]
pub struct SttError {
    pub code: &'static str,
    /// For the player.
    pub message: &'static str,
    /// For the log.
    pub detail: String,
    /// Worth another try.
    transient: bool,
}

const FAILED: &str = "What you said could not be written down. The bridge's log says why.";

impl SttError {
    fn transient(detail: impl Into<String>) -> Self {
        Self {
            code: "stt_failed",
            message: FAILED,
            detail: detail.into(),
            transient: true,
        }
    }

    fn fatal(detail: impl Into<String>) -> Self {
        Self {
            transient: false,
            ..Self::transient(detail)
        }
    }

    fn timeout() -> Self {
        Self {
            code: "stt_timeout",
            message: "Writing down what you said took too long.",
            detail: "no answer in time".into(),
            transient: true,
        }
    }
}

/// How long things are waited for.
#[derive(Debug, Clone, Copy)]
pub struct Timing {
    /// Between two looks at a recording for a partial, on a batch server.
    pub partial_interval: Duration,
    /// Before the second try; doubled up to two seconds.
    pub backoff: Duration,
    /// One request, beside the length of its recording.
    pub attempt: Duration,
    /// All tries after the recording ended, beside its length: a FluidVoice that is busy with
    /// a dictation of its own is waited for.
    pub retry: Duration,
    /// How long a Deepgram server may be silent after `Finalize` before it is asked to close.
    pub flush: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            partial_interval: Duration::from_millis(500),
            backoff: Duration::from_millis(250),
            attempt: Duration::from_secs(60),
            retry: Duration::from_secs(120),
            flush: Duration::from_secs(3),
        }
    }
}

impl Timing {
    fn attempt_for(&self, bytes: usize) -> Duration {
        self.attempt + Duration::from_secs_f64(seconds(bytes))
    }

    fn retry_for(&self, bytes: usize) -> Duration {
        self.retry + Duration::from_secs_f64(seconds(bytes))
    }
}

#[derive(Debug)]
struct Settings {
    protocol: SttProtocol,
    url: String,
    command: Vec<String>,
    secret: Option<Secret>,
    model: Option<String>,
    language: Option<String>,
    dialect: RealtimeDialect,
    /// What the backend is sent.
    sample_rate: u32,
    partials: bool,
}

/// The one way to the configured backend.
pub struct SttRouter {
    settings: Settings,
    http: reqwest::Client,
    /// A batch backend is given one recording at a time: FluidVoice refuses a second one, and
    /// a speech model takes all the processor it can get.
    upstream: Semaphore,
    timing: Timing,
}

fn is_local(url: &str) -> bool {
    url::Url::parse(url).is_ok_and(|u| {
        u.host_str()
            .is_some_and(|h| ["127.0.0.1", "localhost", "[::1]"].contains(&h))
    })
}

impl SttRouter {
    pub fn new(
        section: &SttSection,
        paths: &Paths,
        keys: &dyn KeyStore,
    ) -> Result<Arc<Self>, String> {
        Self::with_timing(section, paths, keys, Timing::default())
    }

    pub fn with_timing(
        section: &SttSection,
        paths: &Paths,
        keys: &dyn KeyStore,
        timing: Timing,
    ) -> Result<Arc<Self>, String> {
        let secret = match &section.secret_ref {
            Some(reference) => {
                let reference: SecretRef = reference.parse()?;
                Some(resolve(&reference, paths, keys).map_err(|e| format!("stt.secret_ref: {e}"))?)
            }
            None => None,
        };
        let url = section.url.clone().unwrap_or_default();
        let command = match &section.cmd {
            Some(cmd) => split_command_line(cmd).map_err(|e| format!("stt.cmd: {e}"))?,
            None => Vec::new(),
        };
        let openai_cloud =
            url::Url::parse(&url).is_ok_and(|u| u.host_str() == Some("api.openai.com"));
        let settings = Settings {
            protocol: section.protocol,
            sample_rate: section
                .sample_rate
                .unwrap_or(if openai_cloud { 24_000 } else { 16_000 }),
            partials: section.protocol == SttProtocol::OpenaiBatch
                && section.partials.unwrap_or_else(|| is_local(&url)),
            url,
            command,
            secret,
            model: section.model.clone(),
            language: section.language.clone(),
            dialect: section.dialect,
        };
        // Neither the recording nor the key goes anywhere the player did not name.
        let http = crate::http_client()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| format!("cannot set up HTTP: {e}"))?;
        Ok(Arc::new(Self {
            settings,
            http,
            upstream: Semaphore::new(1),
            timing,
        }))
    }

    /// What an endpoint's `GET /info` says of it.
    pub fn described(&self) -> SttInfo {
        SttInfo {
            protocol: self.settings.protocol.name().into(),
            streaming: match self.settings.protocol {
                SttProtocol::OpenaiBatch => self.settings.partials,
                SttProtocol::Cmd => false,
                _ => true,
            },
            model: self.settings.model.clone(),
        }
    }

    /// For the terminal: where the player's voice goes.
    pub fn about(&self) -> String {
        match self.settings.protocol {
            SttProtocol::Cmd => format!(
                "Speech is written down by \"{}\" on this computer.",
                self.settings.command.first().map_or("", String::as_str)
            ),
            protocol => {
                let origin = url::Url::parse(&self.settings.url).map_or_else(
                    |_| self.settings.url.clone(),
                    |u| {
                        let port = u.port().map(|p| format!(":{p}")).unwrap_or_default();
                        format!("{}://{}{port}", u.scheme(), u.host_str().unwrap_or(""))
                    },
                );
                format!(
                    "Speech is sent to {origin} ({}) to be written down.",
                    protocol.name()
                )
            }
        }
    }

    /// Serves one client: recordings in, text out, until the input ends.
    pub async fn session(
        self: Arc<Self>,
        language: Option<String>,
        mut input: mpsc::UnboundedReceiver<Input>,
        output: mpsc::Sender<ListenEvent>,
    ) {
        let language = language.or_else(|| self.settings.language.clone());
        let mut session = Session {
            router: self,
            language,
            jobs: VecDeque::new(),
            before: 0,
        };
        let mut closing = false;
        loop {
            let waiting = session.jobs.front().is_some_and(|job| !job.failed);
            if closing && !waiting {
                break;
            }
            let event = tokio::select! {
                got = input.recv(), if !closing => match got {
                    None => break,
                    Some(Input::Audio(pcm)) => {
                        session.audio(&pcm);
                        None
                    }
                    Some(Input::Finalize) => (!session.finalize()).then(|| {
                        ListenEvent::transcript("", true, true, true)
                    }),
                    Some(Input::Close) => {
                        closing = true;
                        session.finalize();
                        None
                    }
                },
                out = next(&mut session.jobs), if waiting => session.answer(out),
            };
            if let Some(event) = event
                && output.send(event).await.is_err()
            {
                break;
            }
        }
    }

    /// Writes one recording down, partials and parts going to `sink` on the way.
    async fn drive(
        &self,
        utterance: &Arc<Utterance>,
        language: Option<&str>,
        sink: &Sink,
    ) -> Result<String, SttError> {
        match self.settings.protocol {
            SttProtocol::OpenaiBatch | SttProtocol::Cmd => {
                batch::run(self, utterance, language, sink).await
            }
            _ => self.streamed(utterance, language, sink).await,
        }
    }

    /// A streaming backend that fails is connected to again and given the recording from its
    /// start: nothing is lost, and the client sees only newer partials.
    async fn streamed(
        &self,
        utterance: &Arc<Utterance>,
        language: Option<&str>,
        sink: &Sink,
    ) -> Result<String, SttError> {
        let mut backoff = self.timing.backoff;
        let mut deadline = None;
        loop {
            let attempt = match self.settings.protocol {
                SttProtocol::Deepgram => deepgram::attempt(self, utterance, language, sink).await,
                SttProtocol::OpenaiRealtime => {
                    realtime::attempt(self, utterance, language, sink).await
                }
                _ => wyoming::attempt(self, utterance, language, sink).await,
            };
            let error = match attempt {
                Ok(text) => return Ok(text),
                Err(error) => error,
            };
            // Once a part has been given out, a second try would give it out twice.
            if !error.transient || sink.committed() {
                return Err(error);
            }
            if utterance.done() {
                let window = self.timing.retry_for(utterance.len());
                if Instant::now() >= *deadline.get_or_insert_with(|| Instant::now() + window) {
                    return Err(error);
                }
            }
            tracing::warn!("speech: {error}; trying again");
            tokio::time::sleep(backoff).await;
            backoff = (backoff * 2).min(Duration::from_secs(2));
        }
    }

    fn job(self: &Arc<Self>, utterance: Arc<Utterance>, language: Option<String>) -> Job {
        let (tx, out) = mpsc::unbounded_channel();
        let sink = Sink {
            tx,
            committed: AtomicBool::new(false),
        };
        let router = self.clone();
        let task = tokio::spawn({
            let utterance = utterance.clone();
            async move {
                let result = router.drive(&utterance, language.as_deref(), &sink).await;
                let _ = sink.tx.send(Out::Done(result));
            }
        });
        Job {
            utterance,
            out,
            _task: AbortOnDropHandle::new(task),
            asked: false,
            failed: false,
        }
    }
}

/// What a client sends.
#[derive(Debug)]
pub enum Input {
    /// PCM16 little-endian mono at 16 kHz.
    Audio(Vec<u8>),
    Finalize,
    /// Write down what there is, then stop.
    Close,
}

enum Out {
    Partial(String),
    /// A part of the recording that will not change any more.
    Segment(String),
    /// The rest of it.
    Done(Result<String, SttError>),
}

struct Sink {
    tx: mpsc::UnboundedSender<Out>,
    committed: AtomicBool,
}

impl Sink {
    fn partial(&self, text: String) {
        let _ = self.tx.send(Out::Partial(text));
    }

    fn segment(&self, text: String) {
        self.committed.store(true, Ordering::Relaxed);
        let _ = self.tx.send(Out::Segment(text));
    }

    fn committed(&self) -> bool {
        self.committed.load(Ordering::Relaxed)
    }
}

/// One recording being written down.
struct Job {
    utterance: Arc<Utterance>,
    out: mpsc::UnboundedReceiver<Out>,
    _task: AbortOnDropHandle<()>,
    /// The client's `Finalize` ended it, so its result says `from_finalize`.
    asked: bool,
    /// Kept for another try.
    failed: bool,
}

async fn next(jobs: &mut VecDeque<Job>) -> Out {
    let out = match jobs.front_mut() {
        Some(job) => job.out.recv().await,
        None => None,
    };
    // A driver sends `Done` before it ends; this is for one that panicked.
    out.unwrap_or_else(|| Out::Done(Err(SttError::fatal("the speech task ended early"))))
}

struct Session {
    router: Arc<SttRouter>,
    language: Option<String>,
    /// Recordings in the order they were made; the first is the one being answered.
    jobs: VecDeque<Job>,
    /// Bytes of the recordings already answered, for `start`.
    before: usize,
}

impl Session {
    fn audio(&mut self, pcm: &[u8]) {
        match self.jobs.back().filter(|job| !job.utterance.done()) {
            Some(job) => job.utterance.push(pcm),
            None => {
                let utterance = Utterance::new();
                utterance.push(pcm);
                let job = self.router.job(utterance, self.language.clone());
                self.jobs.push_back(job);
            }
        }
        if let Some(job) = self.jobs.back() {
            let len = job.utterance.len();
            let tail = || {
                job.utterance
                    .slice(len.saturating_sub(BYTES_PER_SECOND), len)
            };
            if len >= SEGMENT_BYTES || (len >= SEGMENT_PAUSE_FROM && ends_in_pause(&tail())) {
                job.utterance.finish();
            }
        }
    }

    /// False when there is nothing to write down.
    fn finalize(&mut self) -> bool {
        // One that failed is tried again.
        if let Some(job) = self.jobs.front_mut()
            && job.failed
        {
            let asked = job.asked;
            let utterance = job.utterance.clone();
            *job = self.router.job(utterance, self.language.clone());
            job.asked = asked;
        }
        let Some(job) = self.jobs.back_mut() else {
            return false;
        };
        job.asked = true;
        job.utterance.finish();
        true
    }

    fn answer(&mut self, out: Out) -> Option<ListenEvent> {
        let start = seconds(self.before);
        let job = self.jobs.front_mut()?;
        let mut event = match out {
            Out::Partial(text) => {
                ListenEvent::transcript(clean_transcript(&text), false, false, false)
            }
            Out::Segment(text) => {
                ListenEvent::transcript(clean_transcript(&text), true, false, false)
            }
            Out::Done(Ok(text)) => {
                let length = job.utterance.len();
                let asked = job.asked;
                self.jobs.pop_front();
                self.before += length;
                let mut event = ListenEvent::transcript(clean_transcript(&text), true, true, asked);
                if let ListenEvent::Results { duration, .. } = &mut event {
                    *duration = seconds(length);
                }
                event
            }
            Out::Done(Err(error)) => {
                tracing::warn!("speech could not be written down: {error}");
                job.failed = true;
                return Some(ListenEvent::Error {
                    code: error.code.into(),
                    message: error.message.into(),
                });
            }
        };
        if let ListenEvent::Results { start: at, .. } = &mut event {
            *at = start;
        }
        Some(event)
    }
}
