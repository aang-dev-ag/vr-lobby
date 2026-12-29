//! The opt-in `web_fetch`, `file_read` and `open_url`. Wave 1, R4.
//!
//! Each is off unless configured. A refused frame is answered with `error`; one that was tried and
//! failed, with its own result frame.

mod file_read;
pub mod open_url;
pub mod web_fetch;

use std::sync::{Arc, Mutex};

use anyhow::{Context, anyhow};
use tokio::sync::Semaphore;
use url::Url;
use vr_lobby_minimal_bridge_proto::{BridgeFrame, PageFrame};

use crate::contracts::{BridgeState, FeatureSeam, FrameSink, PageSession, Refusal, locked};

const MAX_URL_BYTES: usize = 8 * 1024;

/// An `http` or `https` address with a host, as it is handed on: normalized, so that it starts
/// with its scheme.
pub fn web_url(text: &str) -> Option<Url> {
    if text.len() > MAX_URL_BYTES || text.chars().any(char::is_control) {
        return None;
    }
    let url = Url::parse(text).ok()?;
    (matches!(url.scheme(), "http" | "https") && url.has_host()).then_some(url)
}

/// Fetches and file reads at one time.
const MAX_AT_ONCE: usize = 4;

fn disabled() -> Refusal {
    Refusal::new("disabled", "this feature is not enabled")
}

pub struct OptionalFeature {
    pub state: BridgeState,
    session: Mutex<Option<PageSession>>,
    slots: Arc<Semaphore>,
}

impl OptionalFeature {
    pub fn new(state: BridgeState) -> Self {
        Self {
            state,
            session: Mutex::new(None),
            slots: Arc::new(Semaphore::new(MAX_AT_ONCE)),
        }
    }

    fn end_session(&self, next: Option<PageSession>) {
        if let Some(previous) = std::mem::replace(&mut *locked(&self.session), next) {
            previous.cancel.cancel();
        }
    }

    /// Refuses a feature that is off, or a request when all slots are taken.
    fn start(
        &self,
        session: PageSession,
        req_id: u32,
        enabled: bool,
        work: impl Future<Output = BridgeFrame> + Send + 'static,
    ) {
        if !enabled {
            return session.refuse(req_id, disabled());
        }
        let Ok(permit) = self.slots.clone().try_acquire_owned() else {
            return session.refuse(req_id, Refusal::new("limit", "too many requests at once"));
        };
        tokio::spawn(async move {
            let _permit = permit;
            tokio::select! {
                () = session.cancel.cancelled() => {}
                frame = work => session.send(frame),
            }
        });
    }
}

impl FeatureSeam for OptionalFeature {
    fn page_connected(&self, sink: FrameSink) {
        self.end_session(Some(PageSession::new(sink)));
    }

    fn page_frame(&self, frame: PageFrame) -> anyhow::Result<()> {
        let session = locked(&self.session)
            .clone()
            .context("no page is connected")?;
        let features = &self.state.config.features;
        match frame {
            PageFrame::WebFetch { req_id, url } => {
                let enabled = features.web_fetch.enabled;
                self.start(session, req_id, enabled, web_fetch::answer(req_id, url));
            }
            PageFrame::FsRead { req_id, path } => {
                let enabled = features.file_read.enabled;
                let roots = features.file_read.roots.clone();
                let work = file_read::answer(req_id, path, roots);
                self.start(session, req_id, enabled, work);
            }
            PageFrame::UrlOpen { req_id, url } => {
                if !features.open_url.enabled {
                    session.refuse(req_id, disabled());
                } else {
                    match open_url::open(&url, &self.state.secrets.env_secret_names()) {
                        Ok(()) => session.send(BridgeFrame::UrlOpened { req_id }),
                        Err(refusal) => session.refuse(req_id, refusal),
                    }
                }
            }
            _ => return Err(anyhow!("not a frame of the optional features")),
        }
        Ok(())
    }

    fn page_disconnected(&self) {
        self.end_session(None);
    }
}
