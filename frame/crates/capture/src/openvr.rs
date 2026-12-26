//! Minimal dynamic OpenVR wrapper for Steam Frame background inspection and
//! `IVROverlayView_003` capture of Steam UI overlays.
//! Modeled on MIT-licensed `framecorder/src/openvr.rs` & `src/headset_view.rs`.

use std::ffi::{c_char, c_void, CStr, CString};

use anyhow::{bail, Context, Result};
use ash::vk;
use ash::vk::Handle;

use crate::gpu::{Extensions, NativeHandles};

const DEFAULT_OPENVR_LIB: &str = "/opt/steamvr/bin/linuxarm64/libopenvr_api.so";
const VR_APPLICATION_BACKGROUND: i32 = 3;

const COMPOSITOR: &str = "IVRCompositor_029";
const SLOT_INSTANCE_EXTENSIONS: usize = 41;
const SLOT_DEVICE_EXTENSIONS: usize = 42;

const OVERLAY: &str = "IVROverlay_028";
const SLOT_FIND_OVERLAY: usize = 0;
const SLOT_IS_OVERLAY_VISIBLE: usize = 45;

const OVERLAY_VIEW: &str = "IVROverlayView_003";
const SLOT_ACQUIRE_VIEW: usize = 0;
const SLOT_RELEASE_VIEW: usize = 1;
const SLOT_IS_VIEWING_PERMITTED: usize = 3;

const DEVICE_VULKAN: i32 = 1;

#[repr(C)]
struct VulkanDevice {
    instance: *mut c_void,
    device: *mut c_void,
    physical_device: *mut c_void,
    queue: *mut c_void,
    queue_family: u32,
}

#[repr(C)]
struct NativeDevice {
    handle: *mut c_void,
    kind: i32,
}

#[repr(C)]
struct Texture {
    handle: *mut c_void,
    kind: i32,
    color_space: i32,
}

#[repr(C)]
struct Bounds {
    u_min: f32,
    v_min: f32,
    u_max: f32,
    v_max: f32,
}

#[repr(C)]
struct OverlayViewData {
    overlay: u64,
    texture: Texture,
    bounds: Bounds,
}

#[repr(C)]
struct VulkanTextureData {
    image: u64,
    device: *mut c_void,
    physical_device: *mut c_void,
    instance: *mut c_void,
    queue: *mut c_void,
    queue_family: u32,
    width: u32,
    height: u32,
    format: u32,
    sample_count: u32,
}

pub struct AcquiredOverlayFrame {
    pub image: vk::Image,
    pub origin: (i32, i32),
    pub width: u32,
    pub height: u32,
    pub tex_width: u32,
    pub tex_height: u32,
    pub format: vk::Format,
    pub bounds: [f32; 4],
    pub flip_y: bool,
    pub sample_count: u32,
}

type InitFn = unsafe extern "C" fn(*mut i32, i32, *const c_char) -> u32;
type ShutdownFn = unsafe extern "C" fn();
type GetInterfaceFn = unsafe extern "C" fn(*const c_char, *mut i32) -> *mut c_void;
type ErrorNameFn = unsafe extern "C" fn(i32) -> *const c_char;

unsafe fn slot<T: Copy>(table: *const *const c_void, index: usize) -> T {
    std::mem::transmute_copy(&*table.add(index))
}

unsafe fn sym<T: Copy>(lib: *mut c_void, name: &CStr) -> Result<T> {
    let ptr = libc::dlsym(lib, name.as_ptr());
    if ptr.is_null() {
        bail!("{} missing from libopenvr_api.so", name.to_string_lossy());
    }
    Ok(std::mem::transmute_copy(&ptr))
}

fn dl_error() -> String {
    let err = unsafe { libc::dlerror() };
    if err.is_null() {
        return "unknown dlerror".into();
    }
    unsafe { CStr::from_ptr(err) }.to_string_lossy().into_owned()
}

fn extension_list(raw: &[u8]) -> Vec<CString> {
    CStr::from_bytes_until_nul(raw)
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default()
        .split_whitespace()
        .filter_map(|e| CString::new(e).ok())
        .collect()
}

pub struct OpenVr {
    lib: *mut c_void,
    shutdown: ShutdownFn,
    get_interface: GetInterfaceFn,
}

impl OpenVr {
    /// Connects as `VRApplication_Background` (never starts SteamVR).
    pub fn connect_background() -> Result<Self> {
        let path = std::env::var("VR_LOBBY_OPENVR_LIB").unwrap_or_else(|_| DEFAULT_OPENVR_LIB.into());
        let cpath = CString::new(path.clone())?;
        let lib = unsafe { libc::dlopen(cpath.as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL) };
        if lib.is_null() {
            bail!("dlopen({path}) failed: {}", dl_error());
        }

        let init: InitFn = unsafe { sym(lib, c"VR_InitInternal2")? };
        let shutdown: ShutdownFn = unsafe { sym(lib, c"VR_ShutdownInternal")? };
        let get_interface: GetInterfaceFn = unsafe { sym(lib, c"VR_GetGenericInterface")? };
        let error_name: Option<ErrorNameFn> = unsafe { sym(lib, c"VR_GetVRInitErrorAsEnglishDescription").ok() };

        let mut err = 0i32;
        unsafe { init(&mut err, VR_APPLICATION_BACKGROUND, std::ptr::null()) };
        if err != 0 {
            let msg = error_name
                .map(|f| unsafe { CStr::from_ptr(f(err)) }.to_string_lossy().into_owned())
                .unwrap_or_default();
            unsafe { libc::dlclose(lib) };
            bail!("VR_InitInternal2(Background) failed ({err}: {msg})");
        }
        Ok(Self { lib, shutdown, get_interface })
    }

    pub fn interface(&self, version: &str) -> Option<*const *const c_void> {
        let name = CString::new(format!("FnTable:{version}")).ok()?;
        let mut err = 0i32;
        let ptr = unsafe { (self.get_interface)(name.as_ptr(), &mut err) };
        (err == 0 && !ptr.is_null()).then_some(ptr as *const *const c_void)
    }

    pub fn vulkan_extensions(&self) -> Result<Extensions> {
        let table = self
            .interface(COMPOSITOR)
            .context("SteamVR doesn't offer IVRCompositor_029")? as usize;
        let mut buf = vec![0u8; 4096];
        let instance = unsafe {
            let f: unsafe extern "C" fn(*mut c_char, u32) -> u32 =
                slot(table as *const *const c_void, SLOT_INSTANCE_EXTENSIONS);
            f(buf.as_mut_ptr().cast(), buf.len() as u32);
            extension_list(&buf)
        };
        Ok(Extensions {
            instance,
            device: Box::new(move |pdev| unsafe {
                let mut buf = vec![0u8; 4096];
                let f: unsafe extern "C" fn(*mut c_void, *mut c_char, u32) -> u32 =
                    slot(table as *const *const c_void, SLOT_DEVICE_EXTENSIONS);
                f(pdev.as_raw() as *mut c_void, buf.as_mut_ptr().cast(), buf.len() as u32);
                extension_list(&buf)
            }),
        })
    }

    pub fn find_overlay(&self, key: &str) -> Result<u64> {
        let overlay = self.interface(OVERLAY).context("IVROverlay_028 unavailable")?;
        let ckey = CString::new(key)?;
        let mut handle = 0u64;
        let err = unsafe {
            let f: unsafe extern "C" fn(*const c_char, *mut u64) -> i32 = slot(overlay, SLOT_FIND_OVERLAY);
            f(ckey.as_ptr(), &mut handle)
        };
        if err != 0 {
            bail!("FindOverlay({key:?}) returned overlay error {err}");
        }
        Ok(handle)
    }

    pub fn is_overlay_visible(&self, handle: u64) -> Result<bool> {
        let overlay = self.interface(OVERLAY).context("IVROverlay_028 unavailable")?;
        Ok(unsafe {
            let f: unsafe extern "C" fn(u64) -> bool = slot(overlay, SLOT_IS_OVERLAY_VISIBLE);
            f(handle)
        })
    }

    pub fn is_viewing_permitted(&self, handle: u64) -> Result<bool> {
        let view_if = self.interface(OVERLAY_VIEW).context("IVROverlayView_003 unavailable")?;
        Ok(unsafe {
            let f: unsafe extern "C" fn(u64) -> bool = slot(view_if, SLOT_IS_VIEWING_PERMITTED);
            f(handle)
        })
    }
}

impl Drop for OpenVr {
    fn drop(&mut self) {
        unsafe {
            (self.shutdown)();
            libc::dlclose(self.lib);
        }
    }
}

pub struct OverlayView {
    overlay_if: *const *const c_void,
    view_if: *const *const c_void,
    handle: u64,
    view: Box<OverlayViewData>,
    _device: Box<VulkanDevice>,
    native: Box<NativeDevice>,
    acquired: bool,
}

impl OverlayView {
    pub fn new(vr: &OpenVr, key: &str, gpu: &NativeHandles) -> Result<Self> {
        let overlay_if = vr.interface(OVERLAY).context("IVROverlay_028 unavailable")?;
        let view_if = vr.interface(OVERLAY_VIEW).context("IVROverlayView_003 unavailable")?;
        let handle = vr.find_overlay(key)?;

        let mut device = Box::new(VulkanDevice {
            instance: gpu.instance.as_raw() as *mut c_void,
            device: gpu.device.as_raw() as *mut c_void,
            physical_device: gpu.physical_device.as_raw() as *mut c_void,
            queue: gpu.queue.as_raw() as *mut c_void,
            queue_family: gpu.queue_family,
        });
        let native = Box::new(NativeDevice {
            handle: (&mut *device as *mut VulkanDevice).cast(),
            kind: DEVICE_VULKAN,
        });
        Ok(Self {
            overlay_if,
            view_if,
            handle,
            view: Box::new(unsafe { std::mem::zeroed() }),
            _device: device,
            native,
            acquired: false,
        })
    }

    pub fn overlay_handle(&self) -> u64 {
        self.handle
    }

    pub fn is_visible(&self) -> bool {
        unsafe {
            let f: unsafe extern "C" fn(u64) -> bool = slot(self.overlay_if, SLOT_IS_OVERLAY_VISIBLE);
            f(self.handle)
        }
    }

    pub fn is_viewing_permitted(&self) -> bool {
        unsafe {
            let f: unsafe extern "C" fn(u64) -> bool = slot(self.view_if, SLOT_IS_VIEWING_PERMITTED);
            f(self.handle)
        }
    }

    pub fn acquire(&mut self) -> Result<Option<AcquiredOverlayFrame>> {
        let err = unsafe {
            let f: unsafe extern "C" fn(u64, *mut NativeDevice, *mut OverlayViewData, u32) -> i32 =
                slot(self.view_if, SLOT_ACQUIRE_VIEW);
            f(
                self.handle,
                &mut *self.native,
                &mut *self.view,
                std::mem::size_of::<OverlayViewData>() as u32,
            )
        };
        if err != 0 {
            bail!("AcquireOverlayView returned overlay error {err}");
        }
        self.acquired = true;
        if self.view.texture.handle.is_null() {
            return Ok(None);
        }
        let data = unsafe { &*(self.view.texture.handle as *const VulkanTextureData) };
        let b = &self.view.bounds;
        let (tw, th) = (data.width as f32, data.height as f32);
        let origin = (
            (b.u_min.min(b.u_max) * tw).round() as i32,
            (b.v_min.min(b.v_max) * th).round() as i32,
        );
        let width = ((b.u_max - b.u_min).abs() * tw).round() as u32;
        let height = ((b.v_max - b.v_min).abs() * th).round() as u32;
        if data.image == 0 || width == 0 || height == 0 {
            return Ok(None);
        }
        Ok(Some(AcquiredOverlayFrame {
            image: vk::Image::from_raw(data.image),
            origin,
            width,
            height,
            tex_width: data.width,
            tex_height: data.height,
            format: vk::Format::from_raw(data.format as i32),
            bounds: [b.u_min, b.v_min, b.u_max, b.v_max],
            flip_y: b.v_min > b.v_max,
            sample_count: data.sample_count,
        }))
    }

    pub fn release(&mut self) {
        if self.acquired {
            unsafe {
                let f: unsafe extern "C" fn(*mut OverlayViewData) -> i32 = slot(self.view_if, SLOT_RELEASE_VIEW);
                let _ = f(&mut *self.view);
            }
            self.acquired = false;
        }
    }
}

impl Drop for OverlayView {
    fn drop(&mut self) {
        self.release();
    }
}
