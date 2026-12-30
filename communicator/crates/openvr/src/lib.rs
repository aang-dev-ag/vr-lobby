//! The parts of OpenVR the communicator uses, loaded from SteamVR at run time: tests and builds need no headset.
//!
//! The types and function tables are generated from Valve's C header (`vendor/openvr_capi.h`).

#[allow(non_upper_case_globals, non_camel_case_types, non_snake_case, dead_code, clippy::all)]
pub mod sys {
    include!(concat!(env!("OUT_DIR"), "/openvr.rs"));
}

mod apps;
mod compositor;
mod library;
mod overlay;
mod system;

pub use compositor::{throttled_frames, CumulativeStats, FrameTiming, MAX_FRAME_TIMINGS};
pub use library::{InitError, Purpose, Vr};
pub use overlay::{Event, OverlayError, OverlayFlag, OverlayHandle, VulkanImage};
pub use system::{ActivityLevel, Hand, Matrix34, DEVICE_HMD, DEVICE_INVALID, MAX_DEVICES};

/// The text a C function wrote into `buffer`, up to its terminator.
fn text(buffer: &[u8]) -> String {
    let end = buffer.iter().position(|byte| *byte == 0).unwrap_or(buffer.len());
    String::from_utf8_lossy(&buffer[..end]).into_owned()
}

/// A string for a C function, which takes `char *` and does not write to it. Text with a NUL is cut there.
fn c_string(text: &str) -> std::ffi::CString {
    let end = text.find('\0').unwrap_or(text.len());
    std::ffi::CString::new(&text[..end]).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    #[test]
    fn strings_cross_the_boundary() {
        assert_eq!(super::text(b"abc\0def"), "abc");
        assert_eq!(super::text(b"full"), "full");
        assert_eq!(super::c_string("a\0b").as_bytes(), b"a");
    }

    /// The layout SteamVR writes into, on the 64-bit targets built for.
    #[test]
    fn structures_match_the_c_abi() {
        assert_eq!(std::mem::size_of::<super::sys::HmdMatrix34_t>(), 48);
        assert_eq!(std::mem::offset_of!(super::sys::VREvent_t, data), 12);
        assert_eq!(std::mem::offset_of!(super::sys::Compositor_FrameTiming, m_flSystemTimeInSeconds), 24);
    }
}
