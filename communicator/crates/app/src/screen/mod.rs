//! What the app shows in SteamVR: the panel and the dashboard tab. Ported from `headset/vr_overlay.cpp` of
//! frame-perf-overlay.

mod events;
mod placement;

pub use events::{Pointer, Polled};

use std::rc::Rc;
use std::time::Duration;

use anyhow::{Context, Result};
use comm_openvr::{InitError, OverlayFlag, OverlayHandle, Purpose, Vr};

use crate::gpu::{Gpu, Pixels, Texture};
use placement::Placement;

const PANEL_KEY: &str = "vrlobby.frame-communicator";
const DASHBOARD_KEY: &str = "vrlobby.frame-communicator.settings";
const NAME: &str = "Communicator";
/// The dashboard tab's width per pixel of its picture.
const DASHBOARD_METRES_PER_PX: f32 = 2.8 / 1200.0;

struct Dashboard {
    main: OverlayHandle,
    thumbnail: OverlayHandle,
}

pub struct Screen {
    // Field order is drop order: SteamVR is left before the textures and the GPU go.
    vr: Vr,
    panel: OverlayHandle,
    dashboard: Option<Dashboard>,
    panel_texture: Texture,
    /// The panel's previous size, kept until SteamVR has shown the new one.
    retired: Option<Texture>,
    settings_texture: Option<Texture>,
    thumbnail_texture: Option<Texture>,
    gpu: Rc<Gpu>,
    placement: Placement,
    /// The laser may grab the panel in the room.
    grabbable: bool,
    /// The other controller is aimed at the wrist panel.
    pointed: bool,
    input: bool,
    takes_laser: bool,
    /// Keep the wrist panel up: it is being adjusted.
    preview: bool,
    vrserver: Option<i32>,
    /// The last upload error of each, so it is logged once.
    panel_error: String,
    settings_error: String,
}

/// Logs a refused call; true if it was taken.
pub(crate) fn check(what: &str, result: Result<(), comm_openvr::OverlayError>) -> bool {
    match result {
        Ok(()) => true,
        Err(error) => {
            log::warn!("vr: {what}: {error}");
            false
        }
    }
}

fn find_vrserver() -> Option<i32> {
    std::fs::read_dir("/proc").ok()?.filter_map(|e| e.ok()?.file_name().to_str()?.parse::<i32>().ok()).find(|pid| {
        std::fs::read_to_string(format!("/proc/{pid}/comm")).is_ok_and(|comm| comm.trim_end() == "vrserver")
    })
}

impl Screen {
    /// Connects and creates the overlays; `Ok(None)` while SteamVR is not running. It never starts SteamVR.
    pub fn connect(panel: (u32, u32), settings: (u32, u32)) -> Result<Option<Screen>> {
        match Vr::connect(Purpose::Background) {
            Ok(probe) => drop(probe),
            Err(InitError::NotRunning) => return Ok(None),
            Err(error) => return Err(error.into()),
        }
        let vr = Vr::connect(Purpose::Overlay)?;
        let gpu = Gpu::new(&vr)?;
        let overlay = vr.create_overlay(PANEL_KEY, NAME).context("creating the panel")?;
        check("premultiplied", vr.set_flag(overlay, OverlayFlag::Premultiplied, true));
        let panel_texture = Texture::new(&gpu, panel.0, panel.1, Pixels::Bgra)?;
        let mut screen = Screen {
            vr,
            panel: overlay,
            dashboard: None,
            panel_texture,
            retired: None,
            settings_texture: None,
            thumbnail_texture: None,
            gpu,
            placement: Placement::default(),
            grabbable: false,
            pointed: false,
            input: false,
            takes_laser: false,
            preview: false,
            vrserver: find_vrserver(),
            panel_error: String::new(),
            settings_error: String::new(),
        };
        screen.scale_pointer();
        // Without the tab the panel still works.
        if let Err(error) = screen.create_dashboard(settings) {
            log::warn!("vr: no dashboard tab: {error:#}");
        }
        Ok(Some(screen))
    }

    fn create_dashboard(&mut self, size: (u32, u32)) -> Result<()> {
        let (main, thumbnail) = self.vr.create_dashboard_overlay(DASHBOARD_KEY, NAME)?;
        let (width, height) = (size.0 as f32, size.1 as f32);
        check("tab width", self.vr.set_width(main, DASHBOARD_METRES_PER_PX * width));
        check("tab input", self.vr.set_pointer_input(main, true));
        check("tab pointer scale", self.vr.set_pointer_scale(main, width, height));
        check("close button", self.vr.set_flag(main, OverlayFlag::CloseButton, true));
        check("scrolling", self.vr.set_flag(main, OverlayFlag::SmoothScroll, true));
        self.settings_texture = Some(Texture::new(&self.gpu, size.0, size.1, Pixels::Rgba)?);
        self.dashboard = Some(Dashboard { main, thumbnail });
        Ok(())
    }

    pub fn vr(&self) -> &Vr {
        &self.vr
    }

    pub fn steamvr_alive(&self) -> bool {
        // SAFETY: signal 0 only asks whether the process is there.
        self.vrserver.is_none_or(|pid| unsafe { libc::kill(pid, 0) } == 0)
    }

    /// Uploads the panel's picture (premultiplied BGRA) of `columns` columns.
    pub fn submit_panel(&mut self, pixels: &[u8], width: u32, height: u32, columns: u32) -> bool {
        // The previous size has been off screen for a whole redraw by now.
        self.retired = None;
        if (width, height) != (self.panel_texture.width, self.panel_texture.height) {
            match Texture::new(&self.gpu, width, height, Pixels::Bgra) {
                Ok(next) => {
                    self.retired = Some(std::mem::replace(&mut self.panel_texture, next));
                    self.scale_pointer();
                }
                Err(error) => {
                    log::warn!("vr: no {width}x{height} panel: {error:#}");
                    return false;
                }
            }
        }
        if self.placement.set_columns(columns) {
            check("panel width", self.vr.set_width(self.panel, self.placement.width_m()));
        }
        let sent = upload(&self.vr, &mut self.panel_texture, self.panel, pixels);
        report(&sent, &mut self.panel_error, "panel")
    }

    pub fn submit_settings(&mut self, rgba: &[u8]) -> bool {
        let (Some(dashboard), Some(texture)) = (&self.dashboard, &mut self.settings_texture) else { return false };
        let sent = upload(&self.vr, texture, dashboard.main, rgba);
        report(&sent, &mut self.settings_error, "tab")
    }

    /// The tab's icon, `size` pixels square.
    pub fn submit_thumbnail(&mut self, rgba: &[u8], size: u32) {
        let Some(dashboard) = &self.dashboard else { return };
        let sent = Texture::new(&self.gpu, size, size, Pixels::Rgba).and_then(|mut texture| {
            upload(&self.vr, &mut texture, dashboard.thumbnail, rgba)?;
            self.thumbnail_texture = Some(texture);
            Ok(())
        });
        if let Err(error) = sent {
            log::warn!("vr: the tab has no icon: {error:#}");
        }
    }

    pub fn show_keyboard(&self, description: &str, existing: &str, max_chars: u32) -> Result<()> {
        let dashboard = self.dashboard.as_ref().context("no dashboard tab")?;
        self.vr.show_keyboard(dashboard.main, description, existing, max_chars)?;
        Ok(())
    }

    /// Whether the dashboard is open, and whether our tab is what it shows.
    pub fn tab_visibility(&self) -> (bool, bool) {
        let Some(dashboard) = &self.dashboard else { return (false, false) };
        if !self.vr.dashboard_visible() {
            return (false, false);
        }
        let tab = self.vr.dashboard_tab_active(dashboard.main) && self.vr.overlay_visible(dashboard.main);
        (true, tab)
    }

    pub fn panel_interactive(&self) -> bool {
        self.input
    }

    /// Whether the laser can grab the panel.
    pub fn set_panel_interactive(&mut self, interactive: bool) {
        self.grabbable = interactive;
        self.apply_input();
    }

    fn set_pointed(&mut self, pointed: bool) {
        self.pointed = pointed;
        self.apply_input();
    }

    /// Pointer input while either wants it; the game's controls are taken only while the wrist panel is aimed at.
    fn apply_input(&mut self) {
        let input = self.grabbable || self.pointed;
        if input != self.input && check("panel input", self.vr.set_pointer_input(self.panel, input)) {
            self.input = input;
        }
        if self.pointed != self.takes_laser
            && check("laser", self.vr.set_flag(self.panel, OverlayFlag::Interactive, self.pointed))
        {
            self.takes_laser = self.pointed;
        }
    }

    /// Pointer positions on the panel are its picture's pixels.
    fn scale_pointer(&self) {
        let (width, height) = (self.panel_texture.width as f32, self.panel_texture.height as f32);
        check("panel pointer scale", self.vr.set_pointer_scale(self.panel, width, height));
    }

    pub fn open_settings(&self) {
        self.vr.show_dashboard(DASHBOARD_KEY);
    }
}

fn upload(vr: &Vr, texture: &mut Texture, overlay: OverlayHandle, pixels: &[u8]) -> Result<()> {
    let image = texture.upload(pixels)?;
    // SAFETY: the texture outlives its use: `Screen` destroys the overlays before its textures.
    unsafe { vr.set_texture(overlay, &image) }?;
    Ok(())
}

fn report(sent: &Result<()>, last: &mut String, what: &str) -> bool {
    let message = sent.as_ref().err().map(|e| format!("{e:#}")).unwrap_or_default();
    if message != *last {
        if !message.is_empty() {
            log::warn!("vr: the {what} was not updated: {message}");
        }
        *last = message;
    }
    sent.is_ok()
}

impl Drop for Screen {
    fn drop(&mut self) {
        let overlays = [Some(self.panel), self.dashboard.as_ref().map(|d| d.main)];
        for overlay in overlays.into_iter().flatten() {
            check("hide", self.vr.hide_overlay(overlay));
            check("clear", self.vr.clear_texture(overlay));
            check("destroy", self.vr.destroy_overlay(overlay));
        }
        // A few compositor frames, so none still reads the textures.
        std::thread::sleep(Duration::from_millis(400));
    }
}
