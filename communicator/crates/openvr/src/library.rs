//! Loading `libopenvr_api.so`, connecting to SteamVR and fetching its function tables.

use std::ffi::{c_char, c_void, CStr};

use crate::sys;

/// Where SteamVR's library is on the Steam Frame. `COMM_OPENVR_LIB` names another.
const DEFAULT_LIBRARY: &str = "/opt/steamvr/bin/linuxarm64/libopenvr_api.so";

type InitFn = unsafe extern "C" fn(*mut i32, sys::EVRApplicationType, *const c_char) -> isize;
type ShutdownFn = unsafe extern "C" fn();
type InterfaceFn = unsafe extern "C" fn(*const c_char, *mut i32) -> *mut c_void;
type ErrorTextFn = unsafe extern "C" fn(i32) -> *const c_char;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Purpose {
    /// Shows overlays.
    Overlay,
    /// Only looks, and never starts SteamVR.
    Background,
}

#[derive(Debug)]
pub enum InitError {
    /// SteamVR is not running (only said to [`Purpose::Background`]).
    NotRunning,
    Failed(String),
}

impl std::fmt::Display for InitError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            InitError::NotRunning => write!(f, "SteamVR is not running"),
            InitError::Failed(reason) => write!(f, "{reason}"),
        }
    }
}

impl std::error::Error for InitError {}

/// A connection to SteamVR. Dropping it disconnects.
pub struct Vr {
    shutdown: ShutdownFn,
    pub(crate) system: &'static sys::VR_IVRSystem_FnTable,
    pub(crate) compositor: &'static sys::VR_IVRCompositor_FnTable,
    pub(crate) overlay: &'static sys::VR_IVROverlay_FnTable,
    pub(crate) applications: &'static sys::VR_IVRApplications_FnTable,
    pub(crate) settings: &'static sys::VR_IVRSettings_FnTable,
}

/// The function `name` of the loaded library.
///
/// # Safety
/// `T` must be the function pointer type of that symbol.
unsafe fn symbol<T: Copy>(library: *mut c_void, name: &CStr) -> Result<T, InitError> {
    let address = libc::dlsym(library, name.as_ptr());
    if address.is_null() {
        return Err(InitError::Failed(format!("libopenvr_api.so has no {}", name.to_string_lossy())));
    }
    Ok(std::mem::transmute_copy(&address))
}

impl Vr {
    pub fn connect(purpose: Purpose) -> Result<Vr, InitError> {
        let path = std::env::var("COMM_OPENVR_LIB").unwrap_or_else(|_| DEFAULT_LIBRARY.into());
        let c_path = crate::c_string(&path);
        // SAFETY: the path is a C string. The library stays loaded for the life of the process, as the tables do.
        let library = unsafe { libc::dlopen(c_path.as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL) };
        if library.is_null() {
            return Err(InitError::Failed(format!("can't load {path}")));
        }
        // SAFETY: the types are those of the functions openvr_capi.h and openvr.h declare under these names.
        let (init, shutdown, interface, error_text) = unsafe {
            (
                symbol::<InitFn>(library, c"VR_InitInternal2")?,
                symbol::<ShutdownFn>(library, c"VR_ShutdownInternal")?,
                symbol::<InterfaceFn>(library, c"VR_GetGenericInterface")?,
                symbol::<ErrorTextFn>(library, c"VR_GetVRInitErrorAsEnglishDescription")?,
            )
        };
        let application = match purpose {
            Purpose::Overlay => sys::EVRApplicationType_VRApplication_Overlay,
            Purpose::Background => sys::EVRApplicationType_VRApplication_Background,
        };
        let mut error = 0i32;
        // SAFETY: `error` is writable and there is no startup info.
        unsafe { init(&mut error, application, std::ptr::null()) };
        if error != sys::EVRInitError_VRInitError_None as i32 {
            if error == sys::EVRInitError_VRInitError_Init_NoServerForBackgroundApp as i32 {
                return Err(InitError::NotRunning);
            }
            // SAFETY: the library returns a static string for every code.
            let text = unsafe { CStr::from_ptr(error_text(error)) }.to_string_lossy().into_owned();
            return Err(InitError::Failed(format!("can't connect to SteamVR: {text} ({error})")));
        }
        // SAFETY: each version string is paired with the table type generated from the same header.
        let tables = unsafe {
            (|| {
                Some((
                    table(interface, sys::IVRSystem_Version)?,
                    table(interface, sys::IVRCompositor_Version)?,
                    table(interface, sys::IVROverlay_Version)?,
                    table(interface, sys::IVRApplications_Version)?,
                    table(interface, sys::IVRSettings_Version)?,
                ))
            })()
        };
        let Some((system, compositor, overlay, applications, settings)) = tables else {
            // SAFETY: init succeeded above.
            unsafe { shutdown() };
            return Err(InitError::Failed("this SteamVR lacks an interface the app needs".into()));
        };
        Ok(Vr { shutdown, system, compositor, overlay, applications, settings })
    }
}

/// The function table of the interface `version` (a NUL-terminated version string).
///
/// # Safety
/// `T` must be that interface's table.
unsafe fn table<T>(interface: InterfaceFn, version: &[u8]) -> Option<&'static T> {
    let version = CStr::from_bytes_with_nul(version).ok()?.to_str().ok()?;
    let name = crate::c_string(&format!("FnTable:{version}"));
    let mut error = 0i32;
    let address = interface(name.as_ptr(), &mut error);
    if error != 0 {
        return None;
    }
    (address as *const T).as_ref()
}

impl Drop for Vr {
    fn drop(&mut self) {
        // SAFETY: this value exists only after a successful init.
        unsafe { (self.shutdown)() };
    }
}

/// Calls an entry of a function table. A table SteamVR returned has every entry of its version.
macro_rules! call {
    ($table:expr, $name:ident($($argument:expr),* $(,)?)) => {
        // SAFETY: the signature is the header's, and the caller of this macro passes valid pointers.
        unsafe { ($table.$name.expect(concat!("SteamVR has no ", stringify!($name))))($($argument),*) }
    };
}
pub(crate) use call;
