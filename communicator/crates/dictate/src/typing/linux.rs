use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use wayland_client::globals::{registry_queue_init, GlobalListContents};
use wayland_client::protocol::{wl_registry::WlRegistry, wl_seat::WlSeat};
use wayland_client::{Connection, Dispatch, EventQueue, QueueHandle};

#[allow(clippy::all, non_upper_case_globals, non_camel_case_types, unused_imports, dead_code)]
mod protocol {
    use wayland_client;
    use wayland_client::protocol::*;

    pub mod __interfaces {
        use wayland_client::protocol::__interfaces::*;
        wayland_scanner::generate_interfaces!("protocol/gamescope-input-method.xml");
    }
    use self::__interfaces::*;
    wayland_scanner::generate_client_code!("protocol/gamescope-input-method.xml");
}

use protocol::gamescope_input_method::{Action, Event, GamescopeInputMethod};
use protocol::gamescope_input_method_manager::GamescopeInputMethodManager;

/// Between two pieces, so the app keeps up.
const PACE: Duration = Duration::from_millis(30);
/// Before the input method is let go of; dropped at once, the last piece can go with it.
const SETTLE: Duration = Duration::from_millis(150);

#[derive(Default)]
struct State {
    serial: Option<u32>,
    unavailable: bool,
}

impl Dispatch<GamescopeInputMethod, ()> for State {
    fn event(state: &mut Self, _: &GamescopeInputMethod, event: Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {
        match event {
            Event::Done { serial } => state.serial = Some(serial),
            Event::Unavailable => state.unavailable = true,
        }
    }
}

impl Dispatch<WlRegistry, GlobalListContents> for State {
    fn event(
        _: &mut Self,
        _: &WlRegistry,
        _: <WlRegistry as wayland_client::Proxy>::Event,
        _: &GlobalListContents,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}

wayland_client::delegate_noop!(State: ignore WlSeat);
wayland_client::delegate_noop!(State: GamescopeInputMethodManager);

fn socket() -> PathBuf {
    let name = std::env::var_os("GAMESCOPE_WAYLAND_DISPLAY").unwrap_or_else(|| "gamescope-0".into());
    let runtime = std::env::var_os("XDG_RUNTIME_DIR").unwrap_or_else(|| "/run/user/1000".into());
    PathBuf::from(runtime).join(name)
}

fn roundtrip(queue: &mut EventQueue<State>, state: &mut State) -> Result<()> {
    queue.roundtrip(state).context("talking to Gamescope")?;
    if state.unavailable {
        bail!("Gamescope's input method is taken (close the Steam keyboard)");
    }
    Ok(())
}

pub(super) fn deliver(pieces: &[String], enter: bool) -> Result<()> {
    let stream = UnixStream::connect(socket()).context("no Gamescope here")?;
    // A compositor that hangs must not hang the caller for ever.
    stream.set_read_timeout(Some(Duration::from_secs(3)))?;
    let connection = Connection::from_socket(stream).context("connecting to Gamescope")?;
    let (globals, mut queue) = registry_queue_init::<State>(&connection).context("asking Gamescope what it has")?;
    let handle = queue.handle();
    let seat: WlSeat = globals.bind(&handle, 1..=7, ()).context("Gamescope has no seat")?;
    let manager: GamescopeInputMethodManager =
        globals.bind(&handle, 2..=3, ()).context("Gamescope has no input method")?;
    let method = manager.create_input_method(&seat, &handle, ());
    let mut state = State::default();
    roundtrip(&mut queue, &mut state)?;
    let commit = |queue: &mut EventQueue<State>, state: &mut State| {
        let serial = state.serial.context("Gamescope's input method is not ready")?;
        method.commit(serial);
        roundtrip(queue, state)?;
        std::thread::sleep(PACE);
        Ok::<(), anyhow::Error>(())
    };
    for piece in pieces {
        method.set_string(piece.clone());
        commit(&mut queue, &mut state)?;
    }
    if enter {
        method.set_action(Action::Submit);
        commit(&mut queue, &mut state)?;
    }
    std::thread::sleep(SETTLE);
    method.destroy();
    manager.destroy();
    roundtrip(&mut queue, &mut state)
}
