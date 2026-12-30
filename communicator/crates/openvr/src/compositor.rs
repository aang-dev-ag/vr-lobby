//! The compositor's frame timings and the Vulkan extensions it asks for.

use std::ffi::c_void;

use crate::library::{call, Vr};
use crate::sys;

pub type FrameTiming = sys::Compositor_FrameTiming;
pub type CumulativeStats = sys::Compositor_CumulativeStats;

/// The most frame timings one read returns.
pub const MAX_FRAME_TIMINGS: usize = 256;

/// `VRCompositor_ThrottleMask` of openvr.h, which the C header leaves out.
const THROTTLE_MASK: u32 = 0xF00;

/// How many frames the compositor was holding the game back by at `timing`.
pub fn throttled_frames(timing: &FrameTiming) -> u32 {
    (timing.m_nReprojectionFlags & THROTTLE_MASK) >> 8
}

/// The space-separated names a compositor call writes.
fn extension_names(fill: impl Fn(*mut std::ffi::c_char, u32) -> u32) -> Vec<String> {
    let length = fill(std::ptr::null_mut(), 0);
    let mut buffer = vec![0u8; length as usize + 1];
    fill(buffer.as_mut_ptr().cast(), buffer.len() as u32);
    crate::text(&buffer).split_whitespace().map(str::to_owned).collect()
}

impl Vr {
    /// Reads the latest frame timings into `buffer`, oldest first, and returns how many there are.
    pub fn frame_timings(&self, buffer: &mut [FrameTiming]) -> usize {
        let Some(first) = buffer.first_mut() else { return 0 };
        first.m_nSize = std::mem::size_of::<FrameTiming>() as u32;
        let count = call!(self.compositor, GetFrameTimings(buffer.as_mut_ptr(), buffer.len() as u32));
        (count as usize).min(buffer.len())
    }

    /// Totals for the scene app since it started (they stay after it quits).
    pub fn cumulative_stats(&self) -> CumulativeStats {
        let mut stats = CumulativeStats::default();
        let size = std::mem::size_of::<CumulativeStats>() as u32;
        call!(self.compositor, GetCumulativeStats(&mut stats, size));
        stats
    }

    pub fn vulkan_instance_extensions(&self) -> Vec<String> {
        extension_names(|buffer, size| call!(self.compositor, GetVulkanInstanceExtensionsRequired(buffer, size)))
    }

    /// # Safety
    /// `physical_device` must be a live `VkPhysicalDevice`.
    pub unsafe fn vulkan_device_extensions(&self, physical_device: *mut c_void) -> Vec<String> {
        let device = physical_device.cast::<sys::VkPhysicalDevice_T>();
        extension_names(|buffer, size| call!(self.compositor, GetVulkanDeviceExtensionsRequired(device, buffer, size)))
    }
}
