//! The running game and SteamVR's settings.

use crate::library::{call, Vr};
use crate::sys;

impl Vr {
    /// The process rendering the scene, or 0.
    pub fn scene_process(&self) -> u32 {
        call!(self.applications, GetCurrentSceneProcessId())
    }

    /// The application key SteamVR knows the process `pid` by.
    pub fn application_key(&self, pid: u32) -> Option<String> {
        let mut key = [0u8; sys::k_unMaxApplicationKeyLength as usize];
        let buffer = key.as_mut_ptr().cast();
        let code = call!(self.applications, GetApplicationKeyByProcessId(pid, buffer, key.len() as u32));
        let found = code == sys::EVRApplicationError_VRApplicationError_None;
        Some(crate::text(&key)).filter(|key| found && !key.is_empty())
    }

    pub fn application_name(&self, key: &str) -> Option<String> {
        let key = crate::c_string(key);
        let mut name = [0u8; 256];
        let mut error = sys::EVRApplicationError_VRApplicationError_None;
        let property = sys::EVRApplicationProperty_VRApplicationProperty_Name_String;
        call!(
            self.applications,
            GetApplicationPropertyString(
                key.as_ptr().cast_mut(),
                property,
                name.as_mut_ptr().cast(),
                name.len() as u32,
                &mut error,
            )
        );
        let found = error == sys::EVRApplicationError_VRApplicationError_None;
        Some(crate::text(&name)).filter(|name| found && !name.is_empty())
    }

    pub fn setting_bool(&self, section: &str, name: &str) -> Option<bool> {
        let (section, name) = (crate::c_string(section), crate::c_string(name));
        let mut error = sys::EVRSettingsError_VRSettingsError_None;
        let value = call!(self.settings, GetBool(section.as_ptr().cast_mut(), name.as_ptr().cast_mut(), &mut error));
        (error == sys::EVRSettingsError_VRSettingsError_None).then_some(value)
    }

    pub fn setting_float(&self, section: &str, name: &str) -> Option<f32> {
        let (section, name) = (crate::c_string(section), crate::c_string(name));
        let mut error = sys::EVRSettingsError_VRSettingsError_None;
        let value = call!(self.settings, GetFloat(section.as_ptr().cast_mut(), name.as_ptr().cast_mut(), &mut error));
        (error == sys::EVRSettingsError_VRSettingsError_None).then_some(value)
    }

    pub fn setting_i32(&self, section: &str, name: &str) -> Option<i32> {
        let (section, name) = (crate::c_string(section), crate::c_string(name));
        let mut error = sys::EVRSettingsError_VRSettingsError_None;
        let value = call!(self.settings, GetInt32(section.as_ptr().cast_mut(), name.as_ptr().cast_mut(), &mut error));
        (error == sys::EVRSettingsError_VRSettingsError_None).then_some(value)
    }
}
