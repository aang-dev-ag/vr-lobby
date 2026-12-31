//! Overlays: the panel and the dashboard tab.

use std::ffi::{c_void, CStr};

use crate::library::{call, Vr};
use crate::sys;
use crate::system::{Matrix34, DEVICE_HMD, DEVICE_INVALID};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct OverlayHandle(u64);

#[derive(Debug)]
pub struct OverlayError {
    pub code: i32,
    pub name: String,
}

impl std::fmt::Display for OverlayError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.name)
    }
}

impl std::error::Error for OverlayError {}

#[derive(Clone, Copy, Debug)]
pub enum OverlayFlag {
    /// The image's colours are already multiplied by its alpha, as cairo's are.
    Premultiplied,
    /// A "close" button under the dashboard icon.
    CloseButton,
    SmoothScroll,
    /// While shown with pointer input, the controllers work it as a laser, also outside the dashboard.
    Interactive,
}

impl OverlayFlag {
    fn value(self) -> sys::VROverlayFlags {
        match self {
            OverlayFlag::Premultiplied => sys::VROverlayFlags_IsPremultiplied,
            OverlayFlag::CloseButton => sys::VROverlayFlags_EnableControlBarClose,
            OverlayFlag::SmoothScroll => sys::VROverlayFlags_SendVRSmoothScrollEvents,
            OverlayFlag::Interactive => sys::VROverlayFlags_MakeOverlaysInteractiveIfVisible,
        }
    }
}

/// A Vulkan image in `TRANSFER_SRC_OPTIMAL`, with the objects it belongs to.
#[derive(Clone, Copy, Debug)]
pub struct VulkanImage {
    pub image: u64,
    pub device: *mut c_void,
    pub physical_device: *mut c_void,
    pub instance: *mut c_void,
    pub queue: *mut c_void,
    pub queue_family: u32,
    pub width: u32,
    pub height: u32,
    /// The `VkFormat`.
    pub format: u32,
}

/// What happened to the system or to an overlay. Pointer positions have their origin at the bottom left.
#[derive(Clone, Debug, PartialEq)]
pub enum Event {
    /// SteamVR is quitting.
    Quit,
    SceneApplicationChanged,
    DashboardClosed,
    Move {
        x: f32,
        y: f32,
    },
    /// The left button (the trigger). `device` is the controller pointing, where known.
    Down {
        x: f32,
        y: f32,
        device: u32,
    },
    Up {
        x: f32,
        y: f32,
        device: u32,
    },
    Leave,
    Scroll {
        dy: f32,
    },
    KeyboardDone,
    KeyboardClosed,
    /// The dashboard's "close" was pressed.
    CloseRequested,
    ImageFailed,
}

/// The event `raw` as far as the app cares.
fn decode(raw: &sys::VREvent_t) -> Option<Event> {
    let kind = raw.eventType as sys::EVREventType;
    let device = raw.trackedDeviceIndex;
    let data = raw.data;
    #[allow(non_upper_case_globals)]
    match kind {
        sys::EVREventType_VREvent_Quit => Some(Event::Quit),
        sys::EVREventType_VREvent_SceneApplicationChanged => Some(Event::SceneApplicationChanged),
        sys::EVREventType_VREvent_DashboardDeactivated => Some(Event::DashboardClosed),
        sys::EVREventType_VREvent_MouseMove => {
            // SAFETY: mouse events carry the mouse member.
            let mouse = unsafe { data.mouse };
            Some(Event::Move { x: mouse.x, y: mouse.y })
        }
        sys::EVREventType_VREvent_MouseButtonDown | sys::EVREventType_VREvent_MouseButtonUp => {
            // SAFETY: as above.
            let mouse = unsafe { data.mouse };
            if mouse.button != sys::EVRMouseButton_VRMouseButton_Left {
                return None;
            }
            let (x, y) = (mouse.x, mouse.y);
            Some(if kind == sys::EVREventType_VREvent_MouseButtonDown {
                Event::Down { x, y, device }
            } else {
                Event::Up { x, y, device }
            })
        }
        sys::EVREventType_VREvent_FocusLeave => Some(Event::Leave),
        // SAFETY: smooth scroll events carry the scroll member.
        sys::EVREventType_VREvent_ScrollSmooth => Some(Event::Scroll { dy: unsafe { data.scroll.ydelta } }),
        sys::EVREventType_VREvent_KeyboardDone => Some(Event::KeyboardDone),
        sys::EVREventType_VREvent_KeyboardClosed => Some(Event::KeyboardClosed),
        sys::EVREventType_VREvent_OverlayClosed => Some(Event::CloseRequested),
        sys::EVREventType_VREvent_ImageFailed => Some(Event::ImageFailed),
        _ => None,
    }
}

impl Vr {
    fn check(&self, code: sys::EVROverlayError) -> Result<(), OverlayError> {
        if code == sys::EVROverlayError_VROverlayError_None {
            return Ok(());
        }
        let name = call!(self.overlay, GetOverlayErrorNameFromEnum(code));
        // SAFETY: SteamVR returns a static string for every code.
        let name = unsafe { CStr::from_ptr(name) }.to_string_lossy().into_owned();
        Err(OverlayError { code: code as i32, name })
    }

    pub fn create_overlay(&self, key: &str, name: &str) -> Result<OverlayHandle, OverlayError> {
        let (key, name) = (crate::c_string(key), crate::c_string(name));
        let mut handle = 0u64;
        let code = call!(self.overlay, CreateOverlay(key.as_ptr().cast_mut(), name.as_ptr().cast_mut(), &mut handle));
        self.check(code).map(|()| OverlayHandle(handle))
    }

    /// A dashboard tab: its panel and its icon.
    pub fn create_dashboard_overlay(
        &self,
        key: &str,
        name: &str,
    ) -> Result<(OverlayHandle, OverlayHandle), OverlayError> {
        let (key, name) = (crate::c_string(key), crate::c_string(name));
        let (mut main, mut thumbnail) = (0u64, 0u64);
        let code = call!(
            self.overlay,
            CreateDashboardOverlay(key.as_ptr().cast_mut(), name.as_ptr().cast_mut(), &mut main, &mut thumbnail)
        );
        self.check(code).map(|()| (OverlayHandle(main), OverlayHandle(thumbnail)))
    }

    pub fn destroy_overlay(&self, overlay: OverlayHandle) -> Result<(), OverlayError> {
        self.check(call!(self.overlay, DestroyOverlay(overlay.0)))
    }

    pub fn set_flag(&self, overlay: OverlayHandle, flag: OverlayFlag, on: bool) -> Result<(), OverlayError> {
        self.check(call!(self.overlay, SetOverlayFlag(overlay.0, flag.value(), on)))
    }

    pub fn set_width(&self, overlay: OverlayHandle, metres: f32) -> Result<(), OverlayError> {
        self.check(call!(self.overlay, SetOverlayWidthInMeters(overlay.0, metres)))
    }

    pub fn set_alpha(&self, overlay: OverlayHandle, alpha: f32) -> Result<(), OverlayError> {
        self.check(call!(self.overlay, SetOverlayAlpha(overlay.0, alpha)))
    }

    /// 0 is flat, 1 a full cylinder.
    pub fn set_curvature(&self, overlay: OverlayHandle, curvature: f32) -> Result<(), OverlayError> {
        self.check(call!(self.overlay, SetOverlayCurvature(overlay.0, curvature)))
    }

    /// Fixes the overlay in the room (standing space).
    pub fn place_in_room(&self, overlay: OverlayHandle, transform: &Matrix34) -> Result<(), OverlayError> {
        let mut matrix = sys::HmdMatrix34_t { m: *transform };
        let origin = sys::ETrackingUniverseOrigin_TrackingUniverseStanding;
        self.check(call!(self.overlay, SetOverlayTransformAbsolute(overlay.0, origin, &mut matrix)))
    }

    /// Fixes the overlay to a tracked device.
    pub fn place_on_device(
        &self,
        overlay: OverlayHandle,
        device: u32,
        transform: &Matrix34,
    ) -> Result<(), OverlayError> {
        let mut matrix = sys::HmdMatrix34_t { m: *transform };
        self.check(call!(self.overlay, SetOverlayTransformTrackedDeviceRelative(overlay.0, device, &mut matrix)))
    }

    pub fn show_overlay(&self, overlay: OverlayHandle) -> Result<(), OverlayError> {
        self.check(call!(self.overlay, ShowOverlay(overlay.0)))
    }

    pub fn hide_overlay(&self, overlay: OverlayHandle) -> Result<(), OverlayError> {
        self.check(call!(self.overlay, HideOverlay(overlay.0)))
    }

    pub fn overlay_visible(&self, overlay: OverlayHandle) -> bool {
        call!(self.overlay, IsOverlayVisible(overlay.0))
    }

    /// # Safety
    /// The image and its device, queue and instance must be live until the overlay has another texture or none.
    pub unsafe fn set_texture(&self, overlay: OverlayHandle, image: &VulkanImage) -> Result<(), OverlayError> {
        let mut data = sys::VRVulkanTextureData_t {
            m_nImage: image.image,
            m_pDevice: image.device.cast(),
            m_pPhysicalDevice: image.physical_device.cast(),
            m_pInstance: image.instance.cast(),
            m_pQueue: image.queue.cast(),
            m_nQueueFamilyIndex: image.queue_family,
            m_nWidth: image.width,
            m_nHeight: image.height,
            m_nFormat: image.format,
            m_nSampleCount: 1,
        };
        let mut texture = sys::Texture_t {
            handle: std::ptr::from_mut(&mut data).cast(),
            eType: sys::ETextureType_TextureType_Vulkan,
            // Gamma: the pixel values are shown as they are.
            eColorSpace: sys::EColorSpace_ColorSpace_Gamma,
        };
        self.check(call!(self.overlay, SetOverlayTexture(overlay.0, &mut texture)))
    }

    pub fn clear_texture(&self, overlay: OverlayHandle) -> Result<(), OverlayError> {
        self.check(call!(self.overlay, ClearOverlayTexture(overlay.0)))
    }

    /// Whether the laser can point at the overlay.
    pub fn set_pointer_input(&self, overlay: OverlayHandle, on: bool) -> Result<(), OverlayError> {
        let method = if on { sys::VROverlayInputMethod_Mouse } else { sys::VROverlayInputMethod_None };
        self.check(call!(self.overlay, SetOverlayInputMethod(overlay.0, method)))
    }

    /// The size of the pointer positions reported for the overlay.
    pub fn set_pointer_scale(&self, overlay: OverlayHandle, width: f32, height: f32) -> Result<(), OverlayError> {
        let mut scale = sys::HmdVector2_t { v: [width, height] };
        self.check(call!(self.overlay, SetOverlayMouseScale(overlay.0, &mut scale)))
    }

    /// The next event of the system that the app cares about.
    pub fn next_event(&self) -> Option<Event> {
        let mut raw = sys::VREvent_t::default();
        let size = std::mem::size_of::<sys::VREvent_t>() as u32;
        while call!(self.system, PollNextEvent(&mut raw, size)) {
            if let Some(event) = decode(&raw) {
                return Some(event);
            }
        }
        None
    }

    /// The next event of `overlay`. A press that names no controller gets the dashboard's pointing one.
    pub fn next_overlay_event(&self, overlay: OverlayHandle) -> Option<Event> {
        let mut raw = sys::VREvent_t::default();
        let size = std::mem::size_of::<sys::VREvent_t>() as u32;
        while call!(self.overlay, PollNextOverlayEvent(overlay.0, &mut raw, size)) {
            match decode(&raw) {
                Some(Event::Down { x, y, device }) => return Some(Event::Down { x, y, device: self.pointing(device) }),
                Some(Event::Up { x, y, device }) => return Some(Event::Up { x, y, device: self.pointing(device) }),
                Some(event) => return Some(event),
                None => {}
            }
        }
        None
    }

    fn pointing(&self, device: u32) -> u32 {
        if device == DEVICE_INVALID || device == DEVICE_HMD {
            self.dashboard_pointer()
        } else {
            device
        }
    }

    /// Tells SteamVR this app is on its way out after [`Event::Quit`].
    pub fn acknowledge_quit(&self) {
        call!(self.system, AcknowledgeQuit_Exiting());
    }

    pub fn dashboard_visible(&self) -> bool {
        call!(self.overlay, IsDashboardVisible())
    }

    /// Whether `overlay` is the dashboard's selected tab.
    pub fn dashboard_tab_active(&self, overlay: OverlayHandle) -> bool {
        call!(self.overlay, IsActiveDashboardOverlay(overlay.0))
    }

    /// The controller pointing at the dashboard, or [`DEVICE_INVALID`].
    pub fn dashboard_pointer(&self) -> u32 {
        call!(self.overlay, GetPrimaryDashboardDevice())
    }

    /// Opens the dashboard on the tab with this key.
    pub fn show_dashboard(&self, key: &str) {
        let key = crate::c_string(key);
        call!(self.overlay, ShowDashboard(key.as_ptr().cast_mut()));
    }

    /// Opens SteamVR's keyboard over `overlay`'s dashboard; [`Event::KeyboardDone`] follows.
    pub fn show_keyboard(
        &self,
        overlay: OverlayHandle,
        description: &str,
        existing: &str,
        max_chars: u32,
    ) -> Result<(), OverlayError> {
        let (description, existing) = (crate::c_string(description), crate::c_string(existing));
        let code = call!(
            self.overlay,
            ShowKeyboardForOverlay(
                overlay.0,
                sys::EGamepadTextInputMode_k_EGamepadTextInputModeNormal,
                sys::EGamepadTextInputLineMode_k_EGamepadTextInputLineModeSingleLine,
                sys::EKeyboardFlags_KeyboardFlag_Modal,
                description.as_ptr().cast_mut(),
                max_chars,
                existing.as_ptr().cast_mut(),
                0,
            )
        );
        self.check(code)
    }

    /// The text typed on the keyboard.
    pub fn keyboard_text(&self) -> String {
        let mut buffer = [0u8; 1024];
        call!(self.overlay, GetKeyboardText(buffer.as_mut_ptr().cast(), buffer.len() as u32));
        crate::text(&buffer)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(kind: sys::EVREventType, data: sys::VREvent_Data_t) -> sys::VREvent_t {
        sys::VREvent_t { eventType: kind, trackedDeviceIndex: 3, data, ..Default::default() }
    }

    #[test]
    fn only_the_trigger_presses() {
        let mouse = |button| sys::VREvent_Data_t {
            mouse: sys::VREvent_Mouse_t { x: 4.0, y: 5.0, button, ..Default::default() },
        };
        let down = sys::EVREventType_VREvent_MouseButtonDown;
        assert_eq!(decode(&event(down, mouse(1))), Some(Event::Down { x: 4.0, y: 5.0, device: 3 }));
        assert_eq!(decode(&event(down, mouse(2))), None);
    }

    #[test]
    fn quit_and_unknown_events() {
        let none = sys::VREvent_Data_t::default();
        assert_eq!(decode(&event(sys::EVREventType_VREvent_Quit, none)), Some(Event::Quit));
        assert_eq!(decode(&event(sys::EVREventType_VREvent_None, none)), None);
    }
}
