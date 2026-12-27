//! Zero-copy XWayland `:0` window capture via XComposite + DRI3 v1.2 DMA-BUF.
//! Dynamically links system `libxcb`, `libxcb-composite`, and `libxcb-dri3`.

use std::ffi::{c_char, c_int, c_void, CString};
use std::os::fd::{FromRawFd, OwnedFd};

use anyhow::{bail, Result};

const XCB_ATOM_CARDINAL: u32 = 6;
const XCB_ATOM_ANY: u32 = 0;

#[repr(C)]
#[derive(Copy, Clone)]
struct XcbCookie {
    sequence: u32,
}

#[repr(C)]
struct XcbGenericError {
    response_type: u8,
    error_code: u8,
    sequence: u16,
    resource_id: u32,
    minor_code: u16,
    major_code: u8,
    pad0: u8,
    pad: [u32; 5],
    full_sequence: u32,
}

#[repr(C)]
struct XcbScreen {
    root: u32,
}

#[repr(C)]
struct XcbScreenIterator {
    data: *mut XcbScreen,
    rem: c_int,
    index: c_int,
}

#[repr(C)]
struct XcbInternAtomReply {
    response_type: u8,
    pad0: u8,
    sequence: u16,
    length: u32,
    atom: u32,
}

#[repr(C)]
struct XcbGetGeometryReply {
    response_type: u8,
    depth: u8,
    sequence: u16,
    length: u32,
    root: u32,
    x: i16,
    y: i16,
    width: u16,
    height: u16,
    border_width: u16,
    pad0: [u8; 2],
}

#[repr(C)]
struct XcbDri3BuffersFromPixmapReply {
    response_type: u8,
    nfd: u8,
    sequence: u16,
    length: u32,
    width: u16,
    height: u16,
    pad0: [u8; 4],
    modifier: u64,
    depth: u8,
    bpp: u8,
    pad1: [u8; 6],
}

#[link(name = "xcb")]
extern "C" {
    fn xcb_connect(displayname: *const c_char, screenp: *mut c_int) -> *mut c_void;
    fn xcb_disconnect(c: *mut c_void);
    fn xcb_connection_has_error(c: *mut c_void) -> c_int;
    fn xcb_get_setup(c: *mut c_void) -> *const c_void;
    fn xcb_setup_roots_iterator(r: *const c_void) -> XcbScreenIterator;
    fn xcb_query_tree(c: *mut c_void, window: u32) -> XcbCookie;
    fn xcb_query_tree_reply(c: *mut c_void, cookie: XcbCookie, e: *mut *mut XcbGenericError) -> *mut c_void;
    fn xcb_query_tree_children(r: *const c_void) -> *mut u32;
    fn xcb_query_tree_children_length(r: *const c_void) -> c_int;
    fn xcb_intern_atom(c: *mut c_void, only_if_exists: u8, name_len: u16, name: *const c_char) -> XcbCookie;
    fn xcb_intern_atom_reply(
        c: *mut c_void,
        cookie: XcbCookie,
        e: *mut *mut XcbGenericError,
    ) -> *mut XcbInternAtomReply;
    fn xcb_get_property(
        c: *mut c_void,
        delete: u8,
        window: u32,
        property: u32,
        ty: u32,
        long_offset: u32,
        long_length: u32,
    ) -> XcbCookie;
    fn xcb_get_property_reply(c: *mut c_void, cookie: XcbCookie, e: *mut *mut XcbGenericError) -> *mut c_void;
    fn xcb_get_property_value(r: *const c_void) -> *mut c_void;
    fn xcb_get_property_value_length(r: *const c_void) -> c_int;
    fn xcb_get_geometry(c: *mut c_void, drawable: u32) -> XcbCookie;
    fn xcb_get_geometry_reply(
        c: *mut c_void,
        cookie: XcbCookie,
        e: *mut *mut XcbGenericError,
    ) -> *mut XcbGetGeometryReply;
    fn xcb_generate_id(c: *mut c_void) -> u32;
    fn xcb_free_pixmap(c: *mut c_void, pixmap: u32) -> XcbCookie;
    fn xcb_flush(c: *mut c_void) -> c_int;
    fn xcb_request_check(c: *mut c_void, cookie: XcbCookie) -> *mut XcbGenericError;
}

#[link(name = "xcb-composite")]
extern "C" {
    fn xcb_composite_query_version(c: *mut c_void, client_major: u32, client_minor: u32) -> XcbCookie;
    fn xcb_composite_query_version_reply(
        c: *mut c_void,
        cookie: XcbCookie,
        e: *mut *mut XcbGenericError,
    ) -> *mut c_void;
    fn xcb_composite_name_window_pixmap_checked(c: *mut c_void, window: u32, pixmap: u32) -> XcbCookie;
}

#[link(name = "xcb-dri3")]
extern "C" {
    fn xcb_dri3_query_version(c: *mut c_void, major: u32, minor: u32) -> XcbCookie;
    fn xcb_dri3_query_version_reply(
        c: *mut c_void,
        cookie: XcbCookie,
        e: *mut *mut XcbGenericError,
    ) -> *mut c_void;
    fn xcb_dri3_buffers_from_pixmap(c: *mut c_void, pixmap: u32) -> XcbCookie;
    fn xcb_dri3_buffers_from_pixmap_reply(
        c: *mut c_void,
        cookie: XcbCookie,
        e: *mut *mut XcbGenericError,
    ) -> *mut XcbDri3BuffersFromPixmapReply;
    fn xcb_dri3_buffers_from_pixmap_reply_fds(
        c: *mut c_void,
        reply: *mut XcbDri3BuffersFromPixmapReply,
    ) -> *mut c_int;
    fn xcb_dri3_buffers_from_pixmap_strides(reply: *const XcbDri3BuffersFromPixmapReply) -> *mut u32;
    fn xcb_dri3_buffers_from_pixmap_offsets(reply: *const XcbDri3BuffersFromPixmapReply) -> *mut u32;
}

pub struct DmabufPlane {
    pub fd: OwnedFd,
    pub stride: u32,
    pub offset: u32,
}

pub struct Dri3Dmabuf {
    pub width: u32,
    pub height: u32,
    pub depth: u8,
    pub bpp: u8,
    pub modifier: u64,
    pub planes: Vec<DmabufPlane>,
}

pub struct X11Dri3 {
    conn: *mut c_void,
    root: u32,
}

impl X11Dri3 {
    pub fn connect(display: &str) -> Result<Self> {
        let cdisp = CString::new(display)?;
        let mut screen_num = 0;
        let conn = unsafe { xcb_connect(cdisp.as_ptr(), &mut screen_num) };
        if conn.is_null() || unsafe { xcb_connection_has_error(conn) } != 0 {
            if !conn.is_null() {
                unsafe { xcb_disconnect(conn) };
            }
            bail!("failed to connect to X11 display {display}");
        }
        let setup = unsafe { xcb_get_setup(conn) };
        let iter = unsafe { xcb_setup_roots_iterator(setup) };
        if iter.rem == 0 || iter.data.is_null() {
            unsafe { xcb_disconnect(conn) };
            bail!("X11 display {display} returned no root screen");
        }
        let root = unsafe { (*iter.data).root };

        unsafe {
            let mut err: *mut XcbGenericError = std::ptr::null_mut();
            let comp = xcb_composite_query_version_reply(conn, xcb_composite_query_version(conn, 0, 4), &mut err);
            if comp.is_null() {
                let code = if !err.is_null() {
                    let c = (*err).error_code;
                    libc::free(err.cast());
                    c
                } else {
                    0
                };
                xcb_disconnect(conn);
                bail!("Composite 0.4 unavailable on {display} (error {code})");
            }
            libc::free(comp);

            let mut err: *mut XcbGenericError = std::ptr::null_mut();
            let dri3 = xcb_dri3_query_version_reply(conn, xcb_dri3_query_version(conn, 1, 2), &mut err);
            if dri3.is_null() {
                let code = if !err.is_null() {
                    let c = (*err).error_code;
                    libc::free(err.cast());
                    c
                } else {
                    0
                };
                xcb_disconnect(conn);
                bail!("DRI3 1.2 unavailable on {display} (error {code})");
            }
            libc::free(dri3);
        }

        Ok(Self { conn, root })
    }

    fn intern_atom(&self, name: &str) -> Result<u32> {
        let mut err: *mut XcbGenericError = std::ptr::null_mut();
        let reply = unsafe {
            xcb_intern_atom_reply(
                self.conn,
                xcb_intern_atom(self.conn, 1, name.len() as u16, name.as_ptr().cast()),
                &mut err,
            )
        };
        if !err.is_null() {
            unsafe { libc::free(err.cast()) };
        }
        if reply.is_null() {
            bail!("xcb_intern_atom({name}) failed");
        }
        let atom = unsafe { (*reply).atom };
        unsafe { libc::free(reply.cast()) };
        Ok(atom)
    }

    fn get_property_bytes(&self, win: u32, prop: u32, ty: u32) -> Vec<u8> {
        if prop == 0 {
            return Vec::new();
        }
        let mut err: *mut XcbGenericError = std::ptr::null_mut();
        let reply = unsafe {
            xcb_get_property_reply(self.conn, xcb_get_property(self.conn, 0, win, prop, ty, 0, 256), &mut err)
        };
        if !err.is_null() {
            unsafe { libc::free(err.cast()) };
        }
        if reply.is_null() {
            return Vec::new();
        }
        let len = unsafe { xcb_get_property_value_length(reply) };
        let out = if len > 0 {
            let ptr = unsafe { xcb_get_property_value(reply) as *const u8 };
            unsafe { std::slice::from_raw_parts(ptr, len as usize).to_vec() }
        } else {
            Vec::new()
        };
        unsafe { libc::free(reply) };
        out
    }

    fn get_geometry(&self, win: u32) -> Option<(u16, u16)> {
        let mut err: *mut XcbGenericError = std::ptr::null_mut();
        let reply = unsafe { xcb_get_geometry_reply(self.conn, xcb_get_geometry(self.conn, win), &mut err) };
        if !err.is_null() {
            unsafe { libc::free(err.cast()) };
        }
        if reply.is_null() {
            return None;
        }
        let dims = unsafe { ((*reply).width, (*reply).height) };
        unsafe { libc::free(reply.cast()) };
        Some(dims)
    }

    /// Finds the top-level Steam UI window on `:0`, preferring an exact match
    /// on `STEAM_GAMESCOPE_VROVERLAY_TARGET == (handle_lo, handle_hi)` and
    /// falling back to `_NET_WM_NAME == "SteamVR"` with size >= 640x360.
    pub fn find_steam_ui_window(&self, overlay_handle: Option<u64>) -> Result<u32> {
        let target_atom = self.intern_atom("STEAM_GAMESCOPE_VROVERLAY_TARGET").unwrap_or(0);
        let name_atom = self.intern_atom("_NET_WM_NAME").unwrap_or(0);

        let mut err: *mut XcbGenericError = std::ptr::null_mut();
        let tree = unsafe { xcb_query_tree_reply(self.conn, xcb_query_tree(self.conn, self.root), &mut err) };
        if !err.is_null() {
            unsafe { libc::free(err.cast()) };
        }
        if tree.is_null() {
            bail!("xcb_query_tree(root) failed");
        }
        let children: Vec<u32> = unsafe {
            let ptr = xcb_query_tree_children(tree);
            let len = xcb_query_tree_children_length(tree).max(0) as usize;
            let slice = std::slice::from_raw_parts(ptr, len).to_vec();
            libc::free(tree);
            slice
        };

        let mut targeted_fallback = None;
        let mut fallback = None;
        for win in children {
            let target_bytes = self.get_property_bytes(win, target_atom, XCB_ATOM_CARDINAL);
            if let Some(handle) = overlay_handle {
                if target_bytes.len() >= 8 {
                    let lo = u32::from_ne_bytes(target_bytes[0..4].try_into().unwrap());
                    let hi = u32::from_ne_bytes(target_bytes[4..8].try_into().unwrap());
                    if lo == (handle as u32) && hi == ((handle >> 32) as u32) {
                        log::info!("matched Steam UI window {win:#x} via STEAM_GAMESCOPE_VROVERLAY_TARGET=({lo}, {hi})");
                        return Ok(win);
                    }
                }
            }
            if targeted_fallback.is_none() || fallback.is_none() {
                let name_bytes = self.get_property_bytes(win, name_atom, XCB_ATOM_ANY);
                if let Ok(name) = std::str::from_utf8(&name_bytes) {
                    if name.trim_end_matches('\0') == "SteamVR" {
                        if let Some((w, h)) = self.get_geometry(win) {
                            if w >= 640 && h >= 360 {
                                if target_bytes.len() >= 8 && targeted_fallback.is_none() {
                                    targeted_fallback = Some(win);
                                } else if fallback.is_none() {
                                    fallback = Some(win);
                                }
                            }
                        }
                    }
                }
            }
        }

        if let Some(win) = targeted_fallback {
            log::info!("matched Steam UI window {win:#x} via _NET_WM_NAME=\"SteamVR\" + STEAM_GAMESCOPE_VROVERLAY_TARGET");
            return Ok(win);
        }
        if let Some(win) = fallback {
            log::info!("matched Steam UI window {win:#x} via _NET_WM_NAME=\"SteamVR\" fallback");
            return Ok(win);
        }
        bail!("could not find Steam UI window on X11 display")
    }

    pub fn grab_dmabuf(&self, win: u32) -> Result<Dri3Dmabuf> {
        unsafe {
            let pm = xcb_generate_id(self.conn);
            let err = xcb_request_check(self.conn, xcb_composite_name_window_pixmap_checked(self.conn, win, pm));
            if !err.is_null() {
                let code = (*err).error_code;
                libc::free(err.cast());
                bail!("xcb_composite_name_window_pixmap({win:#x}) failed (X11 error {code})");
            }

            let mut derr: *mut XcbGenericError = std::ptr::null_mut();
            let reply = xcb_dri3_buffers_from_pixmap_reply(self.conn, xcb_dri3_buffers_from_pixmap(self.conn, pm), &mut derr);
            let _ = xcb_free_pixmap(self.conn, pm);
            let _ = xcb_flush(self.conn);

            if reply.is_null() {
                let code = if !derr.is_null() {
                    let c = (*derr).error_code;
                    libc::free(derr.cast());
                    c
                } else {
                    0
                };
                bail!("xcb_dri3_buffers_from_pixmap({win:#x}) failed (X11 error {code})");
            }
            if !derr.is_null() {
                libc::free(derr.cast());
            }

            let nfd = (*reply).nfd as usize;
            let fds_ptr = xcb_dri3_buffers_from_pixmap_reply_fds(self.conn, reply);
            let strides_ptr = xcb_dri3_buffers_from_pixmap_strides(reply);
            let offsets_ptr = xcb_dri3_buffers_from_pixmap_offsets(reply);

            let mut planes = Vec::with_capacity(nfd);
            for i in 0..nfd {
                planes.push(DmabufPlane {
                    fd: OwnedFd::from_raw_fd(*fds_ptr.add(i)),
                    stride: *strides_ptr.add(i),
                    offset: *offsets_ptr.add(i),
                });
            }
            let out = Dri3Dmabuf {
                width: (*reply).width as u32,
                height: (*reply).height as u32,
                depth: (*reply).depth,
                bpp: (*reply).bpp,
                modifier: (*reply).modifier,
                planes,
            };
            libc::free(reply.cast());
            Ok(out)
        }
    }
}

impl Drop for X11Dri3 {
    fn drop(&mut self) {
        if !self.conn.is_null() {
            unsafe { xcb_disconnect(self.conn) };
            self.conn = std::ptr::null_mut();
        }
    }
}
