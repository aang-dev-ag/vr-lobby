//! Who watches a source: the page over WebRTC, and viewers of its WebCodecs socket. The stream
//! ends with the last of them.

use std::sync::Weak;

use anyhow::Result;
use vr_lobby_minimal_bridge_proto::BridgeFrame;

use super::{Forwarder, Inner, Subscription};
use crate::contracts::Refusal;
use crate::video::peer::{self, Peer};
use crate::video::refused;
use crate::video::sidecar::StreamParams;

impl Forwarder {
    /// Ends the sidecar of a source that nobody watches any more, and says so. False if it stays
    /// as it is.
    fn release(inner: &mut Inner, id: &str) -> bool {
        let halted = inner
            .sources
            .get_mut(id)
            .is_some_and(|s| s.peer.is_none() && s.sockets == 0 && s.halt());
        if halted {
            inner.say_state(id);
        }
        halted
    }

    /// The page wants to watch: it is sent an offer.
    pub fn start(&self, id: &str, params: StreamParams) -> Result<()> {
        params
            .validate()
            .map_err(|e| refused("invalid", format!("{e:#}")))?;
        let mut inner = self.lock();
        let stream = self.join(&mut inner, id, params)?;
        inner.serial += 1;
        let serial = inner.serial;
        let source = inner.source(id)?;
        source.drop_peer();
        source.peer = Some((serial, None));
        let (me, id) = (self.me.clone(), id.to_owned());
        tokio::spawn(async move {
            let ended = {
                let (me, id) = (me.clone(), id.clone());
                move |why: String| {
                    if let Some(me) = me.upgrade() {
                        tracing::info!("video source {id}: {why}");
                        Self::peer_ended(&mut me.lock(), &id, serial);
                    }
                }
            };
            let made = peer::offer(stream, ended).await;
            if let Some(me) = me.upgrade() {
                me.offered(&id, serial, made);
            }
        });
        Ok(())
    }

    fn offered(&self, id: &str, serial: u64, made: Result<(String, Peer)>) {
        let mut inner = self.lock();
        // Stopped or asked anew meanwhile: the peer that was made is dropped.
        let Some(slot) = inner
            .sources
            .get_mut(id)
            .and_then(|s| s.peer.as_mut())
            .filter(|p| p.0 == serial)
        else {
            return;
        };
        match made {
            Ok((sdp, peer)) => {
                slot.1 = Some(peer);
                inner.say(BridgeFrame::VideoOffer {
                    source_id: id.to_owned(),
                    sdp,
                });
                // A page that joined a running stream is told its state too.
                inner.say_state(id);
            }
            Err(error) => {
                let message = format!("video source {id}: {error:#}");
                inner.say(Refusal::new("failed", message).frame(None));
                Self::peer_ended(&mut inner, id, serial);
            }
        }
    }

    fn peer_ended(inner: &mut Inner, id: &str, serial: u64) {
        if let Some(source) = inner.sources.get_mut(id)
            && source.peer.as_ref().is_some_and(|p| p.0 == serial)
        {
            source.drop_peer();
            Self::release(inner, id);
        }
    }

    pub fn answer(&self, id: &str, sdp: String) -> Result<()> {
        let mut inner = self.lock();
        let peer = inner.source(id)?.peer.as_mut().and_then(|p| p.1.as_mut());
        if peer.is_some_and(|p| p.answer(sdp)) {
            Ok(())
        } else {
            Err(refused(
                "invalid",
                format!("there is no offer to answer for \"{id}\""),
            ))
        }
    }

    pub fn keyframe(&self, id: &str) -> Result<()> {
        if let Some(stream) = &self.lock().source(id)?.stream {
            let _ = stream.keyframes.try_send(());
        }
        Ok(())
    }

    /// The page stops watching. Sockets of its own that are still open keep the stream.
    pub fn stop(&self, id: &str) -> Result<()> {
        let mut inner = self.lock();
        inner.source(id)?.drop_peer();
        if !Self::release(&mut inner, id) {
            // Told even if nothing changed.
            inner.say_state(id);
        }
        Ok(())
    }

    /// For a viewer of the WebCodecs socket, of a stream the page has started, until the returned
    /// guard is dropped.
    pub fn watch(&self, id: &str) -> Result<(Subscription, Watching)> {
        let mut inner = self.lock();
        let source = inner.source(id)?;
        let Some(stream) = &source.stream else {
            return Err(refused(
                "invalid",
                format!("video source \"{id}\" is not started"),
            ));
        };
        let subscription = stream.subscribe();
        source.sockets += 1;
        let watching = Watching {
            forwarder: self.me.clone(),
            id: id.to_owned(),
        };
        Ok((subscription, watching))
    }
}

pub struct Watching {
    forwarder: Weak<Forwarder>,
    id: String,
}

impl Drop for Watching {
    fn drop(&mut self) {
        if let Some(forwarder) = self.forwarder.upgrade() {
            let mut inner = forwarder.lock();
            if let Some(source) = inner.sources.get_mut(&self.id) {
                source.sockets = source.sockets.saturating_sub(1);
                Forwarder::release(&mut inner, &self.id);
            }
        }
    }
}
