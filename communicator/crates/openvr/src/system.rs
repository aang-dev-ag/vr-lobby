//! The headset and the controllers.

use std::ffi::c_void;

use crate::library::{call, Vr};
use crate::sys;

/// A rigid transform as OpenVR stores it: rows, with the position in the last column.
pub type Matrix34 = [[f32; 4]; 3];

pub const MAX_DEVICES: u32 = sys::k_unMaxTrackedDeviceCount as u32;
pub const DEVICE_HMD: u32 = sys::k_unTrackedDeviceIndex_Hmd as u32;
pub const DEVICE_INVALID: u32 = sys::k_unTrackedDeviceIndexInvalid as u32;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Hand {
    Left,
    Right,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ActivityLevel {
    Unknown,
    /// Not moved for a while, though it may be worn.
    Idle,
    /// Worn or moving.
    Active,
    /// Taken off or asleep.
    Standby,
}

impl Vr {
    /// The poses of the first `count` devices now, in standing space; `None` where a device has no pose.
    pub fn device_poses(&self, count: u32) -> Vec<Option<Matrix34>> {
        let mut poses = vec![sys::TrackedDevicePose_t::default(); count.min(MAX_DEVICES) as usize];
        let origin = sys::ETrackingUniverseOrigin_TrackingUniverseStanding;
        call!(self.system, GetDeviceToAbsoluteTrackingPose(origin, 0.0, poses.as_mut_ptr(), poses.len() as u32));
        poses.iter().map(|pose| pose.bPoseIsValid.then_some(pose.mDeviceToAbsoluteTracking.m)).collect()
    }

    pub fn device_pose(&self, device: u32) -> Option<Matrix34> {
        if device >= MAX_DEVICES {
            return None;
        }
        self.device_poses(device + 1).pop().flatten()
    }

    pub fn hmd_activity(&self) -> ActivityLevel {
        #[allow(non_upper_case_globals)]
        match call!(self.system, GetTrackedDeviceActivityLevel(DEVICE_HMD)) {
            sys::EDeviceActivityLevel_k_EDeviceActivityLevel_Idle
            | sys::EDeviceActivityLevel_k_EDeviceActivityLevel_Idle_Timeout => ActivityLevel::Idle,
            sys::EDeviceActivityLevel_k_EDeviceActivityLevel_UserInteraction
            | sys::EDeviceActivityLevel_k_EDeviceActivityLevel_UserInteraction_Timeout => ActivityLevel::Active,
            sys::EDeviceActivityLevel_k_EDeviceActivityLevel_Standby => ActivityLevel::Standby,
            _ => ActivityLevel::Unknown,
        }
    }

    /// The connected controller held in `hand`.
    pub fn controller(&self, hand: Hand) -> Option<u32> {
        let role = match hand {
            Hand::Left => sys::ETrackedControllerRole_TrackedControllerRole_LeftHand,
            Hand::Right => sys::ETrackedControllerRole_TrackedControllerRole_RightHand,
        };
        let device = call!(self.system, GetTrackedDeviceIndexForControllerRole(role));
        (device != DEVICE_INVALID && call!(self.system, IsTrackedDeviceConnected(device))).then_some(device)
    }

    fn float_property(&self, device: u32, property: sys::ETrackedDeviceProperty) -> Option<f32> {
        let mut error = sys::ETrackedPropertyError_TrackedProp_Success;
        let value = call!(self.system, GetFloatTrackedDeviceProperty(device, property, &mut error));
        (error == sys::ETrackedPropertyError_TrackedProp_Success).then_some(value)
    }

    /// 0 to 1.
    pub fn battery(&self, device: u32) -> Option<f32> {
        self.float_property(device, sys::ETrackedDeviceProperty_Prop_DeviceBatteryPercentage_Float)
    }

    pub fn charging(&self, device: u32) -> bool {
        let mut error = sys::ETrackedPropertyError_TrackedProp_Success;
        let property = sys::ETrackedDeviceProperty_Prop_DeviceIsCharging_Bool;
        let charging = call!(self.system, GetBoolTrackedDeviceProperty(device, property, &mut error));
        error == sys::ETrackedPropertyError_TrackedProp_Success && charging
    }

    /// The headset display's refresh rate.
    pub fn display_hz(&self) -> Option<f32> {
        self.float_property(DEVICE_HMD, sys::ETrackedDeviceProperty_Prop_DisplayFrequency_Float).filter(|hz| *hz > 1.0)
    }

    /// The size SteamVR recommends rendering at, per eye, for this process: its own percentage only.
    pub fn render_target_size(&self) -> (u32, u32) {
        let (mut width, mut height) = (0u32, 0u32);
        call!(self.system, GetRecommendedRenderTargetSize(&mut width, &mut height));
        (width, height)
    }

    /// The `VkPhysicalDevice` the headset is driven by, or 0.
    ///
    /// # Safety
    /// `instance` must be a live `VkInstance`.
    pub unsafe fn vulkan_output_device(&self, instance: *mut c_void) -> u64 {
        let mut device = 0u64;
        let kind = sys::ETextureType_TextureType_Vulkan;
        call!(self.system, GetOutputDevice(&mut device, kind, instance.cast()));
        device
    }
}
