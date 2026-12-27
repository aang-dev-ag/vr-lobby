//! Direct Qualcomm `iris` V4L2 stateful mplane H.264 decoder (`/dev/video-dec0`).
//! Exports decoded NV12 capture buffers via `VIDIOC_EXPBUF` as DMA-BUF fds for
//! zero-copy Turnip Vulkan import. Never touches `/dev/video99`.

use std::fs::{File, OpenOptions};
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use v4l2r::bindings as v4l2;

const BUF_TYPE_CAPTURE: u32 = 9; // VIDEO_CAPTURE_MPLANE
const BUF_TYPE_OUTPUT: u32 = 10; // VIDEO_OUTPUT_MPLANE
const MEMORY_MMAP: u32 = 1;
const V4L2_EVENT_SOURCE_CHANGE: u32 = 5;
const V4L2_DEC_CMD_STOP: u32 = 1;
const SEL_TGT_COMPOSE: u32 = 0x0100;
const CID_MIN_BUFFERS_FOR_CAPTURE: u32 = 0x0098_0927;
const BUF_FLAG_LAST: u32 = 0x0010_0000;

const OUTPUT_BUFFERS: u32 = 6;
const OUTPUT_SIZE_IMAGE: u32 = 4 * 1024 * 1024;

const fn ioc(dir: u32, nr: u32, size: usize) -> libc::c_ulong {
    ((dir << 30) | ((size as u32) << 16) | ((b'V' as u32) << 8) | nr) as libc::c_ulong
}
const R: u32 = 2;
const W: u32 = 1;
const RW: u32 = 3;

const VIDIOC_G_FMT: libc::c_ulong = ioc(RW, 4, std::mem::size_of::<v4l2::v4l2_format>());
const VIDIOC_S_FMT: libc::c_ulong = ioc(RW, 5, std::mem::size_of::<v4l2::v4l2_format>());
const VIDIOC_REQBUFS: libc::c_ulong = ioc(RW, 8, std::mem::size_of::<v4l2::v4l2_requestbuffers>());
const VIDIOC_QUERYBUF: libc::c_ulong = ioc(RW, 9, std::mem::size_of::<v4l2::v4l2_buffer>());
const VIDIOC_QBUF: libc::c_ulong = ioc(RW, 15, std::mem::size_of::<v4l2::v4l2_buffer>());
const VIDIOC_EXPBUF: libc::c_ulong = ioc(RW, 16, std::mem::size_of::<v4l2::v4l2_exportbuffer>());
const VIDIOC_DQBUF: libc::c_ulong = ioc(RW, 17, std::mem::size_of::<v4l2::v4l2_buffer>());
const VIDIOC_STREAMON: libc::c_ulong = ioc(W, 18, std::mem::size_of::<libc::c_int>());
const VIDIOC_STREAMOFF: libc::c_ulong = ioc(W, 19, std::mem::size_of::<libc::c_int>());
const VIDIOC_G_CTRL: libc::c_ulong = ioc(RW, 27, std::mem::size_of::<v4l2::v4l2_control>());
const VIDIOC_DQEVENT: libc::c_ulong = ioc(R, 89, std::mem::size_of::<v4l2::v4l2_event>());
const VIDIOC_SUBSCRIBE_EVENT: libc::c_ulong =
    ioc(W, 90, std::mem::size_of::<v4l2::v4l2_event_subscription>());
const VIDIOC_G_SELECTION: libc::c_ulong = ioc(RW, 94, std::mem::size_of::<v4l2::v4l2_selection>());
const VIDIOC_DECODER_CMD: libc::c_ulong =
    ioc(RW, 96, std::mem::size_of::<v4l2::v4l2_decoder_cmd>());

unsafe fn xioctl<T>(fd: RawFd, req: libc::c_ulong, arg: *mut T) -> io::Result<()> {
    loop {
        if libc::ioctl(fd, req, arg) == 0 {
            return Ok(());
        }
        let err = io::Error::last_os_error();
        if err.kind() != io::ErrorKind::Interrupted {
            return Err(err);
        }
    }
}

struct Mapping {
    ptr: *mut u8,
    len: usize,
}

impl Drop for Mapping {
    fn drop(&mut self) {
        if !self.ptr.is_null() && self.len > 0 {
            unsafe { libc::munmap(self.ptr.cast(), self.len) };
        }
    }
}

struct OutputSlot {
    map: Mapping,
    in_use: bool,
}

struct CaptureSlot {
    fd: OwnedFd,
    queued: bool,
}

#[derive(Clone, Copy, Debug)]
pub struct DecodeGeometry {
    pub coded_w: u32,
    pub coded_h: u32,
    pub crop_w: u32,
    pub crop_h: u32,
    pub y_stride: u32,
    pub uv_offset: u32,
    pub size: u32,
}

pub struct DecodedFrame {
    pub slot: usize,
    pub dmabuf_fd: RawFd,
    pub geom: DecodeGeometry,
    pub pts_us: u64,
}

fn default_decoder_path() -> Result<PathBuf> {
    for candidate in ["/dev/video-dec0", "/dev/video22"] {
        let p = PathBuf::from(candidate);
        if p.exists() {
            return Ok(p);
        }
    }
    bail!("no iris V4L2 decoder found (/dev/video-dec0 or /dev/video22)");
}

fn fourcc(code: &[u8; 4]) -> u32 {
    u32::from_le_bytes(*code)
}

pub struct Decoder {
    file: File,
    outputs: Vec<OutputSlot>,
    captures: Vec<CaptureSlot>,
    geometry: Option<DecodeGeometry>,
    output_streaming: bool,
    capture_streaming: bool,
    pending_reconfig: bool,
    generation: u64,
}

unsafe impl Send for Decoder {}

impl Decoder {
    pub fn open_h264(path: Option<&Path>) -> Result<Self> {
        let dev_path = match path {
            Some(p) => p.to_path_buf(),
            None => default_decoder_path()?,
        };
        if dev_path == Path::new("/dev/video99") {
            bail!("refusing to open /dev/video99 (passthrough privacy guardrail)");
        }
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(libc::O_NONBLOCK | libc::O_CLOEXEC)
            .open(&dev_path)
            .with_context(|| format!("opening {}", dev_path.display()))?;
        let fd = file.as_raw_fd();

        // Subscribe to dynamic resolution / source change events.
        let mut sub: v4l2::v4l2_event_subscription = unsafe { std::mem::zeroed() };
        sub.type_ = V4L2_EVENT_SOURCE_CHANGE;
        unsafe { xioctl(fd, VIDIOC_SUBSCRIBE_EVENT, &mut sub) }
            .context("subscribing to V4L2_EVENT_SOURCE_CHANGE")?;

        // Configure H.264 Annex-B OUTPUT_MPLANE.
        let mut fmt: v4l2::v4l2_format = unsafe { std::mem::zeroed() };
        fmt.type_ = BUF_TYPE_OUTPUT;
        unsafe {
            let mp = &mut fmt.fmt.pix_mp;
            mp.width = 1920;
            mp.height = 1080;
            mp.pixelformat = fourcc(b"H264");
            mp.field = 1; // NONE
            mp.num_planes = 1;
            mp.plane_fmt[0].sizeimage = OUTPUT_SIZE_IMAGE;
            xioctl(fd, VIDIOC_S_FMT, &mut fmt).context("setting H264 OUTPUT_MPLANE format")?;
        }

        let mut req: v4l2::v4l2_requestbuffers = unsafe { std::mem::zeroed() };
        req.count = OUTPUT_BUFFERS;
        req.type_ = BUF_TYPE_OUTPUT;
        req.memory = MEMORY_MMAP;
        unsafe { xioctl(fd, VIDIOC_REQBUFS, &mut req) }.context("REQBUFS output")?;
        if req.count == 0 {
            bail!("decoder returned 0 output buffers");
        }

        let mut outputs = Vec::with_capacity(req.count as usize);
        for i in 0..req.count {
            let mut plane: v4l2::v4l2_plane = unsafe { std::mem::zeroed() };
            let mut buf: v4l2::v4l2_buffer = unsafe { std::mem::zeroed() };
            buf.index = i;
            buf.type_ = BUF_TYPE_OUTPUT;
            buf.memory = MEMORY_MMAP;
            buf.length = 1;
            buf.m.planes = &mut plane;
            unsafe { xioctl(fd, VIDIOC_QUERYBUF, &mut buf) }.context("QUERYBUF output")?;
            let len = plane.length as usize;
            let off = unsafe { plane.m.mem_offset } as libc::off_t;
            let ptr = unsafe {
                libc::mmap(
                    std::ptr::null_mut(),
                    len,
                    libc::PROT_READ | libc::PROT_WRITE,
                    libc::MAP_SHARED,
                    fd,
                    off,
                )
            };
            if ptr == libc::MAP_FAILED {
                bail!("mmap output buffer {i} failed: {}", io::Error::last_os_error());
            }
            outputs.push(OutputSlot {
                map: Mapping {
                    ptr: ptr.cast(),
                    len,
                },
                in_use: false,
            });
        }

        let mut ty: libc::c_int = BUF_TYPE_OUTPUT as libc::c_int;
        unsafe { xioctl(fd, VIDIOC_STREAMON, &mut ty) }.context("STREAMON output")?;

        log::info!("iris H.264 decoder opened on {} ({} output slots)", dev_path.display(), outputs.len());
        Ok(Self {
            file,
            outputs,
            captures: Vec::new(),
            geometry: None,
            output_streaming: true,
            capture_streaming: false,
            pending_reconfig: false,
            generation: 0,
        })
    }

    pub fn geometry(&self) -> Option<DecodeGeometry> {
        self.geometry
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn capture_fds(&self) -> Vec<RawFd> {
        self.captures.iter().map(|c| c.fd.as_raw_fd()).collect()
    }

    fn reclaim_output_buffers(&mut self) {
        let fd = self.file.as_raw_fd();
        loop {
            let mut plane: v4l2::v4l2_plane = unsafe { std::mem::zeroed() };
            let mut buf: v4l2::v4l2_buffer = unsafe { std::mem::zeroed() };
            buf.type_ = BUF_TYPE_OUTPUT;
            buf.memory = MEMORY_MMAP;
            buf.length = 1;
            buf.m.planes = &mut plane;
            match unsafe { xioctl(fd, VIDIOC_DQBUF, &mut buf) } {
                Ok(()) => {
                    if let Some(slot) = self.outputs.get_mut(buf.index as usize) {
                        slot.in_use = false;
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                Err(_) => break,
            }
        }
    }

    pub fn push_access_unit(&mut self, data: &[u8], pts_us: u64) -> Result<bool> {
        self.reclaim_output_buffers();
        self.check_events()?;
        let Some(idx) = self.outputs.iter().position(|s| !s.in_use) else {
            return Ok(false);
        };
        let slot = &mut self.outputs[idx];
        if data.len() > slot.map.len {
            bail!(
                "H.264 AU size {} exceeds decoder buffer {}",
                data.len(),
                slot.map.len
            );
        }
        unsafe {
            std::ptr::copy_nonoverlapping(data.as_ptr(), slot.map.ptr, data.len());
        }
        let mut plane: v4l2::v4l2_plane = unsafe { std::mem::zeroed() };
        plane.bytesused = data.len() as u32;
        plane.length = slot.map.len as u32;
        let mut buf: v4l2::v4l2_buffer = unsafe { std::mem::zeroed() };
        buf.index = idx as u32;
        buf.type_ = BUF_TYPE_OUTPUT;
        buf.memory = MEMORY_MMAP;
        buf.length = 1;
        buf.m.planes = &mut plane;
        buf.timestamp.tv_sec = (pts_us / 1_000_000) as _;
        buf.timestamp.tv_usec = (pts_us % 1_000_000) as _;
        unsafe { xioctl(self.file.as_raw_fd(), VIDIOC_QBUF, &mut buf) }
            .context("QBUF output access unit")?;
        slot.in_use = true;
        Ok(true)
    }

    pub fn send_eos(&mut self) -> Result<()> {
        let mut cmd: v4l2::v4l2_decoder_cmd = unsafe { std::mem::zeroed() };
        cmd.cmd = V4L2_DEC_CMD_STOP;
        unsafe { xioctl(self.file.as_raw_fd(), VIDIOC_DECODER_CMD, &mut cmd) }
            .context("V4L2_DEC_CMD_STOP")?;
        Ok(())
    }

    fn check_events(&mut self) -> Result<()> {
        let fd = self.file.as_raw_fd();
        loop {
            let mut ev: v4l2::v4l2_event = unsafe { std::mem::zeroed() };
            match unsafe { xioctl(fd, VIDIOC_DQEVENT, &mut ev) } {
                Ok(()) => {
                    if ev.type_ == V4L2_EVENT_SOURCE_CHANGE {
                        log::info!("iris decoder SOURCE_CHANGE event");
                        if self.capture_streaming {
                            self.pending_reconfig = true;
                        } else {
                            self.configure_capture()?;
                        }
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                Err(_) => break,
            }
        }
        Ok(())
    }

    fn teardown_capture(&mut self) {
        let fd = self.file.as_raw_fd();
        if self.capture_streaming {
            let mut ty: libc::c_int = BUF_TYPE_CAPTURE as libc::c_int;
            let _ = unsafe { xioctl(fd, VIDIOC_STREAMOFF, &mut ty) };
            self.capture_streaming = false;
        }
        self.captures.clear();
        let mut req: v4l2::v4l2_requestbuffers = unsafe { std::mem::zeroed() };
        req.count = 0;
        req.type_ = BUF_TYPE_CAPTURE;
        req.memory = MEMORY_MMAP;
        let _ = unsafe { xioctl(fd, VIDIOC_REQBUFS, &mut req) };
    }

    fn configure_capture(&mut self) -> Result<()> {
        self.teardown_capture();
        let fd = self.file.as_raw_fd();

        let mut fmt: v4l2::v4l2_format = unsafe { std::mem::zeroed() };
        fmt.type_ = BUF_TYPE_CAPTURE;
        unsafe { xioctl(fd, VIDIOC_G_FMT, &mut fmt) }.context("G_FMT capture")?;
        unsafe {
            fmt.fmt.pix_mp.pixelformat = fourcc(b"NV12");
            xioctl(fd, VIDIOC_S_FMT, &mut fmt).context("S_FMT NV12 capture")?;
        }
        let (coded_w, coded_h, y_stride, size) = unsafe {
            let mp = &fmt.fmt.pix_mp;
            (
                mp.width,
                mp.height,
                mp.plane_fmt[0].bytesperline.max(mp.width),
                mp.plane_fmt[0].sizeimage,
            )
        };

        let mut sel: v4l2::v4l2_selection = unsafe { std::mem::zeroed() };
        sel.type_ = BUF_TYPE_CAPTURE;
        sel.target = SEL_TGT_COMPOSE;
        let (crop_w, crop_h) = match unsafe { xioctl(fd, VIDIOC_G_SELECTION, &mut sel) } {
            Ok(()) if sel.r.width > 0 && sel.r.height > 0 => (sel.r.width, sel.r.height),
            _ => (coded_w, coded_h),
        };
        let aligned_h = coded_h.next_multiple_of(32);
        let uv_offset = if size >= y_stride * aligned_h * 3 / 2 {
            y_stride * aligned_h
        } else {
            y_stride * coded_h
        };

        let mut ctrl = v4l2::v4l2_control {
            id: CID_MIN_BUFFERS_FOR_CAPTURE,
            value: 0,
        };
        let min_bufs = match unsafe { xioctl(fd, VIDIOC_G_CTRL, &mut ctrl) } {
            Ok(()) if ctrl.value > 0 => ctrl.value as u32,
            _ => 4,
        };
        let count = (min_bufs + 4).clamp(6, 16);

        let mut req: v4l2::v4l2_requestbuffers = unsafe { std::mem::zeroed() };
        req.count = count;
        req.type_ = BUF_TYPE_CAPTURE;
        req.memory = MEMORY_MMAP;
        unsafe { xioctl(fd, VIDIOC_REQBUFS, &mut req) }.context("REQBUFS capture")?;
        if req.count == 0 {
            bail!("decoder returned 0 capture buffers");
        }

        let mut captures = Vec::with_capacity(req.count as usize);
        for i in 0..req.count {
            let mut exp: v4l2::v4l2_exportbuffer = unsafe { std::mem::zeroed() };
            exp.type_ = BUF_TYPE_CAPTURE;
            exp.index = i;
            exp.plane = 0;
            exp.flags = (libc::O_CLOEXEC | libc::O_RDONLY) as u32;
            unsafe { xioctl(fd, VIDIOC_EXPBUF, &mut exp) }
                .with_context(|| format!("EXPBUF capture slot {i}"))?;
            let owned = unsafe { OwnedFd::from_raw_fd(exp.fd) };

            let mut plane: v4l2::v4l2_plane = unsafe { std::mem::zeroed() };
            let mut buf: v4l2::v4l2_buffer = unsafe { std::mem::zeroed() };
            buf.index = i;
            buf.type_ = BUF_TYPE_CAPTURE;
            buf.memory = MEMORY_MMAP;
            buf.length = 1;
            buf.m.planes = &mut plane;
            unsafe { xioctl(fd, VIDIOC_QBUF, &mut buf) }
                .with_context(|| format!("initial QBUF capture slot {i}"))?;
            captures.push(CaptureSlot {
                fd: owned,
                queued: true,
            });
        }

        let mut ty: libc::c_int = BUF_TYPE_CAPTURE as libc::c_int;
        unsafe { xioctl(fd, VIDIOC_STREAMON, &mut ty) }.context("STREAMON capture")?;
        self.captures = captures;
        self.capture_streaming = true;
        self.pending_reconfig = false;
        self.generation += 1;
        self.geometry = Some(DecodeGeometry {
            coded_w,
            coded_h,
            crop_w,
            crop_h,
            y_stride,
            uv_offset,
            size,
        });
        log::info!(
            "iris decoder capture ready: coded={}x{} crop={}x{} stride={} uv_off={} size={} bufs={}",
            coded_w,
            coded_h,
            crop_w,
            crop_h,
            y_stride,
            uv_offset,
            size,
            self.captures.len()
        );
        Ok(())
    }

    pub fn poll_frame(&mut self) -> Result<Option<DecodedFrame>> {
        self.reclaim_output_buffers();
        self.check_events()?;
        if !self.capture_streaming {
            return Ok(None);
        }
        let fd = self.file.as_raw_fd();
        let mut plane: v4l2::v4l2_plane = unsafe { std::mem::zeroed() };
        let mut buf: v4l2::v4l2_buffer = unsafe { std::mem::zeroed() };
        buf.type_ = BUF_TYPE_CAPTURE;
        buf.memory = MEMORY_MMAP;
        buf.length = 1;
        buf.m.planes = &mut plane;
        match unsafe { xioctl(fd, VIDIOC_DQBUF, &mut buf) } {
            Ok(()) => {
                if (buf.flags & BUF_FLAG_LAST) != 0 && self.pending_reconfig {
                    self.configure_capture()?;
                    return Ok(None);
                }
                let slot = buf.index as usize;
                let Some(cap) = self.captures.get_mut(slot) else {
                    return Ok(None);
                };
                cap.queued = false;
                let Some(geom) = self.geometry else {
                    return Ok(None);
                };
                let pts_us = (buf.timestamp.tv_sec as u64)
                    .saturating_mul(1_000_000)
                    .saturating_add(buf.timestamp.tv_usec as u64);
                if plane.bytesused == 0 {
                    self.release_frame(slot)?;
                    return Ok(None);
                }
                Ok(Some(DecodedFrame {
                    slot,
                    dmabuf_fd: cap.fd.as_raw_fd(),
                    geom,
                    pts_us,
                }))
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => Ok(None),
            Err(e) => Err(e).context("DQBUF capture"),
        }
    }

    pub fn release_frame(&mut self, slot: usize) -> Result<()> {
        let Some(cap) = self.captures.get_mut(slot) else {
            return Ok(());
        };
        if cap.queued {
            return Ok(());
        }
        let mut plane: v4l2::v4l2_plane = unsafe { std::mem::zeroed() };
        let mut buf: v4l2::v4l2_buffer = unsafe { std::mem::zeroed() };
        buf.index = slot as u32;
        buf.type_ = BUF_TYPE_CAPTURE;
        buf.memory = MEMORY_MMAP;
        buf.length = 1;
        buf.m.planes = &mut plane;
        unsafe { xioctl(self.file.as_raw_fd(), VIDIOC_QBUF, &mut buf) }
            .with_context(|| format!("re-QBUF capture slot {slot}"))?;
        cap.queued = true;
        Ok(())
    }
}

impl Drop for Decoder {
    fn drop(&mut self) {
        let fd = self.file.as_raw_fd();
        if self.output_streaming {
            let mut cmd: v4l2::v4l2_decoder_cmd = unsafe { std::mem::zeroed() };
            cmd.cmd = V4L2_DEC_CMD_STOP;
            let _ = unsafe { xioctl(fd, VIDIOC_DECODER_CMD, &mut cmd) };
            let mut ty: libc::c_int = BUF_TYPE_OUTPUT as libc::c_int;
            let _ = unsafe { xioctl(fd, VIDIOC_STREAMOFF, &mut ty) };
            self.output_streaming = false;
        }
        self.teardown_capture();
        self.outputs.clear();
    }
}

/// Splits an Annex-B H.264 byte stream into Access Units starting at SPS (7), PPS (8),
/// IDR (5), or non-IDR slice (1) boundaries for smoke testing.
pub fn split_annex_b_access_units(stream: &[u8]) -> Vec<Vec<u8>> {
    let mut starts = Vec::new();
    let mut i = 0;
    while i + 3 < stream.len() {
        if stream[i] == 0 && stream[i + 1] == 0 {
            if stream[i + 2] == 1 {
                starts.push((i, stream[i + 3] & 0x1f));
                i += 4;
                continue;
            }
            if i + 4 < stream.len() && stream[i + 2] == 0 && stream[i + 3] == 1 {
                starts.push((i, stream[i + 4] & 0x1f));
                i += 5;
                continue;
            }
        }
        i += 1;
    }
    let mut aus = Vec::new();
    let mut au_start: Option<usize> = None;
    let mut seen_vcl = false;
    for &(pos, nal_type) in &starts {
        let is_vcl = nal_type == 1 || nal_type == 5;
        let is_param = nal_type == 7 || nal_type == 8 || nal_type == 9;
        match au_start {
            None => au_start = Some(pos),
            Some(s) => {
                if (is_param && seen_vcl) || (is_vcl && seen_vcl) {
                    aus.push(stream[s..pos].to_vec());
                    au_start = Some(pos);
                    seen_vcl = false;
                }
            }
        }
        if is_vcl {
            seen_vcl = true;
        }
    }
    if let Some(s) = au_start {
        if s < stream.len() {
            aus.push(stream[s..].to_vec());
        }
    }
    aus
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_annex_b_stream_into_access_units() {
        let data = [
            0, 0, 0, 1, 0x67, 0x42, // SPS
            0, 0, 0, 1, 0x68, 0xce, // PPS
            0, 0, 0, 1, 0x65, 0x88, // IDR
            0, 0, 0, 1, 0x41, 0x9a, // P-slice
        ];
        let aus = split_annex_b_access_units(&data);
        assert_eq!(aus.len(), 2);
        assert_eq!(aus[0].len(), 18);
        assert_eq!(aus[1].len(), 6);
    }
}
