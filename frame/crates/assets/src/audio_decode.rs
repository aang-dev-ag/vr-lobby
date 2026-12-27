//! Validated image decoding (PNG/JPEG/WebP -> RGBA8), audio decoding (WAV/MP3/OGG-Vorbis ->
//! 48 kHz mono/stereo `i16` PCM via `symphonia`), and the `WorldSoundsManager` state machine
//! matching `web/src/world/assets/worldSounds.ts`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{Cursor, ErrorKind};

use image::imageops::FilterType;
use image::ImageFormat;
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use vr_lobby_proto::world::{
    WorldAssetMime, WorldEntity, WorldEvent, WorldPatch, WorldScalar, WorldScalars, WorldSound,
    WORLD_ASSET_MAX_IMAGE_PIXELS, WORLD_ASSET_MAX_SOUND_SECONDS,
};
use vr_lobby_proto::world_store::WorldDelta;
use vr_lobby_proto::PatchField;

use crate::inspect::AssetError;
use crate::sniff::{image_size, sniff_mime, sound_seconds};

pub const TARGET_SAMPLE_RATE: u32 = 48_000;
/// Maximum decoded frames at 48 kHz (300 s * 48 kHz = 14.4M frames).
pub const MAX_DECODED_FRAMES: usize =
    (WORLD_ASSET_MAX_SOUND_SECONDS as usize) * (TARGET_SAMPLE_RATE as usize);
/// More simultaneous sounds are hard to distinguish and expensive to mix; oldest yields.
pub const MAX_PLAYING: usize = 16;
/// Non-looping sounds older than this when audio becomes ready / asset finishes are skipped.
pub const LATE_MS: u64 = 5_000;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DecodedImage {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
    /// True when any pixel has alpha < 128 (`protocol/world.md` §1 cutout rule).
    pub has_cutout_alpha: bool,
}

/// Validates and decodes a PNG, JPEG, or WebP picture into RGBA8 pixels, resizing down so the
/// longer edge is at most `max_px` (if `max_px > 0`).
pub fn decode_image_rgba8(bytes: &[u8], max_px: u32) -> Result<DecodedImage, AssetError> {
    let Some(mime) = sniff_mime(bytes) else {
        return Err(AssetError::invalid(
            "the picture is not a PNG, JPEG or WebP image",
        ));
    };
    let format = match mime {
        WorldAssetMime::ImagePng => ImageFormat::Png,
        WorldAssetMime::ImageJpeg => ImageFormat::Jpeg,
        WorldAssetMime::ImageWebp => ImageFormat::WebP,
        _ => {
            return Err(AssetError::invalid(
                "the picture is not a PNG, JPEG or WebP image",
            ));
        }
    };
    let Some(size) = image_size(bytes, mime) else {
        return Err(AssetError::invalid(
            "the picture is broken: its size cannot be read",
        ));
    };
    if (size.width as u64) * (size.height as u64) > WORLD_ASSET_MAX_IMAGE_PIXELS as u64 {
        return Err(AssetError::limit(format!(
            "the picture is {} x {}; at most 8192 x 8192 pixels are allowed",
            size.width, size.height
        )));
    }
    let img = image::load_from_memory_with_format(bytes, format)
        .map_err(|err| AssetError::invalid(format!("the picture could not be decoded: {err}")))?;
    let w = img.width();
    let h = img.height();
    if (w as u64) * (h as u64) > WORLD_ASSET_MAX_IMAGE_PIXELS as u64 {
        return Err(AssetError::limit(format!(
            "the picture is {w} x {h}; at most 8192 x 8192 pixels are allowed"
        )));
    }
    let resized = if max_px > 0 && w.max(h) > max_px {
        let factor = max_px as f64 / w.max(h) as f64;
        let new_w = ((w as f64 * factor).round() as u32).max(1);
        let new_h = ((h as f64 * factor).round() as u32).max(1);
        img.resize_exact(new_w, new_h, FilterType::Lanczos3)
    } else {
        img
    };
    let rgba_img = resized.into_rgba8();
    let width = rgba_img.width();
    let height = rgba_img.height();
    let rgba = rgba_img.into_raw();
    let has_cutout_alpha = rgba.as_chunks::<4>().0.iter().any(|px| px[3] < 128);
    Ok(DecodedImage {
        width,
        height,
        rgba,
        has_cutout_alpha,
    })
}

#[derive(Clone, Debug, PartialEq)]
pub struct DecodedAudio {
    /// Always `TARGET_SAMPLE_RATE` (48 000 Hz).
    pub sample_rate: u32,
    /// `1` (mono) or `2` (stereo).
    pub channels: u16,
    /// Interleaved `i16` PCM samples.
    pub samples: Vec<i16>,
    pub duration_s: f64,
}

fn downmix_to_mono_or_stereo(interleaved: &[f32], src_channels: usize) -> (Vec<f32>, u16) {
    if src_channels == 1 {
        return (interleaved.to_vec(), 1);
    }
    if src_channels == 2 {
        return (interleaved.to_vec(), 2);
    }
    let frames = interleaved.len() / src_channels;
    let mut out = Vec::with_capacity(frames * 2);
    for frame in interleaved.chunks_exact(src_channels) {
        let mut l = frame[0];
        let mut r = frame[1];
        if src_channels >= 3 {
            // Mix center and remaining surround channels evenly into L/R.
            let extra_gain = 1.0 / ((src_channels - 2) as f32).sqrt();
            for &s in &frame[2..] {
                l += s * 0.5 * extra_gain;
                r += s * 0.5 * extra_gain;
            }
        }
        out.push(l);
        out.push(r);
    }
    (out, 2)
}

fn resample_linear(input: &[f32], channels: usize, src_rate: u32, dst_rate: u32) -> Vec<f32> {
    if input.is_empty() || channels == 0 || src_rate == 0 || src_rate == dst_rate {
        return input.to_vec();
    }
    let src_frames = input.len() / channels;
    if src_frames == 0 {
        return Vec::new();
    }
    let ratio = dst_rate as f64 / src_rate as f64;
    let dst_frames = ((src_frames as f64 * ratio).round() as usize).clamp(1, MAX_DECODED_FRAMES);
    let mut out = Vec::with_capacity(dst_frames * channels);
    let max_idx = src_frames - 1;
    let step = src_rate as f64 / dst_rate as f64;
    for i in 0..dst_frames {
        let pos = i as f64 * step;
        let idx0 = (pos.floor() as usize).min(max_idx);
        let idx1 = (idx0 + 1).min(max_idx);
        let frac = (pos - idx0 as f64) as f32;
        for ch in 0..channels {
            let s0 = input[idx0 * channels + ch];
            let s1 = input[idx1 * channels + ch];
            out.push(s0 + (s1 - s0) * frac);
        }
    }
    out
}

/// Validates and decodes WAV, MP3, or OGG-Vorbis bytes into interleaved 48 kHz mono/stereo `i16`
/// PCM. OGG Opus is not compiled into `symphonia` in this workspace and returns a descriptive
/// `AssetError`.
pub fn decode_audio_pcm48k(bytes: &[u8]) -> Result<DecodedAudio, AssetError> {
    let Some(mime) = sniff_mime(bytes) else {
        return Err(AssetError::invalid(
            "the sound is not a WAV, MP3 or OGG file",
        ));
    };
    let ext = match mime {
        WorldAssetMime::AudioWav => "wav",
        WorldAssetMime::AudioMpeg => "mp3",
        WorldAssetMime::AudioOgg => "ogg",
        _ => {
            return Err(AssetError::invalid(
                "the sound is not a WAV, MP3 or OGG file",
            ));
        }
    };
    let Some(header_s) = sound_seconds(bytes, mime) else {
        return Err(AssetError::invalid(
            "the sound is broken or uses a codec that is not supported (OGG has to be Opus or Vorbis)",
        ));
    };
    if header_s > WORLD_ASSET_MAX_SOUND_SECONDS as f64 {
        return Err(AssetError::limit(format!(
            "the sound is {} s long; at most {} s are allowed",
            header_s.round(),
            WORLD_ASSET_MAX_SOUND_SECONDS
        )));
    }

    let cursor = Cursor::new(bytes.to_vec());
    let mss = MediaSourceStream::new(Box::new(cursor), Default::default());
    let mut hint = Hint::new();
    hint.with_extension(ext);

    let probed = symphonia::default::get_probe()
        .format(
            &hint,
            mss,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|err| AssetError::invalid(format!("the sound could not be opened: {err}")))?;

    let mut format = probed.format;
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or_else(|| AssetError::invalid("the sound contains no supported audio track"))?;
    let track_id = track.id;
    let mut src_rate = track.codec_params.sample_rate.unwrap_or(0);
    let mut src_channels = track
        .codec_params
        .channels
        .map(|c| c.count())
        .unwrap_or(0);

    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|err| {
            let msg = if mime == WorldAssetMime::AudioOgg {
                format!("the OGG sound uses an unsupported codec ({err}); Vorbis is supported")
            } else {
                format!("the sound codec is not supported: {err}")
            };
            AssetError::invalid(msg)
        })?;

    let mut pcm_f32: Vec<f32> = Vec::new();
    let mut out_channels: u16 = 0;

    loop {
        let packet = match format.next_packet() {
            Ok(pkt) => pkt,
            Err(SymphoniaError::IoError(err)) if err.kind() == ErrorKind::UnexpectedEof => break,
            Err(SymphoniaError::ResetRequired) => break,
            Err(err) => {
                if pcm_f32.is_empty() {
                    return Err(AssetError::invalid(format!(
                        "the sound could not be read: {err}"
                    )));
                }
                break;
            }
        };
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(SymphoniaError::DecodeError(err)) => {
                if pcm_f32.is_empty() {
                    return Err(AssetError::invalid(format!(
                        "the sound could not be decoded: {err}"
                    )));
                }
                continue;
            }
            Err(SymphoniaError::IoError(err)) if err.kind() == ErrorKind::UnexpectedEof => break,
            Err(err) => {
                if pcm_f32.is_empty() {
                    return Err(AssetError::invalid(format!(
                        "the sound could not be decoded: {err}"
                    )));
                }
                break;
            }
        };
        let spec = *decoded.spec();
        if src_rate == 0 {
            src_rate = spec.rate;
        }
        if src_channels == 0 {
            src_channels = spec.channels.count();
        }
        if src_rate == 0 || src_channels == 0 {
            return Err(AssetError::invalid(
                "the sound header has no valid sample rate or channel count",
            ));
        }

        let mut sample_buf = SampleBuffer::<f32>::new(decoded.capacity() as u64, spec);
        sample_buf.copy_interleaved_ref(decoded);
        let (mixed, ch) = downmix_to_mono_or_stereo(sample_buf.samples(), spec.channels.count());
        if out_channels == 0 {
            out_channels = ch;
        } else if out_channels != ch {
            // Normalize channel count if a packet changed layout mid-stream.
            if out_channels == 2 && ch == 1 {
                for s in mixed {
                    pcm_f32.push(s);
                    pcm_f32.push(s);
                }
                continue;
            } else {
                for pair in mixed.as_chunks::<2>().0 {
                    pcm_f32.push((pair[0] + pair[1]) * 0.5);
                }
                continue;
            }
        }
        pcm_f32.extend_from_slice(&mixed);

        let max_src_frames = ((MAX_DECODED_FRAMES as u64) * (src_rate as u64)
            / (TARGET_SAMPLE_RATE as u64))
            .saturating_add(TARGET_SAMPLE_RATE as u64) as usize;
        if pcm_f32.len() / (out_channels as usize) > max_src_frames {
            return Err(AssetError::limit(format!(
                "the sound exceeds the {} s decoded length limit",
                WORLD_ASSET_MAX_SOUND_SECONDS
            )));
        }
    }

    if pcm_f32.is_empty() || out_channels == 0 || src_rate == 0 {
        return Err(AssetError::invalid(
            "the sound contains no decodable audio samples",
        ));
    }

    let resampled = resample_linear(&pcm_f32, out_channels as usize, src_rate, TARGET_SAMPLE_RATE);
    let max_samples = MAX_DECODED_FRAMES.saturating_mul(out_channels as usize);
    if resampled.len() > max_samples {
        return Err(AssetError::limit(format!(
            "the sound exceeds the {} s decoded length limit",
            WORLD_ASSET_MAX_SOUND_SECONDS
        )));
    }
    let samples: Vec<i16> = resampled
        .into_iter()
        .map(|s| (s.clamp(-1.0, 1.0) * 32_767.0).round() as i16)
        .collect();
    let frames = samples.len() / (out_channels as usize);
    Ok(DecodedAudio {
        sample_rate: TARGET_SAMPLE_RATE,
        channels: out_channels,
        samples,
        duration_s: frames as f64 / TARGET_SAMPLE_RATE as f64,
    })
}

// --- WorldSoundsManager state machine (matching web/src/world/assets/worldSounds.ts) ---

#[derive(Clone, Debug, PartialEq)]
pub struct SoundSnapshotEntry {
    pub id: String,
    pub at_s: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub enum SoundCommand {
    RequestDecode {
        asset: String,
    },
    Start {
        id: String,
        asset: String,
        offset_s: f64,
        looping: bool,
        volume: f32,
        ref_distance: f32,
    },
    UpdateParams {
        id: String,
        looping: bool,
        volume: f32,
        ref_distance: f32,
    },
    Stop {
        id: String,
    },
}

#[derive(Clone, Copy, Debug)]
struct WantedSound {
    since_ms: u64,
    from_s: f64,
}

#[derive(Clone, Copy, Debug)]
struct PlayingVoice {
    started_at_s: f64,
}

struct SoundItem {
    sound: WorldSound,
    wanted: Option<WantedSound>,
    voice: Option<PlayingVoice>,
}

/// Platform-independent state machine for spatial entity sounds (`protocol/world.md` §6).
pub struct WorldSoundsManager {
    items: BTreeMap<String, SoundItem>,
    /// Start-order list of currently playing entity ids (oldest at index 0).
    playing: Vec<String>,
    /// Entities waiting for audio unlock or decoded sound buffers.
    waiting: Vec<String>,
    /// Asset hashes that failed decoding (prevents repeated decode attempts).
    broken_assets: HashSet<String>,
    /// Asset hashes currently requested for decoding.
    decode_requested: HashSet<String>,
    asset_users: HashMap<String, HashSet<String>>,
    just_reset: bool,
    taking_over: bool,
}

impl Default for WorldSoundsManager {
    fn default() -> Self {
        Self::new()
    }
}

impl WorldSoundsManager {
    pub fn new() -> Self {
        Self {
            items: BTreeMap::new(),
            playing: Vec::new(),
            waiting: Vec::new(),
            broken_assets: HashSet::new(),
            decode_requested: HashSet::new(),
            asset_users: HashMap::new(),
            just_reset: false,
            taking_over: false,
        }
    }

    pub fn playing_ids(&self) -> Vec<String> {
        self.playing.clone()
    }

    pub fn waiting_ids(&self) -> Vec<String> {
        self.waiting.clone()
    }

    pub fn asset_refs(&self) -> HashSet<String> {
        self.asset_users.keys().cloned().collect()
    }

    /// Initializes from an existing world snapshot: only looping sounds with `autoplay` start.
    pub fn seed_entities(&mut self, entities: &[WorldEntity], now_ms: u64) {
        for entity in entities {
            if let Some(sound) = &entity.sound {
                let play = sound.autoplay == Some(true) && sound.loop_sound == Some(true);
                self.set_item(&entity.id, sound.clone(), play, now_ms);
            }
        }
    }

    /// Ends a synchronous reset/physics/spawn takeover batch (mirrors JS `queueMicrotask`).
    pub fn end_batch(&mut self) {
        self.just_reset = false;
        self.taking_over = false;
    }

    pub fn on_reset(&mut self, out: &mut Vec<SoundCommand>) {
        let ids: Vec<String> = self.items.keys().cloned().collect();
        for id in ids {
            self.drop_item(&id, out);
        }
        self.just_reset = true;
    }

    pub fn on_physics(&mut self) {
        if self.just_reset {
            self.taking_over = true;
        }
    }

    pub fn on_spawn(&mut self, entity: &WorldEntity, now_ms: u64, out: &mut Vec<SoundCommand>) {
        self.drop_item(&entity.id, out);
        if let Some(sound) = &entity.sound {
            let looping = sound.loop_sound == Some(true);
            let play = sound.autoplay == Some(true) && (looping || !self.taking_over);
            self.set_item(&entity.id, sound.clone(), play, now_ms);
        }
    }

    pub fn on_update(
        &mut self,
        entity: &WorldEntity,
        patch: &WorldPatch,
        now_ms: u64,
        out: &mut Vec<SoundCommand>,
    ) {
        if patch.sound.is_absent() {
            return;
        }
        match &patch.sound {
            PatchField::Remove => self.drop_item(&entity.id, out),
            PatchField::Set(_) => {
                let Some(next_sound) = &entity.sound else {
                    self.drop_item(&entity.id, out);
                    return;
                };
                self.replace_item(&entity.id, next_sound.clone(), now_ms, out);
            }
            PatchField::Absent => {}
        }
    }

    pub fn on_remove(&mut self, id: &str, out: &mut Vec<SoundCommand>) {
        self.drop_item(id, out);
    }

    pub fn on_event(
        &mut self,
        event: &WorldEvent,
        remote: bool,
        now_ms: u64,
        out: &mut Vec<SoundCommand>,
    ) {
        let Some(id) = event.id.as_deref() else {
            return;
        };
        if !self.items.contains_key(id) {
            return;
        }
        match event.name.as_str() {
            "play" => {
                let from = if remote {
                    event
                        .data
                        .as_ref()
                        .and_then(|d| d.get("at_s"))
                        .and_then(|v| match v {
                            WorldScalar::Number(n) if n.is_finite() && *n > 0.0 => Some(*n),
                            _ => None,
                        })
                        .unwrap_or(0.0)
                } else {
                    0.0
                };
                self.play_item(id, from, now_ms, out);
            }
            "stop" => self.stop_item(id, out),
            _ => {}
        }
    }

    /// Applies a `WorldDelta` from `vr_lobby_proto::world_store::WorldStore`.
    pub fn apply_delta(
        &mut self,
        delta: &WorldDelta,
        remote: bool,
        now_ms: u64,
        out: &mut Vec<SoundCommand>,
    ) {
        match delta {
            WorldDelta::Reset => self.on_reset(out),
            WorldDelta::Physics(_) => self.on_physics(),
            WorldDelta::Spawn(entity) => self.on_spawn(entity, now_ms, out),
            WorldDelta::Update { entity, patch } => self.on_update(entity, patch, now_ms, out),
            WorldDelta::Remove { id } => self.on_remove(id, out),
            WorldDelta::Event(event) => self.on_event(event, remote, now_ms, out),
            WorldDelta::Owner { .. }
            | WorldDelta::PeerEngines(_)
            | WorldDelta::ActiveRules(_)
            | WorldDelta::AssetMeta { .. } => {}
        }
    }

    pub fn mark_voice_ended(&mut self, id: &str) {
        self.playing.retain(|p| p != id);
        if let Some(item) = self.items.get_mut(id) {
            item.voice = None;
        }
    }

    pub fn mark_asset_broken(&mut self, hash: &str, out: &mut Vec<SoundCommand>) {
        self.broken_assets.insert(hash.to_string());
        self.decode_requested.remove(hash);
        let users: Vec<String> = self
            .asset_users
            .get(hash)
            .map(|u| u.iter().cloned().collect())
            .unwrap_or_default();
        for id in users {
            self.stop_item(&id, out);
        }
    }

    pub fn clear_asset_broken(&mut self, hash: &str) {
        self.broken_assets.remove(hash);
        self.decode_requested.remove(hash);
    }

    /// Advances waiting sounds: expires stale non-looping triggers, requests decoding for ready
    /// assets, starts voices when `audio_ready` and buffer duration is known, and enforces
    /// `MAX_PLAYING` by evicting the oldest voice.
    pub fn tick(
        &mut self,
        now_ms: u64,
        audio_time_s: f64,
        audio_ready: bool,
        duration_of: impl Fn(&str) -> Option<f64>,
        out: &mut Vec<SoundCommand>,
    ) {
        let waiting_ids = self.waiting.clone();
        for id in waiting_ids {
            let Some((asset, looping, volume, ref_distance, wanted)) = self
                .items
                .get(&id)
                .and_then(|item| {
                    let wanted = item.wanted?;
                    Some((
                        item.sound.asset.clone(),
                        item.sound.loop_sound == Some(true),
                        item.sound.volume.unwrap_or(1.0),
                        item.sound.ref_distance.unwrap_or(1.0),
                        wanted,
                    ))
                })
            else {
                self.waiting.retain(|w| w != &id);
                continue;
            };

            if !looping && now_ms.saturating_sub(wanted.since_ms) > LATE_MS {
                if let Some(item) = self.items.get_mut(&id) {
                    item.wanted = None;
                }
                self.waiting.retain(|w| w != &id);
                continue;
            }
            if !audio_ready || self.broken_assets.contains(&asset) {
                continue;
            }

            if let Some(duration) = duration_of(&asset) {
                self.decode_requested.remove(&asset);
                let offset_s = if duration > 0.0 {
                    wanted.from_s % duration
                } else {
                    0.0
                };
                self.waiting.retain(|w| w != &id);
                if let Some(item) = self.items.get_mut(&id) {
                    item.wanted = None;
                    item.voice = Some(PlayingVoice {
                        started_at_s: audio_time_s - offset_s,
                    });
                }
                self.playing.retain(|p| p != &id);
                self.playing.push(id.clone());
                out.push(SoundCommand::Start {
                    id,
                    asset,
                    offset_s,
                    looping,
                    volume,
                    ref_distance,
                });
                while self.playing.len() > MAX_PLAYING {
                    let oldest = self.playing[0].clone();
                    self.stop_item(&oldest, out);
                }
            } else if self.decode_requested.insert(asset.clone()) {
                out.push(SoundCommand::RequestDecode { asset });
            }
        }
    }

    pub fn snapshot(&self, audio_time_s: f64) -> Vec<SoundSnapshotEntry> {
        let mut out = Vec::new();
        for id in &self.playing {
            if let Some(item) = self.items.get(id) {
                if item.sound.loop_sound == Some(true) {
                    let at_s = item
                        .voice
                        .map(|v| (audio_time_s - v.started_at_s).max(0.0))
                        .unwrap_or(0.0);
                    out.push(SoundSnapshotEntry {
                        id: id.clone(),
                        at_s,
                    });
                }
            }
        }
        for id in &self.waiting {
            if let Some(item) = self.items.get(id) {
                if item.sound.loop_sound == Some(true) {
                    let at_s = item.wanted.map(|w| w.from_s).unwrap_or(0.0);
                    out.push(SoundSnapshotEntry {
                        id: id.clone(),
                        at_s,
                    });
                }
            }
        }
        out
    }

    /// Produces `play` / `stop` join events matching `web/src/world/assets/worldSounds.ts`.
    pub fn join_events(&self, audio_time_s: f64) -> Vec<WorldEvent> {
        let running: HashMap<String, f64> = self
            .snapshot(audio_time_s)
            .into_iter()
            .map(|e| (e.id, e.at_s))
            .collect();
        let mut events = Vec::new();
        for (id, item) in &self.items {
            if item.sound.loop_sound != Some(true) {
                continue;
            }
            if let Some(&at) = running.get(id) {
                let mut data = WorldScalars::new();
                data.insert(
                    "at_s".to_string(),
                    WorldScalar::Number((at * 1000.0).round() / 1000.0),
                );
                events.push(WorldEvent {
                    name: "play".to_string(),
                    id: Some(id.clone()),
                    other: None,
                    peer_id: None,
                    data: Some(data),
                });
            } else if item.sound.autoplay == Some(true) {
                events.push(WorldEvent {
                    name: "stop".to_string(),
                    id: Some(id.clone()),
                    other: None,
                    peer_id: None,
                    data: None,
                });
            }
        }
        events
    }

    pub fn restore(
        &mut self,
        snapshot: &[SoundSnapshotEntry],
        now_ms: u64,
        out: &mut Vec<SoundCommand>,
    ) {
        let to_stop: Vec<String> = self
            .waiting
            .iter()
            .chain(self.playing.iter())
            .cloned()
            .collect();
        for id in to_stop {
            self.stop_item(&id, out);
        }
        for entry in snapshot {
            if self.items.contains_key(&entry.id) {
                self.play_item(&entry.id, entry.at_s, now_ms, out);
            }
        }
    }

    fn set_item(&mut self, id: &str, sound: WorldSound, play: bool, now_ms: u64) {
        self.asset_users
            .entry(sound.asset.clone())
            .or_default()
            .insert(id.to_string());
        self.items.insert(
            id.to_string(),
            SoundItem {
                sound,
                wanted: if play {
                    Some(WantedSound {
                        since_ms: now_ms,
                        from_s: 0.0,
                    })
                } else {
                    None
                },
                voice: None,
            },
        );
        if play {
            self.waiting.retain(|w| w != id);
            self.waiting.push(id.to_string());
        }
    }

    fn drop_item(&mut self, id: &str, out: &mut Vec<SoundCommand>) {
        if !self.items.contains_key(id) {
            return;
        }
        self.stop_item(id, out);
        if let Some(removed) = self.items.remove(id) {
            let empty = if let Some(users) = self.asset_users.get_mut(&removed.sound.asset) {
                users.remove(id);
                users.is_empty()
            } else {
                false
            };
            if empty {
                self.asset_users.remove(&removed.sound.asset);
                self.decode_requested.remove(&removed.sound.asset);
            }
        }
    }

    fn replace_item(
        &mut self,
        id: &str,
        sound: WorldSound,
        now_ms: u64,
        out: &mut Vec<SoundCommand>,
    ) {
        let same_asset = self
            .items
            .get(id)
            .is_some_and(|item| item.sound.asset == sound.asset);
        if !same_asset {
            self.drop_item(id, out);
            let play = sound.autoplay == Some(true);
            self.set_item(id, sound, play, now_ms);
            return;
        }
        let should_play = {
            let item = self.items.get_mut(id).expect("checked same_asset");
            let before_autoplay = item.sound.autoplay == Some(true);
            item.sound = sound.clone();
            if item.voice.is_some() {
                out.push(SoundCommand::UpdateParams {
                    id: id.to_string(),
                    looping: sound.loop_sound == Some(true),
                    volume: sound.volume.unwrap_or(1.0),
                    ref_distance: sound.ref_distance.unwrap_or(1.0),
                });
            }
            sound.autoplay == Some(true) && !before_autoplay && item.voice.is_none()
        };
        if should_play {
            self.play_item(id, 0.0, now_ms, out);
        }
    }

    fn play_item(&mut self, id: &str, from_s: f64, now_ms: u64, out: &mut Vec<SoundCommand>) {
        self.stop_item(id, out);
        if let Some(item) = self.items.get_mut(id) {
            item.wanted = Some(WantedSound {
                since_ms: now_ms,
                from_s,
            });
            self.waiting.retain(|w| w != id);
            self.waiting.push(id.to_string());
        }
    }

    fn stop_item(&mut self, id: &str, out: &mut Vec<SoundCommand>) {
        let had_voice = if let Some(item) = self.items.get_mut(id) {
            item.wanted = None;
            item.voice.take().is_some()
        } else {
            false
        };
        self.waiting.retain(|w| w != id);
        self.playing.retain(|p| p != id);
        if had_voice {
            out.push(SoundCommand::Stop { id: id.to_string() });
        }
    }
}
