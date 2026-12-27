//! Safe FFI wrapper over system `libopenal.so.1` (OpenAL Soft `ALC_SOFT_HRTF`).
//! Manages a 6-buffer 48 kHz mono `i16` streaming queue (~40-60 ms cushion)
//! anchored at the remote avatar's mouth position.

use std::collections::VecDeque;
use std::ffi::{c_char, c_float, c_int, c_uint, c_void};
use std::ptr::{null, null_mut};

use anyhow::{bail, Result};

const ALC_TRUE: c_int = 1;
const ALC_HRTF_SOFT: c_int = 0x1992;
const ALC_HRTF_STATUS_SOFT: c_int = 0x1993;

const AL_POSITION: c_int = 0x1004;
const AL_ORIENTATION: c_int = 0x100F;
const AL_GAIN: c_int = 0x100A;
const AL_REFERENCE_DISTANCE: c_int = 0x1020;
const AL_ROLLOFF_FACTOR: c_int = 0x1021;
const AL_MAX_DISTANCE: c_int = 0x1023;
const AL_SOURCE_STATE: c_int = 0x1010;
const AL_PLAYING: c_int = 0x1012;
const AL_BUFFERS_QUEUED: c_int = 0x1015;
const AL_BUFFERS_PROCESSED: c_int = 0x1016;
const AL_FORMAT_MONO16: c_int = 0x1101;
const AL_INVERSE_DISTANCE_CLAMPED: c_int = 0xD002;

const STREAM_BUFFERS: usize = 6;

extern "C" {
    fn alcOpenDevice(devicename: *const c_char) -> *mut c_void;
    fn alcCloseDevice(device: *mut c_void) -> i8;
    fn alcCreateContext(device: *mut c_void, attrlist: *const c_int) -> *mut c_void;
    fn alcMakeContextCurrent(context: *mut c_void) -> i8;
    fn alcDestroyContext(context: *mut c_void);
    fn alcGetIntegerv(device: *mut c_void, param: c_int, size: c_int, values: *mut c_int);

    fn alDistanceModel(distance_model: c_int);
    fn alListener3f(param: c_int, v1: c_float, v2: c_float, v3: c_float);
    fn alListenerfv(param: c_int, values: *const c_float);
    fn alGenSources(n: c_int, sources: *mut c_uint);
    fn alDeleteSources(n: c_int, sources: *const c_uint);
    fn alGenBuffers(n: c_int, buffers: *mut c_uint);
    fn alDeleteBuffers(n: c_int, buffers: *const c_uint);
    fn alSource3f(source: c_uint, param: c_int, v1: c_float, v2: c_float, v3: c_float);
    fn alSourcef(source: c_uint, param: c_int, value: c_float);
    fn alGetSourcei(source: c_uint, param: c_int, value: *mut c_int);
    fn alSourceQueueBuffers(source: c_uint, nb: c_int, buffers: *const c_uint);
    fn alSourceUnqueueBuffers(source: c_uint, nb: c_int, buffers: *mut c_uint);
    fn alSourcePlay(source: c_uint);
    fn alBufferData(
        buffer: c_uint,
        format: c_int,
        data: *const c_void,
        size: c_int,
        samplerate: c_int,
    );
}

pub struct SpatialPlayback {
    device: *mut c_void,
    context: *mut c_void,
    source: c_uint,
    buffers: [c_uint; STREAM_BUFFERS],
    free_buffers: VecDeque<c_uint>,
    silenced: bool,
    pub hrtf_status: i32,
}

unsafe impl Send for SpatialPlayback {}

impl SpatialPlayback {
    pub fn open() -> Result<Self> {
        let device = unsafe { alcOpenDevice(null()) };
        if device.is_null() {
            bail!("alcOpenDevice(NULL) failed");
        }
        let attrs = [ALC_HRTF_SOFT, ALC_TRUE, 0];
        let context = unsafe { alcCreateContext(device, attrs.as_ptr()) };
        if context.is_null() {
            unsafe { alcCloseDevice(device) };
            bail!("alcCreateContext failed");
        }
        unsafe {
            alcMakeContextCurrent(context);
        }
        let mut hrtf_status: c_int = 0;
        unsafe {
            alcGetIntegerv(device, ALC_HRTF_STATUS_SOFT, 1, &mut hrtf_status);
            alDistanceModel(AL_INVERSE_DISTANCE_CLAMPED);
        }
        let mut source: c_uint = 0;
        let mut buffers = [0 as c_uint; STREAM_BUFFERS];
        unsafe {
            alGenSources(1, &mut source);
            alGenBuffers(STREAM_BUFFERS as c_int, buffers.as_mut_ptr());
            alSourcef(source, AL_REFERENCE_DISTANCE, 1.0);
            alSourcef(source, AL_MAX_DISTANCE, 20.0);
            alSourcef(source, AL_ROLLOFF_FACTOR, 1.0);
            alSourcef(source, AL_GAIN, 1.0);
            alSource3f(source, AL_POSITION, 0.62, 1.5, 1.95);
            alListener3f(AL_POSITION, -0.62, 1.5, 1.95);
            let ori = [0.0f32, 0.0, -1.0, 0.0, 1.0, 0.0];
            alListenerfv(AL_ORIENTATION, ori.as_ptr());
        }
        let free_buffers = buffers.into_iter().collect();
        Ok(Self {
            device,
            context,
            source,
            buffers,
            free_buffers,
            silenced: false,
            hrtf_status,
        })
    }

    pub fn hrtf_enabled(&self) -> bool {
        // ALC_HRTF_ENABLED_SOFT = 1, ALC_HRTF_HEADPHONES_DETECTED_SOFT = 4
        matches!(self.hrtf_status, 1 | 4)
    }

    pub fn set_silenced(&mut self, silenced: bool) {
        if self.silenced == silenced {
            return;
        }
        self.silenced = silenced;
        unsafe {
            alcMakeContextCurrent(self.context);
            alSourcef(self.source, AL_GAIN, if silenced { 0.0 } else { 1.0 });
        }
    }

    pub fn set_pose(
        &mut self,
        listener_pos: [f32; 3],
        listener_fwd: [f32; 3],
        listener_up: [f32; 3],
        remote_mouth_pos: [f32; 3],
    ) {
        let ori = [
            listener_fwd[0],
            listener_fwd[1],
            listener_fwd[2],
            listener_up[0],
            listener_up[1],
            listener_up[2],
        ];
        unsafe {
            alcMakeContextCurrent(self.context);
            alListener3f(AL_POSITION, listener_pos[0], listener_pos[1], listener_pos[2]);
            alListenerfv(AL_ORIENTATION, ori.as_ptr());
            alSource3f(
                self.source,
                AL_POSITION,
                remote_mouth_pos[0],
                remote_mouth_pos[1],
                remote_mouth_pos[2],
            );
        }
    }

    pub fn push_pcm_i16(&mut self, samples_48k: &[i16]) {
        if samples_48k.is_empty() {
            return;
        }
        unsafe {
            alcMakeContextCurrent(self.context);
            let mut processed: c_int = 0;
            alGetSourcei(self.source, AL_BUFFERS_PROCESSED, &mut processed);
            while processed > 0 {
                let mut bid: c_uint = 0;
                alSourceUnqueueBuffers(self.source, 1, &mut bid);
                self.free_buffers.push_back(bid);
                processed -= 1;
            }
            let Some(bid) = self.free_buffers.pop_front() else {
                // Queue full: drop oldest frame to keep latency bounded.
                return;
            };
            let bytes = std::mem::size_of_val(samples_48k) as c_int;
            alBufferData(
                bid,
                AL_FORMAT_MONO16,
                samples_48k.as_ptr().cast(),
                bytes,
                48_000,
            );
            alSourceQueueBuffers(self.source, 1, &bid);
            let mut state: c_int = 0;
            let mut queued: c_int = 0;
            alGetSourcei(self.source, AL_SOURCE_STATE, &mut state);
            alGetSourcei(self.source, AL_BUFFERS_QUEUED, &mut queued);
            if state != AL_PLAYING && queued >= 2 {
                alSourcePlay(self.source);
            }
        }
    }
}

impl Drop for SpatialPlayback {
    fn drop(&mut self) {
        unsafe {
            alcMakeContextCurrent(self.context);
            alDeleteSources(1, &self.source);
            alDeleteBuffers(STREAM_BUFFERS as c_int, self.buffers.as_ptr());
            alcMakeContextCurrent(null_mut());
            alcDestroyContext(self.context);
            alcCloseDevice(self.device);
        }
    }
}
