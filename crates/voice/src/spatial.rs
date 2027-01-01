//! Safe FFI wrapper over system `libopenal.so.1` (OpenAL Soft `ALC_SOFT_HRTF`).
//! Manages a 6-buffer 48 kHz mono `i16` streaming queue (~40-60 ms cushion)
//! anchored at the remote avatar's mouth position, a 16-source pooled 3D HRTF
//! world-sound mixer, and a non-positional earcon source.

use std::collections::{HashMap, VecDeque};
use std::ffi::{c_char, c_float, c_int, c_uint, c_void};
use std::ptr::{null, null_mut};

use anyhow::{bail, Result};

/// Maximum concurrent 3D world-sound voices on the OpenAL Soft context.
pub const WORLD_SOUND_MAX_VOICES: usize = 16;

const ALC_TRUE: c_int = 1;
const ALC_HRTF_SOFT: c_int = 0x1992;
const ALC_HRTF_STATUS_SOFT: c_int = 0x1993;

const AL_NO_ERROR: c_int = 0;
const AL_FALSE: c_int = 0;
const AL_TRUE: c_int = 1;
const AL_SOURCE_RELATIVE: c_int = 0x202;
const AL_POSITION: c_int = 0x1004;
const AL_LOOPING: c_int = 0x1007;
const AL_BUFFER: c_int = 0x1009;
const AL_GAIN: c_int = 0x100A;
const AL_ORIENTATION: c_int = 0x100F;
const AL_SOURCE_STATE: c_int = 0x1010;
const AL_PLAYING: c_int = 0x1012;
const AL_STOPPED: c_int = 0x1014;
const AL_BUFFERS_QUEUED: c_int = 0x1015;
const AL_BUFFERS_PROCESSED: c_int = 0x1016;
const AL_REFERENCE_DISTANCE: c_int = 0x1020;
const AL_ROLLOFF_FACTOR: c_int = 0x1021;
const AL_MAX_DISTANCE: c_int = 0x1023;
const AL_SEC_OFFSET: c_int = 0x1024;
const AL_FORMAT_MONO16: c_int = 0x1101;
const AL_FORMAT_STEREO16: c_int = 0x1103;
const AL_INVERSE_DISTANCE_CLAMPED: c_int = 0xD002;

const SAMPLE_RATE_HZ: f64 = 48_000.0;
const STREAM_BUFFERS: usize = 6;
const WORLD_SOUND_MAX_DISTANCE: c_float = 20.0;
const WORLD_SOUND_ROLLOFF_FACTOR: c_float = 1.0;

const EARCON_GAIN: f64 = 0.16;
const EARCON_ATTACK_SEC: f64 = 0.008;
const EARCON_NOTE_SEC: f64 = 0.22;
const EARCON_GAP_SEC: f64 = 0.09;
const EARCON_SAMPLES: usize = 14_880; // 310 ms (0.09 + 0.22 s) @ 48 kHz

extern "C" {
    fn alcOpenDevice(devicename: *const c_char) -> *mut c_void;
    fn alcCloseDevice(device: *mut c_void) -> i8;
    fn alcCreateContext(device: *mut c_void, attrlist: *const c_int) -> *mut c_void;
    fn alcMakeContextCurrent(context: *mut c_void) -> i8;
    fn alcDestroyContext(context: *mut c_void);
    fn alcGetIntegerv(device: *mut c_void, param: c_int, size: c_int, values: *mut c_int);

    fn alGetError() -> c_int;
    fn alDistanceModel(distance_model: c_int);
    fn alListener3f(param: c_int, v1: c_float, v2: c_float, v3: c_float);
    fn alListenerfv(param: c_int, values: *const c_float);
    fn alGenSources(n: c_int, sources: *mut c_uint);
    fn alDeleteSources(n: c_int, sources: *const c_uint);
    fn alGenBuffers(n: c_int, buffers: *mut c_uint);
    fn alDeleteBuffers(n: c_int, buffers: *const c_uint);
    fn alSourcei(source: c_uint, param: c_int, value: c_int);
    fn alSource3f(source: c_uint, param: c_int, v1: c_float, v2: c_float, v3: c_float);
    fn alSourcef(source: c_uint, param: c_int, value: c_float);
    fn alGetSourcei(source: c_uint, param: c_int, value: *mut c_int);
    fn alSourceQueueBuffers(source: c_uint, nb: c_int, buffers: *const c_uint);
    fn alSourceUnqueueBuffers(source: c_uint, nb: c_int, buffers: *mut c_uint);
    fn alSourcePlay(source: c_uint);
    fn alSourceStop(source: c_uint);
    fn alSourceRewind(source: c_uint);
    fn alBufferData(
        buffer: c_uint,
        format: c_int,
        data: *const c_void,
        size: c_int,
        samplerate: c_int,
    );
}

struct WorldBuffer {
    buffer: c_uint,
    duration_sec: f32,
}

struct WorldVoice {
    source: c_uint,
    entity_id: Option<String>,
    buffer_hash: Option<String>,
    looping: bool,
    started_seq: u64,
}

impl WorldVoice {
    fn new(source: c_uint) -> Self {
        Self {
            source,
            entity_id: None,
            buffer_hash: None,
            looping: false,
            started_seq: 0,
        }
    }

    fn clear_metadata(&mut self) {
        self.entity_id = None;
        self.buffer_hash = None;
        self.looping = false;
        self.started_seq = 0;
    }

    unsafe fn stop_and_detach(&mut self) {
        alSourceStop(self.source);
        alSourcei(self.source, AL_BUFFER, 0);
        self.clear_metadata();
    }
}

/// Synthesizes the two-note start (E5→B5, rising) or stop (G5→C5, falling) chime at 48 kHz
/// mono `i16`, matching `web/src/audio/earcon.ts` verbatim (`GAIN = 0.16`, `NOTE_SEC = 0.22`,
/// `GAP_SEC = 0.09`, 8 ms linear attack, exponential decay to `0.0001`).
pub fn synthesize_earcon_pcm48k(start: bool) -> Vec<i16> {
    let notes: [f64; 2] = if start {
        [659.25, 987.77]
    } else {
        [783.99, 523.25]
    };
    let decay_len = EARCON_NOTE_SEC - EARCON_ATTACK_SEC;
    let decay_ratio = 0.0001_f64 / EARCON_GAIN;
    let mut samples = Vec::with_capacity(EARCON_SAMPLES);
    for sample_idx in 0..EARCON_SAMPLES {
        let global_t = sample_idx as f64 / SAMPLE_RATE_HZ;
        let mut sum = 0.0_f64;
        for (i, &hz) in notes.iter().enumerate() {
            let t = global_t - i as f64 * EARCON_GAP_SEC;
            if (0.0..=EARCON_NOTE_SEC).contains(&t) {
                let env = if t < EARCON_ATTACK_SEC {
                    EARCON_GAIN * (t / EARCON_ATTACK_SEC)
                } else {
                    EARCON_GAIN * decay_ratio.powf((t - EARCON_ATTACK_SEC) / decay_len)
                };
                sum += (2.0 * std::f64::consts::PI * hz * t).sin() * env;
            }
        }
        let value = sum * f64::from(i16::MAX);
        samples.push(value.round().clamp(f64::from(i16::MIN), f64::from(i16::MAX)) as i16);
    }
    samples
}

pub struct SpatialPlayback {
    device: *mut c_void,
    context: *mut c_void,
    source: c_uint,
    buffers: [c_uint; STREAM_BUFFERS],
    free_buffers: VecDeque<c_uint>,
    world_voices: Vec<WorldVoice>,
    world_buffers: HashMap<String, WorldBuffer>,
    next_voice_seq: u64,
    earcon_source: c_uint,
    peer_earcon_source: c_uint,
    earcon_start_buffer: c_uint,
    earcon_stop_buffer: c_uint,
    has_remote_pose: bool,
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
        let mut world_source_ids = [0 as c_uint; WORLD_SOUND_MAX_VOICES];
        let mut earcon_source: c_uint = 0;
        let mut peer_earcon_source: c_uint = 0;
        let mut earcon_buffers = [0 as c_uint; 2];
        let start_pcm = synthesize_earcon_pcm48k(true);
        let stop_pcm = synthesize_earcon_pcm48k(false);
        unsafe {
            alGenSources(1, &mut source);
            alGenBuffers(STREAM_BUFFERS as c_int, buffers.as_mut_ptr());
            alSourcef(source, AL_REFERENCE_DISTANCE, 1.0);
            alSourcef(source, AL_MAX_DISTANCE, WORLD_SOUND_MAX_DISTANCE);
            alSourcef(source, AL_ROLLOFF_FACTOR, WORLD_SOUND_ROLLOFF_FACTOR);
            alSourcef(source, AL_GAIN, 1.0);
            alSource3f(source, AL_POSITION, 0.62, 1.5, 1.95);
            alListener3f(AL_POSITION, -0.62, 1.5, 1.95);
            let ori = [0.0f32, 0.0, -1.0, 0.0, 1.0, 0.0];
            alListenerfv(AL_ORIENTATION, ori.as_ptr());

            alGenSources(WORLD_SOUND_MAX_VOICES as c_int, world_source_ids.as_mut_ptr());
            for &src in &world_source_ids {
                alSourcef(src, AL_REFERENCE_DISTANCE, 1.0);
                alSourcef(src, AL_MAX_DISTANCE, WORLD_SOUND_MAX_DISTANCE);
                alSourcef(src, AL_ROLLOFF_FACTOR, WORLD_SOUND_ROLLOFF_FACTOR);
                alSourcef(src, AL_GAIN, 1.0);
                alSourcei(src, AL_SOURCE_RELATIVE, AL_FALSE);
            }

            alGenSources(1, &mut earcon_source);
            alGenBuffers(2, earcon_buffers.as_mut_ptr());
            alBufferData(
                earcon_buffers[0],
                AL_FORMAT_MONO16,
                start_pcm.as_ptr().cast(),
                std::mem::size_of_val(start_pcm.as_slice()) as c_int,
                48_000,
            );
            alBufferData(
                earcon_buffers[1],
                AL_FORMAT_MONO16,
                stop_pcm.as_ptr().cast(),
                std::mem::size_of_val(stop_pcm.as_slice()) as c_int,
                48_000,
            );
            alSourcei(earcon_source, AL_SOURCE_RELATIVE, AL_TRUE);
            alSource3f(earcon_source, AL_POSITION, 0.0, 0.0, 0.0);
            alSourcef(earcon_source, AL_GAIN, 1.0);
            alSourcef(earcon_source, AL_ROLLOFF_FACTOR, 0.0);
            alSourcei(earcon_source, AL_LOOPING, AL_FALSE);

            alGenSources(1, &mut peer_earcon_source);
            alSourcei(peer_earcon_source, AL_SOURCE_RELATIVE, AL_FALSE);
            alSourcef(peer_earcon_source, AL_REFERENCE_DISTANCE, 1.0);
            alSourcef(peer_earcon_source, AL_MAX_DISTANCE, WORLD_SOUND_MAX_DISTANCE);
            alSourcef(peer_earcon_source, AL_ROLLOFF_FACTOR, WORLD_SOUND_ROLLOFF_FACTOR);
            alSourcei(peer_earcon_source, AL_LOOPING, AL_FALSE);
            alSourcef(peer_earcon_source, AL_GAIN, 1.0);
            alSource3f(peer_earcon_source, AL_POSITION, 0.62, 1.5, 1.95);
        }
        let free_buffers = buffers.into_iter().collect();
        let world_voices = world_source_ids.into_iter().map(WorldVoice::new).collect();
        Ok(Self {
            device,
            context,
            source,
            buffers,
            free_buffers,
            world_voices,
            world_buffers: HashMap::new(),
            next_voice_seq: 1,
            earcon_source,
            peer_earcon_source,
            earcon_start_buffer: earcon_buffers[0],
            earcon_stop_buffer: earcon_buffers[1],
            has_remote_pose: false,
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
        let gain = if silenced { 0.0 } else { 1.0 };
        unsafe {
            alcMakeContextCurrent(self.context);
            alSourcef(self.source, AL_GAIN, gain);
            alSourcef(self.peer_earcon_source, AL_GAIN, gain);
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
        self.has_remote_pose = true;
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
            alSource3f(
                self.peer_earcon_source,
                AL_POSITION,
                remote_mouth_pos[0],
                remote_mouth_pos[1],
                remote_mouth_pos[2],
            );
        }
    }

    /// How many pushed frames of the friend's voice are still to be played.
    pub fn queued_frames(&self) -> usize {
        let (mut queued, mut processed): (c_int, c_int) = (0, 0);
        unsafe {
            alcMakeContextCurrent(self.context);
            alGetSourcei(self.source, AL_BUFFERS_QUEUED, &mut queued);
            alGetSourcei(self.source, AL_BUFFERS_PROCESSED, &mut processed);
        }
        usize::try_from(queued - processed).unwrap_or(0)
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
            let mut state: c_int = 0;
            alGetSourcei(self.source, AL_SOURCE_STATE, &mut state);
            if state == AL_STOPPED {
                // It ran dry. On a stopped source every queued buffer counts as played, so each new one would be
                // taken off again before a second could join it, and it would never start again.
                alSourceRewind(self.source);
                log::info!("voice: playback ran dry, starting again");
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
            let mut queued: c_int = 0;
            alGetSourcei(self.source, AL_SOURCE_STATE, &mut state);
            alGetSourcei(self.source, AL_BUFFERS_QUEUED, &mut queued);
            if state != AL_PLAYING && queued >= 2 {
                alSourcePlay(self.source);
            }
        }
    }

    /// Uploads a 48 kHz mono or stereo `i16` PCM world sound buffer keyed by content hash.
    /// No-ops cleanly if `hash` is already loaded.
    pub fn load_world_buffer(
        &mut self,
        hash: &str,
        samples_48k: &[i16],
        channels: u16,
    ) -> Result<()> {
        let format = match channels {
            1 => AL_FORMAT_MONO16,
            2 => AL_FORMAT_STEREO16,
            other => bail!("unsupported world sound channel count: {other}"),
        };
        if !samples_48k.len().is_multiple_of(usize::from(channels)) {
            bail!(
                "world sound sample count {} is not divisible by channel count {channels}",
                samples_48k.len()
            );
        }
        if self.world_buffers.contains_key(hash) {
            return Ok(());
        }
        let byte_len = std::mem::size_of_val(samples_48k);
        if byte_len > i32::MAX as usize {
            bail!("world sound buffer too large: {byte_len} bytes");
        }
        let frames = samples_48k.len() / usize::from(channels);
        let duration_sec = (frames as f64 / SAMPLE_RATE_HZ) as f32;
        let data_ptr = if samples_48k.is_empty() {
            null()
        } else {
            samples_48k.as_ptr().cast()
        };

        let mut buffer: c_uint = 0;
        unsafe {
            alcMakeContextCurrent(self.context);
            let _ = alGetError();
            alGenBuffers(1, &mut buffer);
            let err = alGetError();
            if err != AL_NO_ERROR || buffer == 0 {
                bail!("alGenBuffers failed for world buffer {hash}: 0x{err:x}");
            }
            alBufferData(buffer, format, data_ptr, byte_len as c_int, 48_000);
            let err = alGetError();
            if err != AL_NO_ERROR {
                alDeleteBuffers(1, &buffer);
                bail!("alBufferData failed for world buffer {hash}: 0x{err:x}");
            }
        }
        self.world_buffers
            .insert(hash.to_owned(), WorldBuffer { buffer, duration_sec });
        Ok(())
    }

    /// Stops any active voices referencing `hash`, then deletes its OpenAL buffer.
    pub fn unload_world_buffer(&mut self, hash: &str) {
        unsafe {
            alcMakeContextCurrent(self.context);
            for voice in &mut self.world_voices {
                if voice.buffer_hash.as_deref() == Some(hash) {
                    voice.stop_and_detach();
                }
            }
            if let Some(entry) = self.world_buffers.remove(hash) {
                alDeleteBuffers(1, &entry.buffer);
            }
        }
    }

    /// Stops all world voices and deletes all loaded world OpenAL buffers.
    pub fn clear_world_buffers(&mut self) {
        self.stop_all_world_sounds();
        if self.world_buffers.is_empty() {
            return;
        }
        let ids: Vec<c_uint> = self.world_buffers.drain().map(|(_, entry)| entry.buffer).collect();
        unsafe {
            alcMakeContextCurrent(self.context);
            alDeleteBuffers(ids.len() as c_int, ids.as_ptr());
        }
    }

    /// Plays a loaded world sound on a pooled 3D HRTF source.
    /// Returns `false` if `hash` is not loaded.
    #[allow(clippy::too_many_arguments)]
    pub fn play_world_sound(
        &mut self,
        entity_id: &str,
        hash: &str,
        pos: [f32; 3],
        volume: f32,
        looping: bool,
        ref_distance: f32,
        offset_sec: f32,
    ) -> bool {
        let Some(&WorldBuffer { buffer, duration_sec }) = self.world_buffers.get(hash) else {
            return false;
        };

        unsafe {
            alcMakeContextCurrent(self.context);
            for voice in &mut self.world_voices {
                if voice.entity_id.as_deref() == Some(entity_id) {
                    voice.stop_and_detach();
                }
            }

            let slot_idx = self.select_world_voice_slot();
            let seq = self.next_voice_seq;
            self.next_voice_seq = self.next_voice_seq.wrapping_add(1).max(1);

            let voice = &mut self.world_voices[slot_idx];
            voice.stop_and_detach();

            let src = voice.source;
            let gain = if volume.is_finite() { volume.max(0.0) } else { 0.0 };
            let ref_dist = if ref_distance.is_finite() && ref_distance > 0.0 {
                ref_distance
            } else {
                1.0
            };
            let clamped_offset = if duration_sec > 0.0 && offset_sec.is_finite() {
                if looping {
                    offset_sec.rem_euclid(duration_sec)
                } else {
                    let max_offset = (duration_sec - (1.0 / SAMPLE_RATE_HZ) as f32).max(0.0);
                    offset_sec.clamp(0.0, max_offset)
                }
            } else {
                0.0
            };

            alSourcei(src, AL_SOURCE_RELATIVE, AL_FALSE);
            alSourcei(src, AL_BUFFER, buffer as c_int);
            alSource3f(src, AL_POSITION, pos[0], pos[1], pos[2]);
            alSourcef(src, AL_GAIN, gain);
            alSourcei(src, AL_LOOPING, if looping { AL_TRUE } else { AL_FALSE });
            alSourcef(src, AL_REFERENCE_DISTANCE, ref_dist);
            alSourcef(src, AL_MAX_DISTANCE, WORLD_SOUND_MAX_DISTANCE);
            alSourcef(src, AL_ROLLOFF_FACTOR, WORLD_SOUND_ROLLOFF_FACTOR);
            alSourcef(src, AL_SEC_OFFSET, clamped_offset);
            alSourcePlay(src);

            voice.entity_id = Some(entity_id.to_owned());
            voice.buffer_hash = Some(hash.to_owned());
            voice.looping = looping;
            voice.started_seq = seq;
        }
        true
    }

    pub fn stop_world_sound(&mut self, entity_id: &str) {
        if !self
            .world_voices
            .iter()
            .any(|v| v.entity_id.as_deref() == Some(entity_id))
        {
            return;
        }
        unsafe {
            alcMakeContextCurrent(self.context);
            for voice in &mut self.world_voices {
                if voice.entity_id.as_deref() == Some(entity_id) {
                    voice.stop_and_detach();
                }
            }
        }
    }

    pub fn stop_all_world_sounds(&mut self) {
        if !self.world_voices.iter().any(|v| v.entity_id.is_some()) {
            return;
        }
        unsafe {
            alcMakeContextCurrent(self.context);
            for voice in &mut self.world_voices {
                if voice.entity_id.is_some() {
                    voice.stop_and_detach();
                }
            }
        }
    }

    pub fn set_world_sound_pose(&mut self, entity_id: &str, pos: [f32; 3]) {
        let Some(src) = self
            .world_voices
            .iter()
            .find(|v| v.entity_id.as_deref() == Some(entity_id))
            .map(|v| v.source)
        else {
            return;
        };
        unsafe {
            alcMakeContextCurrent(self.context);
            alSource3f(src, AL_POSITION, pos[0], pos[1], pos[2]);
        }
    }

    /// Reclaims finished non-looping world voices and returns their `entity_id`s.
    pub fn poll_finished_world_sounds(&mut self) -> Vec<String> {
        let has_non_looping = self
            .world_voices
            .iter()
            .any(|v| v.entity_id.is_some() && !v.looping);
        if !has_non_looping {
            return Vec::new();
        }
        let mut finished = Vec::new();
        unsafe {
            alcMakeContextCurrent(self.context);
            for voice in &mut self.world_voices {
                if voice.entity_id.is_none() || voice.looping {
                    continue;
                }
                let mut state: c_int = 0;
                alGetSourcei(voice.source, AL_SOURCE_STATE, &mut state);
                if state == AL_STOPPED {
                    alSourcei(voice.source, AL_BUFFER, 0);
                    if let Some(id) = voice.entity_id.take() {
                        finished.push(id);
                    }
                    voice.clear_metadata();
                }
            }
        }
        finished
    }

    /// Plays the pre-uploaded non-positional start or stop earcon immediately.
    pub fn play_earcon(&mut self, start: bool) {
        let buf = if start {
            self.earcon_start_buffer
        } else {
            self.earcon_stop_buffer
        };
        unsafe {
            alcMakeContextCurrent(self.context);
            alSourceStop(self.earcon_source);
            alSourcei(self.earcon_source, AL_BUFFER, buf as c_int);
            alSourcef(self.earcon_source, AL_GAIN, 1.0);
            alSourcef(self.earcon_source, AL_SEC_OFFSET, 0.0);
            alSourcePlay(self.earcon_source);
        }
    }

    /// Plays the peer's start or stop chime at `peer_earcon_source` once a remote pose has arrived
    /// (muted when `silenced`), or falls back to the non-positional source at `fallback_gain`.
    pub fn play_peer_earcon(&mut self, start: bool, fallback_gain: f32) {
        let buf = if start {
            self.earcon_start_buffer
        } else {
            self.earcon_stop_buffer
        };
        let (src, gain) = if self.has_remote_pose {
            (
                self.peer_earcon_source,
                if self.silenced { 0.0 } else { 1.0 },
            )
        } else {
            (self.earcon_source, fallback_gain.clamp(0.0, 1.0))
        };
        unsafe {
            alcMakeContextCurrent(self.context);
            alSourceStop(src);
            alSourcei(src, AL_BUFFER, buf as c_int);
            alSourcef(src, AL_GAIN, gain);
            alSourcef(src, AL_SEC_OFFSET, 0.0);
            alSourcePlay(src);
        }
    }

    unsafe fn select_world_voice_slot(&self) -> usize {
        if let Some(idx) = self.world_voices.iter().position(|v| v.entity_id.is_none()) {
            return idx;
        }
        // Prefer reclaiming an already-stopped non-looping voice before evicting a live one.
        let mut oldest_stopped: Option<(usize, u64)> = None;
        for (idx, voice) in self.world_voices.iter().enumerate() {
            if voice.looping {
                continue;
            }
            let mut state: c_int = 0;
            alGetSourcei(voice.source, AL_SOURCE_STATE, &mut state);
            if state == AL_STOPPED
                && oldest_stopped.is_none_or(|(_, seq)| voice.started_seq < seq)
            {
                oldest_stopped = Some((idx, voice.started_seq));
            }
        }
        if let Some((idx, _)) = oldest_stopped {
            return idx;
        }
        self.world_voices
            .iter()
            .enumerate()
            .min_by_key(|(_, v)| v.started_seq)
            .map(|(idx, _)| idx)
            .unwrap_or(0)
    }
}

impl Drop for SpatialPlayback {
    fn drop(&mut self) {
        unsafe {
            alcMakeContextCurrent(self.context);
            alSourceStop(self.source);
            alDeleteSources(1, &self.source);
            alDeleteBuffers(STREAM_BUFFERS as c_int, self.buffers.as_ptr());

            let world_source_ids: Vec<c_uint> = self
                .world_voices
                .iter_mut()
                .map(|voice| {
                    voice.stop_and_detach();
                    voice.source
                })
                .collect();
            if !world_source_ids.is_empty() {
                alDeleteSources(world_source_ids.len() as c_int, world_source_ids.as_ptr());
            }
            let world_buffer_ids: Vec<c_uint> =
                self.world_buffers.drain().map(|(_, entry)| entry.buffer).collect();
            if !world_buffer_ids.is_empty() {
                alDeleteBuffers(world_buffer_ids.len() as c_int, world_buffer_ids.as_ptr());
            }

            alSourceStop(self.earcon_source);
            alSourcei(self.earcon_source, AL_BUFFER, 0);
            alDeleteSources(1, &self.earcon_source);
            alSourceStop(self.peer_earcon_source);
            alSourcei(self.peer_earcon_source, AL_BUFFER, 0);
            alDeleteSources(1, &self.peer_earcon_source);
            let earcon_buffers = [self.earcon_start_buffer, self.earcon_stop_buffer];
            alDeleteBuffers(2, earcon_buffers.as_ptr());

            alcMakeContextCurrent(null_mut());
            alcDestroyContext(self.context);
            alcCloseDevice(self.device);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn count_zero_crossings(samples: &[i16]) -> usize {
        samples
            .windows(2)
            .filter(|w| (w[0] < 0 && w[1] >= 0) || (w[0] >= 0 && w[1] < 0))
            .count()
    }

    /// Needs OpenAL but no sound card: its silent output stands in.
    #[test]
    fn the_voice_plays_again_after_running_dry() {
        std::env::set_var("ALSOFT_DRIVERS", "null");
        let mut playback = SpatialPlayback::open().expect("OpenAL's silent output");
        let frame = [0i16; 960];
        let state = |playback: &SpatialPlayback| {
            let mut state: c_int = 0;
            unsafe { alGetSourcei(playback.source, AL_SOURCE_STATE, &mut state) };
            state
        };
        playback.push_pcm_i16(&frame);
        playback.push_pcm_i16(&frame);
        assert_eq!(state(&playback), AL_PLAYING);
        std::thread::sleep(std::time::Duration::from_millis(200));
        assert_eq!(state(&playback), AL_STOPPED);
        playback.push_pcm_i16(&frame);
        assert_eq!(playback.queued_frames(), 1);
        playback.push_pcm_i16(&frame);
        assert_eq!(state(&playback), AL_PLAYING);
    }

    #[test]
    fn synthesize_earcon_length_amplitude_and_pitch_direction() {
        let start = synthesize_earcon_pcm48k(true);
        let stop = synthesize_earcon_pcm48k(false);

        assert_eq!(start.len(), 14_880);
        assert_eq!(stop.len(), 14_880);
        assert_eq!(start[0], 0);
        assert_eq!(stop[0], 0);

        let expected_peak = (0.16_f64 * f64::from(i16::MAX)) as i16;
        let start_peak = start.iter().map(|s| s.saturating_abs()).max().unwrap();
        let stop_peak = stop.iter().map(|s| s.saturating_abs()).max().unwrap();
        assert!(
            (start_peak - expected_peak).abs() <= 350,
            "start peak {start_peak} should be ~{expected_peak}"
        );
        assert!(
            (stop_peak - expected_peak).abs() <= 350,
            "stop peak {stop_peak} should be ~{expected_peak}"
        );

        // Compare the solo segments of note 0 (0..90 ms) and note 1 (220..310 ms).
        let note0_end = (EARCON_GAP_SEC * SAMPLE_RATE_HZ) as usize;
        let note1_solo_start = (EARCON_NOTE_SEC * SAMPLE_RATE_HZ) as usize;
        assert!(
            count_zero_crossings(&start[note1_solo_start..])
                > count_zero_crossings(&start[..note0_end]),
            "start earcon pitch should rise (E5 -> B5)"
        );
        assert!(
            count_zero_crossings(&stop[..note0_end])
                > count_zero_crossings(&stop[note1_solo_start..]),
            "stop earcon pitch should fall (G5 -> C5)"
        );
    }
}
