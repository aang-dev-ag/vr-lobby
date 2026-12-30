//! The icon and its menu, on each system's own event loop, with no window toolkit.

use std::sync::mpsc::{Receiver, channel};
use std::time::Duration;

use anyhow::{Context, Result};
use muda::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tray_icon::{Icon, TrayIcon, TrayIconBuilder};

use crate::tray::{CONFIG, LOG, Next, QUIT, RESTART, Tray, UPDATE, View};

/// How long the loop may sleep before it looks for news.
const POLL: Duration = Duration::from_millis(200);
const ICON_SIZE: u32 = 32;

/// A headset seen from the front: green while the bridge runs, red when it does not.
fn pixels(running: bool) -> Vec<u8> {
    let [r, g, b] = if running {
        [70, 190, 110]
    } else {
        [225, 75, 75]
    };
    let size = ICON_SIZE as i32;
    let inside = |x: i32, y: i32| {
        let (left, right, top, bottom, radius) = (1, size - 2, 7, size - 8, 8);
        let nx = x.clamp(left + radius, right - radius);
        let ny = y.clamp(top + radius, bottom - radius);
        let nose = y > bottom - 6 && (x - size / 2).abs() < (y - (bottom - 6));
        x >= left
            && x <= right
            && y >= top
            && y <= bottom
            && (x - nx).pow(2) + (y - ny).pow(2) <= radius * radius
            && !nose
    };
    let lens = |x: i32, y: i32| {
        [size * 5 / 16, size * 11 / 16]
            .iter()
            .any(|cx| (x - cx).pow(2) + (y - size / 2 + 1).pow(2) <= 16)
    };
    let mut data = Vec::with_capacity((ICON_SIZE * ICON_SIZE * 4) as usize);
    for y in 0..size {
        for x in 0..size {
            let pixel = match (inside(x, y), lens(x, y)) {
                (false, _) => [0, 0, 0, 0],
                (true, true) => [30, 32, 40, 255],
                (true, false) => [r, g, b, 255],
            };
            data.extend_from_slice(&pixel);
        }
    }
    data
}

fn icon(running: bool) -> Result<Icon> {
    Icon::from_rgba(pixels(running), ICON_SIZE, ICON_SIZE).context("the icon")
}

fn menu(view: &View) -> Result<Menu> {
    let menu = Menu::new();
    let item = |id: &str, text: &str, enabled| MenuItem::with_id(id, text, enabled, None);
    menu.append(&item("status", &view.status, false))?;
    if let Some(note) = &view.note {
        menu.append(&item("note", note, false))?;
    }
    menu.append(&PredefinedMenuItem::separator())?;
    menu.append(&item(RESTART, "Restart Bridge", !view.updating))?;
    let update = if view.updating {
        "Updating…"
    } else {
        "Update Now"
    };
    menu.append(&item(UPDATE, update, !view.updating))?;
    menu.append(&PredefinedMenuItem::separator())?;
    menu.append(&item(CONFIG, "Open Config File", true))?;
    menu.append(&item(LOG, "Open Log", true))?;
    menu.append(&PredefinedMenuItem::separator())?;
    menu.append(&item(QUIT, "Quit", true))?;
    Ok(menu)
}

/// The icon on screen, what it shows and the clicks on it.
struct Face {
    tray: Tray,
    clicks: Receiver<String>,
    shown: Option<(TrayIcon, View)>,
}

impl Face {
    fn new(tray: Tray) -> Self {
        let (clicked, clicks) = channel();
        MenuEvent::set_event_handler(Some(std::sync::Arc::new(move |event: MenuEvent| {
            let _ = clicked.send(event.id.0);
        })));
        Self {
            tray,
            clicks,
            shown: None,
        }
    }

    fn show(&mut self) -> Result<()> {
        let view = self.tray.view();
        let tooltip = format!("VR lobby bridge\n{}", view.status);
        match &mut self.shown {
            None => {
                let shown = TrayIconBuilder::new()
                    .with_id("vr-lobby-minimal-bridge")
                    .with_menu(Box::new(menu(&view)?))
                    .with_tooltip(tooltip)
                    .with_icon(icon(view.running)?)
                    .build()
                    .context("the tray icon")?;
                self.shown = Some((shown, view));
            }
            Some((shown, before)) if *before != view => {
                shown.set_menu(Some(Box::new(menu(&view)?)));
                shown.set_tooltip(Some(tooltip))?;
                if before.running != view.running {
                    shown.set_icon(Some(icon(view.running)?))?;
                }
                *before = view;
            }
            Some(_) => {}
        }
        Ok(())
    }

    /// One turn of the loop: clicks, news and the face.
    fn turn(&mut self) -> Result<Next> {
        let mut next = self.tray.poll();
        while next == Next::Continue
            && let Ok(id) = self.clicks.try_recv()
        {
            next = self.tray.click(&id);
        }
        if next == Next::Continue {
            self.show()?;
        }
        Ok(next)
    }

    /// Stops the bridge. True when the tray is to be started again.
    fn end(mut self, next: Next) -> bool {
        self.tray.stop();
        next == Next::Restart
    }
}

#[cfg(target_os = "macos")]
pub fn run(tray: Tray) -> Result<bool> {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSApplication, NSApplicationActivationPolicy, NSEventMask};
    use objc2_foundation::{NSDate, NSDefaultRunLoopMode};

    let main = MainThreadMarker::new().context("not on the main thread")?;
    let app = NSApplication::sharedApplication(main);
    // In the menu bar only: no Dock icon and no menu of its own.
    app.setActivationPolicy(NSApplicationActivationPolicy::Accessory);
    app.finishLaunching();
    let mut face = Face::new(tray);
    loop {
        let next = face.turn()?;
        if next != Next::Continue {
            return Ok(face.end(next));
        }
        let until = NSDate::dateWithTimeIntervalSinceNow(POLL.as_secs_f64());
        // SAFETY: the mode is a constant of the system.
        let mode = unsafe { NSDefaultRunLoopMode };
        if let Some(event) = app.nextEventMatchingMask_untilDate_inMode_dequeue(
            NSEventMask::Any,
            Some(&until),
            mode,
            true,
        ) {
            app.sendEvent(&event);
        }
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
pub fn run(tray: Tray) -> Result<bool> {
    // The D-Bus service has threads of its own.
    let mut face = Face::new(tray);
    loop {
        let next = face.turn()?;
        if next != Next::Continue {
            return Ok(face.end(next));
        }
        std::thread::sleep(POLL);
    }
}

#[cfg(windows)]
pub fn run(tray: Tray) -> Result<bool> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        DispatchMessageW, GetMessageW, MSG, SetTimer, TranslateMessage,
    };

    // SAFETY: a timer of this thread, with no window and no callback; it wakes GetMessageW.
    unsafe { SetTimer(std::ptr::null_mut(), 0, POLL.as_millis() as u32, None) };
    let mut face = Face::new(tray);
    loop {
        let next = face.turn()?;
        if next != Next::Continue {
            return Ok(face.end(next));
        }
        // SAFETY: `message` is filled by GetMessageW before it is read.
        unsafe {
            let mut message: MSG = std::mem::zeroed();
            if GetMessageW(&mut message, std::ptr::null_mut(), 0, 0) <= 0 {
                return Ok(face.end(Next::Quit));
            }
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn running_and_stopped_look_different() {
        assert_ne!(pixels(true), pixels(false));
        assert!(icon(true).is_ok() && icon(false).is_ok());
    }
}
