//! The page's pointer, keyboard, touch and gamepad input, passed to the sidecar of a source that
//! may be controlled.

use anyhow::Result;
use vr_lobby_minimal_bridge_proto as wire;
use vr_lobby_proto::ipc::DaemonToSidecar;

use super::source::Source;
use super::stream::Live;
use super::{Forwarder, Inner};
use crate::video::{input, refused};

impl Forwarder {
    /// The source, if its configuration lets the page use it.
    fn controlled<'a>(inner: &'a mut Inner, id: &str) -> Result<&'a mut Source> {
        let source = inner.source(id)?;
        if !source.config.control {
            return Err(refused(
                "denied",
                format!("video source \"{id}\" is to be seen only (control = false)"),
            ));
        }
        Ok(source)
    }

    /// Hands input to the source's sidecar, where `takes` says its computer takes that kind. A
    /// computer that does not, or a stream that is just ending, is nothing to complain about.
    fn input(
        &self,
        id: &str,
        takes: fn(&Live) -> bool,
        messages: impl IntoIterator<Item = DaemonToSidecar>,
    ) -> Result<()> {
        let mut inner = self.lock();
        let source = Self::controlled(&mut inner, id)?;
        if source.takes().is_some_and(|live| takes(&live)) {
            for message in messages {
                source.send_input(message);
            }
        }
        Ok(())
    }

    pub fn pointer(&self, id: &str, used: wire::PointerInput) -> Result<()> {
        let messages = input::pointer(used).into_iter();
        let messages = messages.map(DaemonToSidecar::Pointer);
        self.input(id, |live| live.pointer, messages)
    }

    pub fn keyboard(&self, id: &str, used: wire::KeyboardInput) -> Result<()> {
        let message = input::keyboard(used).map(DaemonToSidecar::Keyboard);
        self.input(id, |live| live.keyboard, message)
    }

    pub fn touch(&self, id: &str, used: wire::TouchInput) -> Result<()> {
        let message = input::touch(used).map(DaemonToSidecar::Touch);
        self.input(id, |live| live.touch, message)
    }

    pub fn gamepad(&self, id: &str, used: wire::GamepadInput) -> Result<()> {
        let message = input::gamepad(used).map(DaemonToSidecar::Gamepad);
        self.input(id, |live| live.gamepad, message)
    }
}
