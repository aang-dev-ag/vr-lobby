//! The icon and its menu. It shows the [`View`] it is sent and passes clicks on; the event loop is
//! each system's own, with no window toolkit.

use std::sync::mpsc::{Receiver, TryRecvError};
use std::time::Duration;

use anyhow::{Context, Result, anyhow};
use muda::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu};
use tokio::sync::mpsc::UnboundedSender;
use tray_icon::{Icon, TrayIcon, TrayIconBuilder};

use super::Ui;
use super::controller::{Command, View};
use crate::app::Badge;

/// How long the loop may sleep before it looks for news.
const POLL: Duration = Duration::from_millis(200);
const ICON_SIZE: u32 = 32;

/// A headset seen from the front: a visor with two lenses, in the colour of the state.
fn pixels(badge: Badge) -> Vec<u8> {
    let [r, g, b] = match badge {
        Badge::Idle => [150, 156, 166],
        Badge::Paired => [70, 190, 110],
        Badge::Video => [170, 110, 230],
        Badge::Working => [80, 150, 240],
        Badge::WaitingPermission => [240, 170, 50],
        Badge::Error => [225, 75, 75],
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

fn icon(badge: Badge) -> Result<Icon> {
    Icon::from_rgba(pixels(badge), ICON_SIZE, ICON_SIZE).context("the icon")
}

fn item(id: &str, text: &str, enabled: bool) -> MenuItem {
    MenuItem::with_id(id, text, enabled, None)
}

/// The first entry is the status line; its text changes without the menu being made anew.
fn menu(view: &View) -> Result<(Menu, MenuItem)> {
    let menu = Menu::new();
    let status = item("status", &view.status, false);
    menu.append(&status)?;
    menu.append(&PredefinedMenuItem::separator())?;
    menu.append(&item("open-config", "Open Config File", true))?;
    menu.append(&item("reload", "Reload Config", true))?;
    match view.pairing.as_slice() {
        [] => {}
        [_] => menu.append(&item("pair:0", "Copy Pairing Link", true))?,
        pages => {
            let links = Submenu::new("Copy Pairing Link", true);
            for (i, page) in pages.iter().enumerate() {
                links.append(&item(&format!("pair:{i}"), page, true))?;
            }
            menu.append(&links)?;
        }
    }
    if view.endpoint {
        menu.append(&item("copy-endpoint", "Copy Endpoint URL", true))?;
    }
    menu.append(&item("logs", "Open Logs", true))?;
    if view.node {
        let endpoints = Submenu::new("Endpoints", true);
        if view.endpoints.is_empty() {
            endpoints.append(&item("none", "None found yet", false))?;
        }
        for (i, endpoint) in view.endpoints.iter().enumerate() {
            endpoints.append(&item(&format!("found:{i}"), endpoint, true))?;
        }
        endpoints.append(&PredefinedMenuItem::separator())?;
        endpoints.append(&item("find-endpoints", "Look on This Network", true))?;
        menu.append(&endpoints)?;
    }
    if !view.video.is_empty() {
        let video = Submenu::new("Video Sources", true);
        for (i, source) in view.video.iter().enumerate() {
            video.append(&item(&format!("video:{i}"), source, true))?;
        }
        video.append(&PredefinedMenuItem::separator())?;
        for (i, source) in view.video.iter().enumerate() {
            let label = source.split(" — ").next().unwrap_or(source);
            video.append(&item(
                &format!("video-pair:{i}"),
                &format!("Pair with {label}…"),
                true,
            ))?;
        }
        menu.append(&video)?;
    }
    menu.append(&PredefinedMenuItem::separator())?;
    let update = view.update.as_ref().map_or_else(
        || "Check for Updates".to_owned(),
        |v| format!("Install {v} and Restart"),
    );
    menu.append(&item("update", &update, true))?;
    if let Some(why) = &view.update_waits {
        menu.append(&item("update-waits", &format!("Waiting: {why}"), false))?;
    }
    menu.append(&CheckMenuItem::with_id(
        "autostart",
        "Start at Login",
        true,
        view.autostart,
        None,
    ))?;
    menu.append(&PredefinedMenuItem::separator())?;
    menu.append(&item("restart", "Restart", true))?;
    menu.append(&item("quit", "Quit", true))?;
    Ok((menu, status))
}

/// The icon on screen and what it shows.
struct Shown {
    tray: TrayIcon,
    status: MenuItem,
    view: View,
}

#[derive(Default)]
struct Face {
    shown: Option<Shown>,
}

impl Face {
    fn show(&mut self, view: View) -> Result<()> {
        let tooltip = format!("VR lobby bridge {}\n{}", crate::VERSION, view.status);
        let Some(shown) = &mut self.shown else {
            let (menu, status) = menu(&view)?;
            let tray = TrayIconBuilder::new()
                .with_id("vr-lobby-bridge")
                .with_menu(Box::new(menu))
                .with_tooltip(&tooltip)
                .with_icon(icon(view.badge)?)
                .build()
                .context("the tray icon")?;
            self.shown = Some(Shown { tray, status, view });
            return Ok(());
        };
        let same_menu = View {
            status: shown.view.status.clone(),
            badge: shown.view.badge,
            ..view.clone()
        } == shown.view;
        if same_menu {
            shown.status.set_text(&view.status);
        } else {
            // Also after a click on the check mark, which the system has toggled by itself.
            let (menu, status) = menu(&view)?;
            shown.tray.set_menu(Some(Box::new(menu)));
            shown.status = status;
        }
        if shown.view.badge != view.badge {
            shown.tray.set_icon(Some(icon(view.badge)?))?;
        }
        shown.tray.set_tooltip(Some(tooltip))?;
        shown.view = view;
        Ok(())
    }

    /// Takes what has arrived. False when the tray is to end.
    fn take(&mut self, views: &Receiver<Ui>) -> Result<bool> {
        loop {
            match views.try_recv() {
                Ok(Ui::Show(view)) => self.show(*view)?,
                Ok(Ui::Exit) | Err(TryRecvError::Disconnected) => return Ok(false),
                Err(TryRecvError::Empty) => return Ok(true),
            }
        }
    }
}

fn pass_clicks_on(commands: UnboundedSender<Command>) {
    MenuEvent::set_event_handler(Some(std::sync::Arc::new(move |event: MenuEvent| {
        if let Some(command) = Command::of_menu(&event.id.0) {
            let _ = commands.send(command);
        }
    })));
}

#[cfg(target_os = "macos")]
pub fn run(commands: UnboundedSender<Command>, views: Receiver<Ui>) -> Result<()> {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSApplication, NSApplicationActivationPolicy, NSEventMask};
    use objc2_foundation::{NSDate, NSDefaultRunLoopMode};

    let main = MainThreadMarker::new().ok_or_else(|| anyhow!("not on the main thread"))?;
    let app = NSApplication::sharedApplication(main);
    // In the menu bar only: no Dock icon and no menu of its own.
    app.setActivationPolicy(NSApplicationActivationPolicy::Accessory);
    app.finishLaunching();
    pass_clicks_on(commands);
    let mut face = Face::default();
    while face.take(&views)? {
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
    Ok(())
}

#[cfg(all(unix, not(target_os = "macos")))]
pub fn run(commands: UnboundedSender<Command>, views: Receiver<Ui>) -> Result<()> {
    pass_clicks_on(commands);
    let mut face = Face::default();
    // The D-Bus service has threads of its own.
    while face.take(&views).map_err(|e| {
        anyhow!("{e:#}; a desktop without a status notifier area can use `service install`")
    })? {
        std::thread::sleep(POLL);
    }
    Ok(())
}

#[cfg(windows)]
pub fn run(commands: UnboundedSender<Command>, views: Receiver<Ui>) -> Result<()> {
    use std::sync::OnceLock;

    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, MSG, RegisterClassW,
        SetTimer, TranslateMessage, WM_ENDSESSION, WM_QUERYENDSESSION, WNDCLASSW,
    };

    /// For the window procedure, which takes no context of ours.
    static SESSION: OnceLock<UnboundedSender<Command>> = OnceLock::new();
    /// How long a logoff waits for the agents to be stopped.
    const GRACE: Duration = Duration::from_secs(5);

    unsafe extern "system" fn procedure(
        window: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match message {
            WM_QUERYENDSESSION => 1,
            WM_ENDSESSION => {
                if wparam != 0
                    && let Some(commands) = SESSION.get()
                {
                    let (done, stopped) = std::sync::mpsc::sync_channel(1);
                    if commands.send(Command::EndSession(done)).is_ok() {
                        let _ = stopped.recv_timeout(GRACE);
                    }
                }
                0
            }
            // SAFETY: the arguments are the ones this procedure was called with.
            _ => unsafe { DefWindowProcW(window, message, wparam, lparam) },
        }
    }

    let _ = SESSION.set(commands.clone());
    pass_clicks_on(commands);
    let class: Vec<u16> = "VRLobbyBridgeSession\0".encode_utf16().collect();
    // SAFETY: a top-level window that is never shown (a message-only one would not hear that the
    // session ends), of a class registered just before, with names that outlive the calls.
    let window = unsafe {
        let instance = GetModuleHandleW(std::ptr::null());
        let definition = WNDCLASSW {
            lpfnWndProc: Some(procedure),
            hInstance: instance,
            lpszClassName: class.as_ptr(),
            ..std::mem::zeroed()
        };
        RegisterClassW(&definition);
        CreateWindowExW(
            0,
            class.as_ptr(),
            class.as_ptr(),
            0,
            0,
            0,
            0,
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            instance,
            std::ptr::null(),
        )
    };
    if window.is_null() {
        return Err(anyhow!(std::io::Error::last_os_error()).context("the tray's window"));
    }
    // SAFETY: `window` is ours and lives as long as the loop.
    unsafe { SetTimer(window, 1, POLL.as_millis() as u32, None) };
    let mut face = Face::default();
    while face.take(&views)? {
        // SAFETY: `message` is filled by GetMessageW before it is read.
        unsafe {
            let mut message: MSG = std::mem::zeroed();
            if GetMessageW(&mut message, std::ptr::null_mut(), 0, 0) <= 0 {
                break;
            }
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_state_has_an_icon_of_its_own() {
        let badges = [
            Badge::Idle,
            Badge::Paired,
            Badge::Video,
            Badge::Working,
            Badge::WaitingPermission,
            Badge::Error,
        ];
        let icons: std::collections::HashSet<Vec<u8>> = badges.into_iter().map(pixels).collect();
        assert_eq!(icons.len(), badges.len());
        assert!(badges.into_iter().all(|b| icon(b).is_ok()));
    }
}
