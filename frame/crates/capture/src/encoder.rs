//! Direct Qualcomm `iris` V4L2 stateful mplane H.264 encoder (`/dev/video-enc0`).
//! Adapted from MIT-licensed `framecorder/src/encoder.rs` with WebRTC controls
//! verified on Steam Frame (`iris_driver 7.2.0`): CBR, `prepend_sps_and_pps_to_idr`,
//! `video_b_frames=0`, and `force_key_frame`.

use std::fs::{File, OpenOptions};
use std::io;
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use v4l2r::bindings as v4l2;

use crate::gpu::Nv12Layout;

const BUF_TYPE_CAPTURE: u32 = 9; // VIDEO_CAPTURE_MPLANE
const BUF_TYPE_OUTPUT: u32 = 10; // VIDEO_OUTPUT_MPLANE
const BUF_TYPE_OUTPUT_SINGLE: u32 = 2;
const MEMORY_MMAP: u32 = 1;
const MEMORY_DMABUF: u32 = 4;
const FIELD_NONE: u32 = 1;
const BUF_FLAG_KEYFRAME: u32 = 0x8;
const BUF_FLAG_ERROR: u32 = 0x40;
const BUF_FLAG_LAST: u32 = 0x0010_0000;
const ENC_CMD_STOP: u32 = 1;
const SEL_TGT_CROP: u32 = 0;

const COLORSPACE_REC709: u32 = 3;
const YCBCR_ENC_709: u8 = 2;
const QUANTIZATION_LIM_RANGE: u8 = 2;
const XFER_FUNC_709: u8 = 1;

const CID_B_FRAMES: u32 = 0x0099_09ca;
const CID_GOP_SIZE: u32 = 0x0099_09cb;
const CID_BITRATE_MODE: u32 = 0x0099_09ce;
const CID_BITRATE: u32 = 0x0099_09cf;
const CID_BITRATE_PEAK: u32 = 0x0099_09d0;
const CID_FRAME_RC_ENABLE: u32 = 0x0099_09d7;
const CID_HEADER_MODE: u32 = 0x0099_09d8;
const CID_FORCE_KEY_FRAME: u32 = 0x0099_09e5;
const CID_H264_LEVEL: u32 = 0x0099_0a67;
const CID_H264_PROFILE: u32 = 0x0099_0a6b;
const CID_PREPEND_SPSPPS_TO_IDR: u32 = 0x0099_0b84;

const CAPTURE_BUFFERS: u32 = 4;
const STOP_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum H264Profile {
    ConstrainedBaseline,
    High,
}

impl H264Profile {
    fn v4l2_value(self) -> i32 {
        match self {
            H264Profile::ConstrainedBaseline => 1,
            H264Profile::High => 4,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Config {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate: u32,
    pub profile: H264Profile,
}

pub struct Packet<'a> {
    pub data: &'a [u8],
    pub pts_us: u64,
    pub key: bool,
}

#[derive(Clone, Debug, Default)]
pub struct ControlReport {
    pub cbr_accepted: bool,
    pub prepend_spspps_accepted: bool,
    pub profile_accepted: bool,
}

struct Mapping {
    ptr: *mut u8,
    len: usize,
}

impl Drop for Mapping {
    fn drop(&mut self) {
        unsafe { libc::munmap(self.ptr.cast(), self.len) };
    }
}

pub struct Encoder {
    file: File,
    layout: Nv12Layout,
    outputs: Vec<bool>,
    captures: Vec<Mapping>,
    streaming: bool,
    pub controls: ControlReport,
}

unsafe impl Send for Encoder {}

const fn ioc(dir: u32, nr: u32, size: usize) -> libc::c_ulong {
    ((dir << 30) | ((size as u32) << 16) | ((b'V' as u32) << 8) | nr) as libc::c_ulong
}
const RW: u32 = 3;
const W: u32 = 1;
const VIDIOC_S_FMT: libc::c_ulong = ioc(RW, 5, std::mem::size_of::<v4l2::v4l2_format>());
const VIDIOC_REQBUFS: libc::c_ulong = ioc(RW, 8, std::mem::size_of::<v4l2::v4l2_requestbuffers>());
const VIDIOC_QUERYBUF: libc::c_ulong = ioc(RW, 9, std::mem::size_of::<v4l2::v4l2_buffer>());
const VIDIOC_QBUF: libc::c_ulong = ioc(RW, 15, std::mem::size_of::<v4l2::v4l2_buffer>());
const VIDIOC_DQBUF: libc::c_ulong = ioc(RW, 17, std::mem::size_of::<v4l2::v4l2_buffer>());
const VIDIOC_STREAMON: libc::c_ulong = ioc(W, 18, std::mem::size_of::<libc::c_int>());
const VIDIOC_STREAMOFF: libc::c_ulong = ioc(W, 19, std::mem::size_of::<libc::c_int>());
const VIDIOC_S_PARM: libc::c_ulong = ioc(RW, 22, std::mem::size_of::<v4l2::v4l2_streamparm>());
const VIDIOC_S_CTRL: libc::c_ulong = ioc(RW, 28, std::mem::size_of::<v4l2::v4l2_control>());
const VIDIOC_ENCODER_CMD: libc::c_ulong = ioc(RW, 77, std::mem::size_of::<EncoderCmd>());
const VIDIOC_S_SELECTION: libc::c_ulong = ioc(RW, 95, std::mem::size_of::<v4l2::v4l2_selection>());

#[repr(C)]
#[derive(Default)]
struct EncoderCmd {
    cmd: u32,
    flags: u32,
    data: [u32; 8],
}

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

fn set_crop(fd: RawFd, width: u32, height: u32) -> Result<()> {
    let mut last = None;
    for ty in [BUF_TYPE_OUTPUT, BUF_TYPE_OUTPUT_SINGLE] {
        let mut sel: v4l2::v4l2_selection = unsafe { std::mem::zeroed() };
        sel.type_ = ty;
        sel.target = SEL_TGT_CROP;
        sel.r.width = width;
        sel.r.height = height;
        match unsafe { xioctl(fd, VIDIOC_S_SELECTION, &mut sel) } {
            Ok(()) if sel.r.width == width && sel.r.height == height => return Ok(()),
            Ok(()) => bail!("encoder cropped to {}x{} instead of {width}x{height}", sel.r.width, sel.r.height),
            Err(e) => last = Some(e),
        }
    }
    Err(last.unwrap()).context("setting encoder crop")
}

fn peak_bitrate(bitrate: u32) -> u32 {
    (bitrate as u64 * 3 / 2).min(245_000_000) as u32
}

pub fn h264_level(width: u32, height: u32, fps: u32, peak_kbps: u32) -> i32 {
    const LEVELS: [(i32, u64, u64, u32); 5] = [
        (12, 8_192, 245_760, 62_500),     // 4.1
        (13, 8_704, 522_240, 62_500),     // 4.2
        (14, 22_080, 589_824, 168_750),   // 5
        (15, 36_864, 983_040, 300_000),   // 5.1
        (16, 36_864, 2_073_600, 300_000), // 5.2
    ];
    let mbs = width.div_ceil(16) as u64 * height.div_ceil(16) as u64;
    let rate = mbs * fps as u64;
    LEVELS
        .iter()
        .find(|&&(_, max_fs, max_rate, max_kbps)| mbs <= max_fs && rate <= max_rate && peak_kbps <= max_kbps)
        .map_or(16, |l| l.0)
}

/// Scans an H.264 Annex-B byte stream and returns the NAL unit types present.
pub fn parse_nal_types(data: &[u8]) -> Vec<u8> {
    let mut nals = Vec::new();
    let mut i = 0;
    while i + 3 < data.len() {
        if data[i] == 0 && data[i + 1] == 0 {
            if data[i + 2] == 1 {
                nals.push(data[i + 3] & 0x1f);
                i += 4;
                continue;
            }
            if i + 4 < data.len() && data[i + 2] == 0 && data[i + 3] == 1 {
                nals.push(data[i + 4] & 0x1f);
                i += 5;
                continue;
            }
        }
        i += 1;
    }
    nals
}

pub fn find_device() -> Result<PathBuf> {
    let link = Path::new("/dev/video-enc0");
    if link.exists() {
        return Ok(link.into());
    }
    for entry in std::fs::read_dir("/sys/class/video4linux")? {
        let entry = entry?;
        let name = std::fs::read_to_string(entry.path().join("name")).unwrap_or_default();
        if name.contains("encoder") {
            return Ok(Path::new("/dev").join(entry.file_name()));
        }
    }
    bail!("no Qualcomm iris hardware video encoder found")
}

impl Encoder {
    pub fn open(path: &Path, cfg: Config, output_buffers: u32) -> Result<Self> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(libc::O_NONBLOCK | libc::O_CLOEXEC)
            .open(path)
            .with_context(|| format!("opening encoder {}", path.display()))?;
        let fd = file.as_raw_fd();

        unsafe {
            let mut fmt: v4l2::v4l2_format = std::mem::zeroed();
            fmt.type_ = BUF_TYPE_CAPTURE;
            fmt.fmt.pix_mp.width = cfg.width;
            fmt.fmt.pix_mp.height = cfg.height;
            fmt.fmt.pix_mp.pixelformat = u32::from_le_bytes(*b"H264");
            fmt.fmt.pix_mp.field = FIELD_NONE;
            fmt.fmt.pix_mp.num_planes = 1;
            xioctl(fd, VIDIOC_S_FMT, &mut fmt).context("setting H264 coded format")?;
            if fmt.fmt.pix_mp.pixelformat != u32::from_le_bytes(*b"H264") {
                bail!("encoder refused H264 format");
            }

            let mut fmt: v4l2::v4l2_format = std::mem::zeroed();
            fmt.type_ = BUF_TYPE_OUTPUT;
            let pix = &mut fmt.fmt.pix_mp;
            pix.width = cfg.width;
            pix.height = cfg.height;
            pix.pixelformat = u32::from_le_bytes(*b"NV12");
            pix.field = FIELD_NONE;
            pix.num_planes = 1;
            pix.colorspace = COLORSPACE_REC709;
            pix.__bindgen_anon_1.ycbcr_enc = YCBCR_ENC_709;
            pix.quantization = QUANTIZATION_LIM_RANGE;
            pix.xfer_func = XFER_FUNC_709;
            xioctl(fd, VIDIOC_S_FMT, &mut fmt).context("setting NV12 raw format")?;

            let pix = fmt.fmt.pix_mp;
            let (got_w, got_h) = (pix.width, pix.height);
            if got_w < cfg.width || got_h < cfg.height {
                bail!("encoder returned {got_w}x{got_h} < {}x{}", cfg.width, cfg.height);
            }
            if (got_w, got_h) != (cfg.width, cfg.height) {
                set_crop(fd, cfg.width, cfg.height)?;
            }

            let plane = pix.plane_fmt[0];
            let (y_stride, size) = (plane.bytesperline, plane.sizeimage);
            let uv_offset = y_stride * got_h.next_multiple_of(32);
            let expected = uv_offset + y_stride * (got_h / 2).next_multiple_of(16);
            if y_stride % 4 != 0 || uv_offset % 4 != 0 || expected > size {
                bail!("unexpected NV12 layout: stride={y_stride}, uv_offset={uv_offset}, size={size}");
            }
            log::info!("encoder NV12 layout: {got_w}x{got_h} stride={y_stride} uv_offset={uv_offset} size={size}");

            let layout = Nv12Layout {
                width: cfg.width,
                height: cfg.height,
                y_stride,
                uv_offset,
                size,
            };

            for ty in [BUF_TYPE_OUTPUT, BUF_TYPE_CAPTURE] {
                let mut parm: v4l2::v4l2_streamparm = std::mem::zeroed();
                parm.type_ = ty;
                parm.parm.output.timeperframe.numerator = 1;
                parm.parm.output.timeperframe.denominator = cfg.fps;
                if let Err(e) = xioctl(fd, VIDIOC_S_PARM, &mut parm) {
                    log::warn!("VIDIOC_S_PARM failed on queue {ty}: {e}");
                }
            }

            let mut enc = Self {
                file,
                layout,
                outputs: Vec::new(),
                captures: Vec::new(),
                streaming: false,
                controls: ControlReport::default(),
            };
            enc.set_controls(&cfg);
            enc.setup_buffers(output_buffers)?;
            Ok(enc)
        }
    }

    fn set_ctrl(&self, name: &str, id: u32, value: i32) -> bool {
        let mut ctrl = v4l2::v4l2_control { id, value };
        match unsafe { xioctl(self.file.as_raw_fd(), VIDIOC_S_CTRL, &mut ctrl) } {
            Ok(()) => {
                log::info!("encoder ctrl {name}={value}: OK");
                true
            }
            Err(e) => {
                log::warn!("encoder ctrl {name}={value}: IGNORED ({e})");
                false
            }
        }
    }

    fn set_controls(&mut self, cfg: &Config) {
        let gop = (cfg.fps * 2) as i32;
        self.set_ctrl("video_b_frames", CID_B_FRAMES, 0);
        self.set_ctrl("video_gop_size", CID_GOP_SIZE, gop);
        self.set_ctrl("sequence_header_mode", CID_HEADER_MODE, 1); // Joined With 1st Frame
        self.controls.prepend_spspps_accepted = self.set_ctrl("prepend_sps_and_pps_to_idr", CID_PREPEND_SPSPPS_TO_IDR, 1);

        let peak_kbps = peak_bitrate(cfg.bitrate) / 1000;
        self.controls.profile_accepted = self.set_ctrl("h264_profile", CID_H264_PROFILE, cfg.profile.v4l2_value());
        self.set_ctrl("h264_level", CID_H264_LEVEL, h264_level(cfg.width, cfg.height, cfg.fps, peak_kbps));

        self.set_ctrl("frame_level_rate_control_enable", CID_FRAME_RC_ENABLE, 1);
        self.controls.cbr_accepted = self.set_ctrl("video_bitrate_mode(CBR)", CID_BITRATE_MODE, 1);
        self.set_ctrl("video_bitrate", CID_BITRATE, cfg.bitrate as i32);
        self.set_ctrl("video_peak_bitrate", CID_BITRATE_PEAK, peak_bitrate(cfg.bitrate) as i32);
    }

    unsafe fn setup_buffers(&mut self, output_buffers: u32) -> Result<()> {
        let fd = self.file.as_raw_fd();

        let mut req: v4l2::v4l2_requestbuffers = std::mem::zeroed();
        req.count = output_buffers;
        req.type_ = BUF_TYPE_OUTPUT;
        req.memory = MEMORY_DMABUF;
        xioctl(fd, VIDIOC_REQBUFS, &mut req).context("REQBUFS output DMABUF")?;
        if req.count < output_buffers {
            bail!("encoder granted only {} output slots (wanted {output_buffers})", req.count);
        }
        self.outputs = vec![false; output_buffers as usize];

        let mut req: v4l2::v4l2_requestbuffers = std::mem::zeroed();
        req.count = CAPTURE_BUFFERS;
        req.type_ = BUF_TYPE_CAPTURE;
        req.memory = MEMORY_MMAP;
        xioctl(fd, VIDIOC_REQBUFS, &mut req).context("REQBUFS capture MMAP")?;

        for index in 0..req.count {
            let mut plane: v4l2::v4l2_plane = std::mem::zeroed();
            let mut buf: v4l2::v4l2_buffer = std::mem::zeroed();
            buf.index = index;
            buf.type_ = BUF_TYPE_CAPTURE;
            buf.memory = MEMORY_MMAP;
            buf.length = 1;
            buf.m.planes = &mut plane;
            xioctl(fd, VIDIOC_QUERYBUF, &mut buf).context("QUERYBUF capture")?;

            let len = plane.length as usize;
            let ptr = libc::mmap(
                std::ptr::null_mut(),
                len,
                libc::PROT_READ,
                libc::MAP_SHARED,
                fd,
                plane.m.mem_offset as libc::off_t,
            );
            if ptr == libc::MAP_FAILED {
                return Err(io::Error::last_os_error()).context("mmap capture buffer");
            }
            self.captures.push(Mapping { ptr: ptr.cast(), len });
            self.queue_capture(index)?;
        }

        for ty in [BUF_TYPE_OUTPUT, BUF_TYPE_CAPTURE] {
            let mut t = ty as libc::c_int;
            xioctl(fd, VIDIOC_STREAMON, &mut t).context("STREAMON")?;
        }
        self.streaming = true;
        Ok(())
    }

    fn queue_capture(&self, index: u32) -> Result<()> {
        unsafe {
            let mut plane: v4l2::v4l2_plane = std::mem::zeroed();
            plane.length = self.captures[index as usize].len as u32;
            let mut buf: v4l2::v4l2_buffer = std::mem::zeroed();
            buf.index = index;
            buf.type_ = BUF_TYPE_CAPTURE;
            buf.memory = MEMORY_MMAP;
            buf.length = 1;
            buf.m.planes = &mut plane;
            xioctl(self.file.as_raw_fd(), VIDIOC_QBUF, &mut buf).context("QBUF capture")
        }
    }

    pub fn force_keyframe(&self) -> bool {
        self.set_ctrl("force_key_frame", CID_FORCE_KEY_FRAME, 1)
    }

    pub fn set_bitrate(&self, bitrate: u32) -> Result<()> {
        let clamped = bitrate.clamp(500_000, 10_000_000);
        let ok_avg = self.set_ctrl("video_bitrate", CID_BITRATE, clamped as i32);
        let _ = self.set_ctrl("video_peak_bitrate", CID_BITRATE_PEAK, peak_bitrate(clamped) as i32);
        if !ok_avg {
            bail!("encoder refused video_bitrate={clamped}");
        }
        Ok(())
    }

    pub fn layout(&self) -> Nv12Layout {
        self.layout
    }

    pub fn width(&self) -> u32 {
        self.layout.width
    }

    pub fn height(&self) -> u32 {
        self.layout.height
    }

    pub fn free_slot(&mut self) -> Result<Option<usize>> {
        loop {
            let mut plane: v4l2::v4l2_plane = unsafe { std::mem::zeroed() };
            let mut buf: v4l2::v4l2_buffer = unsafe { std::mem::zeroed() };
            buf.type_ = BUF_TYPE_OUTPUT;
            buf.memory = MEMORY_DMABUF;
            buf.length = 1;
            buf.m.planes = &mut plane;
            match unsafe { xioctl(self.file.as_raw_fd(), VIDIOC_DQBUF, &mut buf) } {
                Ok(()) => self.outputs[buf.index as usize] = false,
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                Err(e) if e.raw_os_error() == Some(libc::EPIPE) => break,
                Err(e) => return Err(e).context("DQBUF output"),
            }
        }
        Ok(self.outputs.iter().position(|busy| !busy))
    }

    pub fn queue_frame(&mut self, slot: usize, dmabuf: RawFd, pts_us: u64) -> Result<()> {
        unsafe {
            let mut plane: v4l2::v4l2_plane = std::mem::zeroed();
            plane.bytesused = self.layout.size;
            plane.length = self.layout.size;
            plane.m.fd = dmabuf;
            let mut buf: v4l2::v4l2_buffer = std::mem::zeroed();
            buf.index = slot as u32;
            buf.type_ = BUF_TYPE_OUTPUT;
            buf.memory = MEMORY_DMABUF;
            buf.field = FIELD_NONE;
            buf.length = 1;
            buf.m.planes = &mut plane;
            buf.timestamp.tv_sec = (pts_us / 1_000_000) as _;
            buf.timestamp.tv_usec = (pts_us % 1_000_000) as _;
            xioctl(self.file.as_raw_fd(), VIDIOC_QBUF, &mut buf).context("QBUF output DMABUF")?;
        }
        self.outputs[slot] = true;
        Ok(())
    }

    pub fn poll_packets(&mut self, mut sink: impl FnMut(Packet)) -> Result<bool> {
        loop {
            let mut plane: v4l2::v4l2_plane = unsafe { std::mem::zeroed() };
            let mut buf: v4l2::v4l2_buffer = unsafe { std::mem::zeroed() };
            buf.type_ = BUF_TYPE_CAPTURE;
            buf.memory = MEMORY_MMAP;
            buf.length = 1;
            buf.m.planes = &mut plane;
            match unsafe { xioctl(self.file.as_raw_fd(), VIDIOC_DQBUF, &mut buf) } {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => return Ok(false),
                Err(e) if e.raw_os_error() == Some(libc::EPIPE) => return Ok(true),
                Err(e) => return Err(e).context("DQBUF capture"),
            }

            let map = &self.captures[buf.index as usize];
            let start = (plane.data_offset as usize).min(map.len);
            let end = (plane.bytesused as usize).min(map.len);
            if buf.flags & BUF_FLAG_ERROR != 0 {
                log::warn!("encoder flagged corrupt packet");
            } else if end > start {
                let data = unsafe { std::slice::from_raw_parts(map.ptr.add(start), end - start) };
                sink(Packet {
                    data,
                    pts_us: buf.timestamp.tv_sec as u64 * 1_000_000 + buf.timestamp.tv_usec as u64,
                    key: buf.flags & BUF_FLAG_KEYFRAME != 0,
                });
            }
            if buf.flags & BUF_FLAG_LAST != 0 {
                return Ok(true);
            }
            self.queue_capture(buf.index)?;
        }
    }

    pub fn finish(&mut self, mut sink: impl FnMut(Packet)) -> Result<()> {
        let mut cmd = EncoderCmd {
            cmd: ENC_CMD_STOP,
            ..Default::default()
        };
        if let Err(e) = unsafe { xioctl(self.file.as_raw_fd(), VIDIOC_ENCODER_CMD, &mut cmd) } {
            log::warn!("VIDIOC_ENCODER_CMD(STOP) refused: {e}");
            return Ok(());
        }
        let deadline = Instant::now() + STOP_TIMEOUT;
        while Instant::now() < deadline {
            if self.poll_packets(&mut sink)? {
                return Ok(());
            }
            let mut pfd = libc::pollfd {
                fd: self.file.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            };
            unsafe { libc::poll(&mut pfd, 1, 50) };
        }
        log::warn!("encoder drain timed out");
        Ok(())
    }
}

impl Drop for Encoder {
    fn drop(&mut self) {
        if self.streaming {
            for ty in [BUF_TYPE_OUTPUT, BUF_TYPE_CAPTURE] {
                let mut t = ty as libc::c_int;
                let _ = unsafe { xioctl(self.file.as_raw_fd(), VIDIOC_STREAMOFF, &mut t) };
            }
        }
        self.captures.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn h264_level_selection() {
        assert_eq!(h264_level(1920, 1080, 30, 9_000), 12); // 4.1
        assert_eq!(h264_level(1920, 1080, 60, 60_000), 13); // 4.2
        assert_eq!(h264_level(1920, 1080, 72, 60_000), 14); // 5
    }

    #[test]
    fn annex_b_nal_parsing() {
        let stream = [
            0, 0, 0, 1, 0x67, 0x42, // SPS (7)
            0, 0, 0, 1, 0x68, 0xce, // PPS (8)
            0, 0, 1, 0x65, 0x88, // IDR (5)
            0, 0, 0, 1, 0x41, 0x9a, // non-IDR slice (1)
        ];
        assert_eq!(parse_nal_types(&stream), vec![7, 8, 5, 1]);
    }
}
