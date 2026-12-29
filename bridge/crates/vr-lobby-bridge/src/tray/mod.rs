//! `vr-lobby-bridge tray`: the bridge with an icon in the tray or menu bar. The bridge and every
//! action run in a [`controller::Controller`] on a runtime of their own; the main thread only
//! draws what it is told and passes clicks on, as the systems want their interface there.

pub mod controller;
mod shell;

use std::sync::mpsc;
use std::time::Duration;

use anyhow::{Context, Result};

use crate::config::Role;
use crate::instance::{self, Instance, Signal};
use crate::paths::Paths;
use controller::{Command, Controller, Desktop, System};

/// What the controller tells the interface.
#[derive(Debug)]
pub enum Ui {
    Show(Box<controller::View>),
    Exit,
}

/// How long a restarted tray waits for the one before it to end.
const REPLACE_WAIT: Duration = Duration::from_secs(20);

/// Runs the tray until it is quit. Must be called on the main thread.
pub fn run(paths: Paths, role: Option<Role>, replace: bool) -> Result<()> {
    let wait = if replace {
        REPLACE_WAIT
    } else {
        Duration::ZERO
    };
    let Some(instance) = Instance::acquire(&paths.dir, wait).context("the tray's lock")? else {
        instance::send(&paths.dir, Signal::Show)?;
        println!("the tray runs already");
        return Ok(());
    };
    let _logs = crate::logging::init_service(&paths);
    crate::update::clean_up();

    let (commands, inbox) = tokio::sync::mpsc::unbounded_channel::<Command>();
    let (ui, views) = mpsc::channel::<Ui>();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let desktop: Box<dyn Desktop> = Box::new(System);
    let controller = Controller::new(paths, role, desktop, commands.clone());
    let running = runtime.spawn(controller.run(inbox, ui, instance));
    let shown = shell::run(commands.clone(), views);
    // The interface is gone, by Quit or because it could not be shown.
    let _ = commands.send(Command::Quit);
    let _ = runtime.block_on(running);
    runtime.shutdown_background();
    shown
}
