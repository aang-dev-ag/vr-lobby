//! One sidecar per source that the page watches, its pictures and sound handed to whoever watches,
//! without transcoding, and the page's input handed to the sidecar.

mod control;
mod source;
mod stream;
mod viewers;

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, MutexGuard, Weak};

use anyhow::Result;
use tokio::sync::mpsc;
use vr_lobby_minimal_bridge_proto::BridgeFrame;

use super::{launch, refused, sidecar};
use crate::contracts::{BridgeState, locked};
use source::Source;
pub use stream::Subscription;

#[derive(Default)]
struct Inner {
    sources: BTreeMap<String, Source>,
    serial: u64,
    /// The frames for the page that is connected.
    page: Option<mpsc::UnboundedSender<BridgeFrame>>,
}

impl Inner {
    fn say(&self, frame: BridgeFrame) {
        if let Some(page) = &self.page {
            let _ = page.send(frame);
        }
    }

    fn say_state(&self, id: &str) {
        if let Some(source) = self.sources.get(id) {
            self.say(source.described());
        }
    }

    fn source(&mut self, id: &str) -> Result<&mut Source> {
        self.sources
            .get_mut(id)
            .ok_or_else(|| refused("unknown_id", format!("there is no video source \"{id}\"")))
    }

    /// The source, if it still runs the stream `serial`.
    fn running(&mut self, id: &str, serial: u64) -> Option<&mut Source> {
        self.sources
            .get_mut(id)
            .filter(|s| s.stream.as_ref().is_some_and(|s| s.serial == serial))
    }
}

pub(super) struct Forwarder {
    state: BridgeState,
    inner: Mutex<Inner>,
    me: Weak<Forwarder>,
}

impl Forwarder {
    pub fn new(state: BridgeState) -> Arc<Self> {
        let video = &state.config.features.video;
        let sources = video
            .sources
            .iter()
            .filter(|_| video.enabled)
            .map(|config| (config.id.clone(), Source::new(config.clone())))
            .collect();
        Arc::new_cyclic(|me| Self {
            state,
            inner: Mutex::new(Inner {
                sources,
                ..Inner::default()
            }),
            me: me.clone(),
        })
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        locked(&self.inner)
    }

    pub fn connected(&self, page: mpsc::UnboundedSender<BridgeFrame>) {
        self.disconnected();
        self.lock().page = Some(page);
    }

    /// The page is gone: every stream ends.
    pub fn disconnected(&self) {
        let mut inner = self.lock();
        inner.page = None;
        for source in inner.sources.values_mut() {
            source.halt();
        }
    }

    /// Asks the source's computer which programs it offers; answered with `video.apps_result`.
    pub fn apps(&self, req_id: u32, id: &str) -> Result<()> {
        let mut inner = self.lock();
        let host = inner.source(id)?.config.host.clone();
        let launch = launch(&self.state, &host)?;
        let page = inner.page.clone();
        tokio::spawn(async move {
            let (ok, apps, error) = match sidecar::apps(&launch).await {
                Ok(apps) => (true, Some(apps), None),
                Err(error) => (false, None, Some(format!("{error:#}"))),
            };
            if let Some(page) = page {
                let _ = page.send(BridgeFrame::VideoAppsResult {
                    req_id,
                    ok,
                    apps,
                    error,
                });
            }
        });
        Ok(())
    }
}
