//! vr-lobby World Protocol v1 — exact Rust counterpart to `protocol/world.md`,
//! `protocol/schema.json` (`World*`), and `web/src/world/{types,messages,stateCodec,assets/chunkCodec}.ts`.

use std::collections::BTreeMap;

use anyhow::{bail, Context, Result};
use serde::{de, Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Value};

use crate::packets::{decode_smallest_three, encode_smallest_three, js_round};

pub const WORLD_VERSION: u8 = 1;
pub const WORLD_CHANNEL: &str = "world";
pub const WORLD_STATE_CHANNEL: &str = "world-state";
pub const WORLD_ASSETS_CHANNEL: &str = "world-assets";

pub const WORLD_MAX_ENTITIES: usize = 256;
pub const WORLD_MAX_ENTITIES_HELD: usize = 512;
pub const WORLD_MAX_TOMBSTONES: usize = 512;
pub const WORLD_MAX_MESSAGE_BYTES: usize = 16_384;
pub const WORLD_QUAT_TOLERANCE: f64 = 0.1;

pub const WORLD_NID_HOST_MIN: u16 = 1;
pub const WORLD_NID_HOST_MAX: u16 = 32_767;
pub const WORLD_NID_GUEST_MIN: u16 = 32_768;
pub const WORLD_NID_GUEST_MAX: u16 = 65_534;

pub const WORLD_MAX_REV: u32 = u32::MAX;
pub const WORLD_MAX_REV_JUMP: u32 = 1_048_576;

pub const WORLD_BOUNDS_M: f64 = 30.0;
pub const WORLD_MIN_SIZE_M: f64 = 0.005;
pub const WORLD_MAX_SIZE_M: f64 = 20.0;
pub const WORLD_MIN_SCALE: f64 = 0.01;
pub const WORLD_MAX_SCALE: f64 = 20.0;
pub const WORLD_MAX_LABEL_CHARS: usize = 200;
pub const WORLD_MAX_TAGS: usize = 8;
pub const WORLD_MIN_MASS_KG: f64 = 0.001;
pub const WORLD_MAX_MASS_KG: f64 = 10_000.0;
pub const WORLD_MAX_SPEED: f64 = 300.0;
pub const WORLD_MAX_GRAVITY: f64 = 100.0;
pub const WORLD_MAX_PARAMS: usize = 16;
pub const WORLD_MAX_PARAM_CHARS: usize = 200;
pub const WORLD_MAX_ENGINES: usize = 32;
pub const WORLD_SCRIPT_MAX_PARTS: usize = 64;
pub const WORLD_MIN_MODEL_SCALE: f64 = 0.0001;
pub const WORLD_MAX_MODEL_SCALE: f64 = 1000.0;
pub const WORLD_MIN_REF_DISTANCE_M: f64 = 0.1;
pub const WORLD_MAX_REF_DISTANCE_M: f64 = 20.0;

pub const WORLD_STATE_MAGIC_VER: u8 = 0xB1;
pub const WORLD_STATE_HEADER_BYTES: usize = 5;
pub const WORLD_STATE_BODY_BYTES: usize = 19;
pub const WORLD_STATE_MAX_PACKET_BYTES: usize = 1100;
pub const WORLD_STATE_MAX_BODIES: usize =
    (WORLD_STATE_MAX_PACKET_BYTES - WORLD_STATE_HEADER_BYTES) / WORLD_STATE_BODY_BYTES; // 57
pub const WORLD_STATE_MAX_HZ: u32 = 30;
pub const WORLD_BODY_FLAG_SLEEPING: u8 = 0x01;

pub const WORLD_ASSET_MAX_BYTES: u32 = 4_194_304;
pub const WORLD_ASSET_MAX_COUNT: usize = 64;
pub const WORLD_ASSET_MAX_TOTAL_BYTES: usize = 50_331_648;
pub const WORLD_ASSET_CHUNK_MAGIC_VER: u8 = 0xC1;
pub const WORLD_ASSET_CHUNK_HEADER_BYTES: usize = 44;
pub const WORLD_ASSET_CHUNK_PAYLOAD_BYTES: usize = 16_384;
pub const WORLD_ASSET_MAX_MODEL_TRIANGLES: usize = 200_000;
pub const WORLD_ASSET_MAX_MODEL_TEXTURES: usize = 16;
pub const WORLD_ASSET_MAX_MODEL_PARTS: usize = 512;
pub const WORLD_ASSET_MAX_IMAGE_PIXELS: usize = 67_108_864;
pub const WORLD_ASSET_MAX_SOUND_SECONDS: u32 = 300;

const MM_PER_M: f64 = 1000.0;
const CM_PER_M: f64 = 100.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorldShapeKind {
    Box,
    Sphere,
    Cylinder,
    Capsule,
    Cone,
    Torus,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct WorldShape {
    pub kind: WorldShapeKind,
    pub size: Vec<f32>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct WorldMaterial {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub emissive: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub opacity: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metalness: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub roughness: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub texture: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorldBodyType {
    Dynamic,
    Fixed,
    Kinematic,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct WorldBody {
    #[serde(rename = "type")]
    pub body_type: WorldBodyType,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mass: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restitution: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub friction: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub linear_damping: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub angular_damping: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gravity_scale: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sensor: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct WorldLabel {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct WorldModel {
    pub asset: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scale: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offset: Option<[f32; 3]>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct WorldSound {
    pub asset: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub volume: Option<f32>,
    #[serde(rename = "loop", skip_serializing_if = "Option::is_none")]
    pub loop_sound: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub autoplay: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ref_distance: Option<f32>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum WorldScalar {
    Number(f64),
    Bool(bool),
    String(String),
}

pub type WorldScalars = BTreeMap<String, WorldScalar>;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct WorldEntity {
    pub id: String,
    pub nid: u16,
    pub creator: u8,
    pub owner: u8,
    pub pos: [f32; 3],
    pub rot: [f32; 4],
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scale: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shape: Option<WorldShape>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub material: Option<WorldMaterial>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<WorldBody>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grabbable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<WorldLabel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tags: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<WorldModel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sound: Option<WorldSound>,
}

/// Three-state patch field matching JSON semantics: absent key / `null` / value.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum PatchField<T> {
    #[default]
    Absent,
    Remove,
    Set(T),
}

impl<T> PatchField<T> {
    pub fn is_absent(&self) -> bool {
        matches!(self, Self::Absent)
    }
}

impl<T: Serialize> Serialize for PatchField<T> {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        match self {
            Self::Absent | Self::Remove => serializer.serialize_none(),
            Self::Set(v) => serializer.serialize_some(v),
        }
    }
}

impl<'de, T: Deserialize<'de>> Deserialize<'de> for PatchField<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        let opt = Option::<T>::deserialize(deserializer).map_err(de::Error::custom)?;
        Ok(match opt {
            None => Self::Remove,
            Some(v) => Self::Set(v),
        })
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct WorldPatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pos: Option<[f32; 3]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rot: Option<[f32; 4]>,
    #[serde(default, skip_serializing_if = "PatchField::is_absent")]
    pub scale: PatchField<f32>,
    #[serde(default, skip_serializing_if = "PatchField::is_absent")]
    pub shape: PatchField<WorldShape>,
    #[serde(default, skip_serializing_if = "PatchField::is_absent")]
    pub material: PatchField<WorldMaterial>,
    #[serde(default, skip_serializing_if = "PatchField::is_absent")]
    pub body: PatchField<WorldBody>,
    #[serde(default, skip_serializing_if = "PatchField::is_absent")]
    pub grabbable: PatchField<bool>,
    #[serde(default, skip_serializing_if = "PatchField::is_absent")]
    pub label: PatchField<WorldLabel>,
    #[serde(default, skip_serializing_if = "PatchField::is_absent")]
    pub tags: PatchField<Vec<String>>,
    #[serde(default, skip_serializing_if = "PatchField::is_absent")]
    pub model: PatchField<WorldModel>,
    #[serde(default, skip_serializing_if = "PatchField::is_absent")]
    pub sound: PatchField<WorldSound>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub linvel: Option<[f32; 3]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub angvel: Option<[f32; 3]>,
}

impl WorldPatch {
    pub fn is_empty(&self) -> bool {
        self.pos.is_none()
            && self.rot.is_none()
            && self.scale.is_absent()
            && self.shape.is_absent()
            && self.material.is_absent()
            && self.body.is_absent()
            && self.grabbable.is_absent()
            && self.label.is_absent()
            && self.tags.is_absent()
            && self.model.is_absent()
            && self.sound.is_absent()
            && self.linvel.is_none()
            && self.angvel.is_none()
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct WorldPhysics {
    pub engine: String,
    pub gravity: [f32; 3],
    #[serde(skip_serializing_if = "Option::is_none")]
    pub time_scale: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub floor: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params: Option<WorldScalars>,
}

pub fn default_world_physics() -> WorldPhysics {
    WorldPhysics {
        engine: "simple".to_string(),
        gravity: [0.0, -9.81, 0.0],
        time_scale: None,
        floor: None,
        params: None,
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct WorldEvent {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub other: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub peer_id: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<WorldScalars>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum WorldAssetMime {
    #[serde(rename = "model/gltf-binary")]
    GltfBinary,
    #[serde(rename = "image/png")]
    ImagePng,
    #[serde(rename = "image/jpeg")]
    ImageJpeg,
    #[serde(rename = "image/webp")]
    ImageWebp,
    #[serde(rename = "audio/mpeg")]
    AudioMpeg,
    #[serde(rename = "audio/ogg")]
    AudioOgg,
    #[serde(rename = "audio/wav")]
    AudioWav,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WorldMessage {
    WorldHello {
        v: u8,
        peer_id: u8,
        engines: Vec<String>,
        entities: u16,
    },
    WorldJoin {
        rev: u32,
        physics: WorldPhysics,
        entities: u16,
    },
    WorldReset {
        rev: u32,
    },
    WorldSpawn {
        rev: u32,
        entity: WorldEntity,
    },
    WorldUpdate {
        rev: u32,
        id: String,
        nid: u16,
        patch: WorldPatch,
    },
    WorldRemove {
        rev: u32,
        id: String,
    },
    WorldPhysics {
        rev: u32,
        physics: WorldPhysics,
    },
    WorldOwn {
        id: String,
        nid: u16,
        peer_id: u8,
        seq: u32,
    },
    WorldEvent {
        event: WorldEvent,
    },
    WorldEngines {
        engines: Vec<String>,
    },
    WorldAssetNeed {
        hash: String,
    },
    WorldAssetMeta {
        hash: String,
        size: u32,
        mime: WorldAssetMime,
    },
    WorldAssetNone {
        hash: String,
    },
    WorldScript {
        name: String,
        load: u32,
        part: u8,
        parts: u8,
        text: String,
    },
    WorldScriptEnd {
        name: String,
    },
    WorldTalk {
        on: bool,
    },
}

/// Forward-compatible result from validating a JSON message on `"world"`.
#[derive(Clone, Debug, PartialEq)]
pub enum ParsedWorldMessage {
    Message(Box<WorldMessage>),
    UnsupportedVersion { version: Value },
    UnknownType { msg_type: String },
}

pub fn is_valid_world_id(s: &str) -> bool {
    let b = s.as_bytes();
    if b.is_empty() || b.len() > 48 {
        return false;
    }
    let first = b[0];
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    b[1..]
        .iter()
        .all(|&c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_' || c == b'-')
}

pub fn is_valid_world_engine(s: &str) -> bool {
    let b = s.as_bytes();
    if b.is_empty() || b.len() > 64 {
        return false;
    }
    let first = b[0];
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    b[1..].iter().all(|&c| {
        c.is_ascii_lowercase() || c.is_ascii_digit() || c == b':' || c == b'_' || c == b'-'
    })
}

pub fn is_valid_world_color(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 7
        && b[0] == b'#'
        && b[1..]
            .iter()
            .all(|&c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

pub fn is_valid_world_asset_hash(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 64
        && b.iter()
            .all(|&c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

pub fn is_valid_world_param_key(s: &str) -> bool {
    let b = s.as_bytes();
    if b.is_empty() || b.len() > 48 {
        return false;
    }
    if !b[0].is_ascii_alphabetic() {
        return false;
    }
    b[1..]
        .iter()
        .all(|&c| c.is_ascii_alphanumeric() || c == b'_')
}

pub fn nid_range(peer_id: u8) -> (u16, u16) {
    if peer_id == 0 {
        (WORLD_NID_HOST_MIN, WORLD_NID_HOST_MAX)
    } else {
        (WORLD_NID_GUEST_MIN, WORLD_NID_GUEST_MAX)
    }
}

pub fn is_valid_nid(nid: u16) -> bool {
    (WORLD_NID_HOST_MIN..=WORLD_NID_GUEST_MAX).contains(&nid)
}

fn as_obj<'a>(v: &'a Value, path: &str) -> Result<&'a Map<String, Value>> {
    v.as_object()
        .with_context(|| format!("{path}: must be an object"))
}

fn reject_unknown_keys(obj: &Map<String, Value>, allowed: &[&str], path: &str) -> Result<()> {
    for k in obj.keys() {
        if !allowed.contains(&k.as_str()) {
            bail!("{path}: unknown field '{k}'");
        }
    }
    Ok(())
}

fn parse_number(v: &Value, path: &str, min: f64, max: f64) -> Result<f64> {
    let Some(n) = v.as_f64() else {
        bail!("{path}: must be a number");
    };
    if !n.is_finite() || n < min || n > max {
        bail!("{path}: must be a number from {min} to {max}");
    }
    Ok(n)
}

fn parse_integer(v: &Value, path: &str, min: u64, max: u64) -> Result<u64> {
    let n = parse_number(v, path, min as f64, max as f64)?;
    if n.fract() != 0.0 {
        bail!("{path}: must be a whole number");
    }
    Ok(n as u64)
}

fn parse_bool(v: &Value, path: &str) -> Result<bool> {
    v.as_bool()
        .with_context(|| format!("{path}: must be true or false"))
}

fn parse_id(v: &Value, path: &str) -> Result<String> {
    let s = v
        .as_str()
        .with_context(|| format!("{path}: must be a string"))?;
    if !is_valid_world_id(s) {
        bail!("{path}: invalid id '{s}'");
    }
    Ok(s.to_string())
}

fn parse_color(v: &Value, path: &str) -> Result<String> {
    let s = v
        .as_str()
        .with_context(|| format!("{path}: must be a color string"))?;
    if !is_valid_world_color(s) {
        bail!("{path}: must be lower-case #rrggbb");
    }
    Ok(s.to_string())
}

fn parse_asset(v: &Value, path: &str) -> Result<String> {
    let s = v
        .as_str()
        .with_context(|| format!("{path}: must be an asset hash string"))?;
    if !is_valid_world_asset_hash(s) {
        bail!("{path}: must be 64 lower-case hex digits");
    }
    Ok(s.to_string())
}

fn parse_engine(v: &Value, path: &str) -> Result<String> {
    let s = v
        .as_str()
        .with_context(|| format!("{path}: must be an engine string"))?;
    if !is_valid_world_engine(s) {
        bail!("{path}: invalid engine name '{s}'");
    }
    Ok(s.to_string())
}

fn parse_engines(v: &Value, path: &str) -> Result<Vec<String>> {
    let arr = v
        .as_array()
        .with_context(|| format!("{path}: must be a list"))?;
    if arr.len() > WORLD_MAX_ENGINES {
        bail!("{path}: at most {WORLD_MAX_ENGINES} engines allowed");
    }
    arr.iter()
        .enumerate()
        .map(|(i, e)| parse_engine(e, &format!("{path}[{i}]")))
        .collect()
}

fn parse_peer_id(v: &Value, path: &str) -> Result<u8> {
    Ok(parse_integer(v, path, 0, 1)? as u8)
}

fn parse_rev(v: &Value, path: &str) -> Result<u32> {
    Ok(parse_integer(v, path, 1, WORLD_MAX_REV as u64)? as u32)
}

fn parse_nid(v: &Value, path: &str) -> Result<u16> {
    Ok(parse_integer(
        v,
        path,
        WORLD_NID_HOST_MIN as u64,
        WORLD_NID_GUEST_MAX as u64,
    )? as u16)
}

fn parse_vec3(v: &Value, path: &str, limit: f64) -> Result<[f32; 3]> {
    let arr = v
        .as_array()
        .with_context(|| format!("{path}: must be [x, y, z]"))?;
    if arr.len() != 3 {
        bail!("{path}: must be a list of 3 numbers");
    }
    Ok([
        parse_number(&arr[0], &format!("{path}[0]"), -limit, limit)? as f32,
        parse_number(&arr[1], &format!("{path}[1]"), -limit, limit)? as f32,
        parse_number(&arr[2], &format!("{path}[2]"), -limit, limit)? as f32,
    ])
}

fn parse_quat(v: &Value, path: &str) -> Result<[f32; 4]> {
    let arr = v
        .as_array()
        .with_context(|| format!("{path}: must be [x, y, z, w]"))?;
    if arr.len() != 4 {
        bail!("{path}: must be a list of 4 numbers");
    }
    let x = parse_number(&arr[0], &format!("{path}[0]"), -2.0, 2.0)?;
    let y = parse_number(&arr[1], &format!("{path}[1]"), -2.0, 2.0)?;
    let z = parse_number(&arr[2], &format!("{path}[2]"), -2.0, 2.0)?;
    let w = parse_number(&arr[3], &format!("{path}[3]"), -2.0, 2.0)?;
    let len = (x * x + y * y + z * z + w * w).sqrt();
    if (len - 1.0).abs() > WORLD_QUAT_TOLERANCE {
        bail!("{path}: must be a unit quaternion (length={len:.3})");
    }
    Ok([
        (x / len) as f32,
        (y / len) as f32,
        (z / len) as f32,
        (w / len) as f32,
    ])
}

fn parse_shape(v: &Value, path: &str) -> Result<WorldShape> {
    let obj = as_obj(v, path)?;
    reject_unknown_keys(obj, &["kind", "size"], path)?;
    let kind_str = obj
        .get("kind")
        .and_then(|x| x.as_str())
        .with_context(|| format!("{path}.kind: must be a shape kind string"))?;
    let (kind, expected_len) = match kind_str {
        "box" => (WorldShapeKind::Box, 3),
        "sphere" => (WorldShapeKind::Sphere, 1),
        "cylinder" => (WorldShapeKind::Cylinder, 2),
        "capsule" => (WorldShapeKind::Capsule, 2),
        "cone" => (WorldShapeKind::Cone, 2),
        "torus" => (WorldShapeKind::Torus, 2),
        other => bail!("{path}.kind: unknown shape '{other}'"),
    };
    let arr = obj
        .get("size")
        .and_then(|x| x.as_array())
        .with_context(|| format!("{path}.size: must be a list"))?;
    if arr.len() != expected_len {
        bail!("{path}.size: {kind_str} needs {expected_len} numbers");
    }
    let mut size = Vec::with_capacity(expected_len);
    for (i, item) in arr.iter().enumerate() {
        size.push(parse_number(
            item,
            &format!("{path}.size[{i}]"),
            WORLD_MIN_SIZE_M,
            WORLD_MAX_SIZE_M,
        )? as f32);
    }
    if kind == WorldShapeKind::Capsule && size[1] < 2.0 * size[0] {
        bail!("{path}.size: capsule height must be at least twice its radius");
    }
    if kind == WorldShapeKind::Torus && size[1] > size[0] {
        bail!("{path}.size: torus tube must not exceed its radius");
    }
    Ok(WorldShape { kind, size })
}

fn parse_material(v: &Value, path: &str) -> Result<WorldMaterial> {
    let obj = as_obj(v, path)?;
    reject_unknown_keys(
        obj,
        &[
            "color",
            "emissive",
            "opacity",
            "metalness",
            "roughness",
            "texture",
        ],
        path,
    )?;
    Ok(WorldMaterial {
        color: obj
            .get("color")
            .map(|x| parse_color(x, &format!("{path}.color")))
            .transpose()?,
        emissive: obj
            .get("emissive")
            .map(|x| parse_color(x, &format!("{path}.emissive")))
            .transpose()?,
        opacity: obj
            .get("opacity")
            .map(|x| parse_number(x, &format!("{path}.opacity"), 0.0, 1.0))
            .transpose()?
            .map(|n| n as f32),
        metalness: obj
            .get("metalness")
            .map(|x| parse_number(x, &format!("{path}.metalness"), 0.0, 1.0))
            .transpose()?
            .map(|n| n as f32),
        roughness: obj
            .get("roughness")
            .map(|x| parse_number(x, &format!("{path}.roughness"), 0.0, 1.0))
            .transpose()?
            .map(|n| n as f32),
        texture: obj
            .get("texture")
            .map(|x| parse_asset(x, &format!("{path}.texture")))
            .transpose()?,
    })
}

fn parse_body(v: &Value, path: &str) -> Result<WorldBody> {
    let obj = as_obj(v, path)?;
    reject_unknown_keys(
        obj,
        &[
            "type",
            "mass",
            "restitution",
            "friction",
            "linear_damping",
            "angular_damping",
            "gravity_scale",
            "sensor",
        ],
        path,
    )?;
    let bt_str = obj
        .get("type")
        .and_then(|x| x.as_str())
        .with_context(|| format!("{path}.type: required"))?;
    let body_type = match bt_str {
        "dynamic" => WorldBodyType::Dynamic,
        "fixed" => WorldBodyType::Fixed,
        "kinematic" => WorldBodyType::Kinematic,
        other => bail!("{path}.type: invalid body type '{other}'"),
    };
    Ok(WorldBody {
        body_type,
        mass: obj
            .get("mass")
            .map(|x| {
                parse_number(
                    x,
                    &format!("{path}.mass"),
                    WORLD_MIN_MASS_KG,
                    WORLD_MAX_MASS_KG,
                )
            })
            .transpose()?
            .map(|n| n as f32),
        restitution: obj
            .get("restitution")
            .map(|x| parse_number(x, &format!("{path}.restitution"), 0.0, 1.0))
            .transpose()?
            .map(|n| n as f32),
        friction: obj
            .get("friction")
            .map(|x| parse_number(x, &format!("{path}.friction"), 0.0, 2.0))
            .transpose()?
            .map(|n| n as f32),
        linear_damping: obj
            .get("linear_damping")
            .map(|x| parse_number(x, &format!("{path}.linear_damping"), 0.0, 100.0))
            .transpose()?
            .map(|n| n as f32),
        angular_damping: obj
            .get("angular_damping")
            .map(|x| parse_number(x, &format!("{path}.angular_damping"), 0.0, 100.0))
            .transpose()?
            .map(|n| n as f32),
        gravity_scale: obj
            .get("gravity_scale")
            .map(|x| parse_number(x, &format!("{path}.gravity_scale"), -10.0, 10.0))
            .transpose()?
            .map(|n| n as f32),
        sensor: obj
            .get("sensor")
            .map(|x| parse_bool(x, &format!("{path}.sensor")))
            .transpose()?,
    })
}

fn parse_label(v: &Value, path: &str) -> Result<WorldLabel> {
    let obj = as_obj(v, path)?;
    reject_unknown_keys(obj, &["text", "size", "color"], path)?;
    let text = obj
        .get("text")
        .and_then(|x| x.as_str())
        .with_context(|| format!("{path}.text: required string"))?;
    let char_count = text.chars().count();
    if char_count == 0 || char_count > WORLD_MAX_LABEL_CHARS {
        bail!("{path}.text: must be 1 to {WORLD_MAX_LABEL_CHARS} characters");
    }
    Ok(WorldLabel {
        text: text.to_string(),
        size: obj
            .get("size")
            .map(|x| parse_number(x, &format!("{path}.size"), 0.01, 2.0))
            .transpose()?
            .map(|n| n as f32),
        color: obj
            .get("color")
            .map(|x| parse_color(x, &format!("{path}.color")))
            .transpose()?,
    })
}

fn parse_tags(v: &Value, path: &str) -> Result<Vec<String>> {
    let arr = v
        .as_array()
        .with_context(|| format!("{path}: must be a list"))?;
    if arr.len() > WORLD_MAX_TAGS {
        bail!("{path}: at most {WORLD_MAX_TAGS} tags allowed");
    }
    arr.iter()
        .enumerate()
        .map(|(i, x)| parse_id(x, &format!("{path}[{i}]")))
        .collect()
}

fn parse_model(v: &Value, path: &str) -> Result<WorldModel> {
    let obj = as_obj(v, path)?;
    reject_unknown_keys(obj, &["asset", "scale", "offset"], path)?;
    let asset = parse_asset(
        obj.get("asset")
            .with_context(|| format!("{path}.asset: required"))?,
        &format!("{path}.asset"),
    )?;
    Ok(WorldModel {
        asset,
        scale: obj
            .get("scale")
            .map(|x| {
                parse_number(
                    x,
                    &format!("{path}.scale"),
                    WORLD_MIN_MODEL_SCALE,
                    WORLD_MAX_MODEL_SCALE,
                )
            })
            .transpose()?
            .map(|n| n as f32),
        offset: obj
            .get("offset")
            .map(|x| parse_vec3(x, &format!("{path}.offset"), WORLD_BOUNDS_M))
            .transpose()?,
    })
}

fn parse_sound(v: &Value, path: &str) -> Result<WorldSound> {
    let obj = as_obj(v, path)?;
    reject_unknown_keys(
        obj,
        &["asset", "volume", "loop", "autoplay", "ref_distance"],
        path,
    )?;
    let asset = parse_asset(
        obj.get("asset")
            .with_context(|| format!("{path}.asset: required"))?,
        &format!("{path}.asset"),
    )?;
    Ok(WorldSound {
        asset,
        volume: obj
            .get("volume")
            .map(|x| parse_number(x, &format!("{path}.volume"), 0.0, 1.0))
            .transpose()?
            .map(|n| n as f32),
        loop_sound: obj
            .get("loop")
            .map(|x| parse_bool(x, &format!("{path}.loop")))
            .transpose()?,
        autoplay: obj
            .get("autoplay")
            .map(|x| parse_bool(x, &format!("{path}.autoplay")))
            .transpose()?,
        ref_distance: obj
            .get("ref_distance")
            .map(|x| {
                parse_number(
                    x,
                    &format!("{path}.ref_distance"),
                    WORLD_MIN_REF_DISTANCE_M,
                    WORLD_MAX_REF_DISTANCE_M,
                )
            })
            .transpose()?
            .map(|n| n as f32),
    })
}

fn parse_scalars(v: &Value, path: &str) -> Result<WorldScalars> {
    let obj = as_obj(v, path)?;
    if obj.len() > WORLD_MAX_PARAMS {
        bail!("{path}: at most {WORLD_MAX_PARAMS} entries allowed");
    }
    let mut out = WorldScalars::new();
    for (k, val) in obj {
        if !is_valid_world_param_key(k) {
            bail!("{path}: invalid key '{k}'");
        }
        let scalar = if let Some(b) = val.as_bool() {
            WorldScalar::Bool(b)
        } else if let Some(n) = val.as_f64() {
            if !n.is_finite() {
                bail!("{path}.{k}: number must be finite");
            }
            WorldScalar::Number(n)
        } else if let Some(s) = val.as_str() {
            if s.chars().count() > WORLD_MAX_PARAM_CHARS {
                bail!("{path}.{k}: string exceeds {WORLD_MAX_PARAM_CHARS} characters");
            }
            WorldScalar::String(s.to_string())
        } else {
            bail!("{path}.{k}: must be number, boolean, or string");
        };
        out.insert(k.clone(), scalar);
    }
    Ok(out)
}

fn parse_entity(v: &Value, path: &str) -> Result<WorldEntity> {
    let obj = as_obj(v, path)?;
    reject_unknown_keys(
        obj,
        &[
            "id",
            "nid",
            "creator",
            "owner",
            "pos",
            "rot",
            "scale",
            "shape",
            "material",
            "body",
            "grabbable",
            "label",
            "tags",
            "model",
            "sound",
        ],
        path,
    )?;
    let id = parse_id(
        obj.get("id")
            .with_context(|| format!("{path}.id: required"))?,
        &format!("{path}.id"),
    )?;
    let nid = parse_nid(
        obj.get("nid")
            .with_context(|| format!("{path}.nid: required"))?,
        &format!("{path}.nid"),
    )?;
    let creator = parse_peer_id(
        obj.get("creator")
            .with_context(|| format!("{path}.creator: required"))?,
        &format!("{path}.creator"),
    )?;
    let owner = parse_peer_id(
        obj.get("owner")
            .with_context(|| format!("{path}.owner: required"))?,
        &format!("{path}.owner"),
    )?;
    let (min_nid, max_nid) = nid_range(creator);
    if nid < min_nid || nid > max_nid {
        bail!("{path}.nid: must be in {min_nid}..={max_nid} for creator {creator}, got {nid}");
    }
    let pos = parse_vec3(
        obj.get("pos")
            .with_context(|| format!("{path}.pos: required"))?,
        &format!("{path}.pos"),
        WORLD_BOUNDS_M,
    )?;
    let rot = parse_quat(
        obj.get("rot")
            .with_context(|| format!("{path}.rot: required"))?,
        &format!("{path}.rot"),
    )?;
    Ok(WorldEntity {
        id,
        nid,
        creator,
        owner,
        pos,
        rot,
        scale: obj
            .get("scale")
            .map(|x| parse_number(x, &format!("{path}.scale"), WORLD_MIN_SCALE, WORLD_MAX_SCALE))
            .transpose()?
            .map(|n| n as f32),
        shape: obj
            .get("shape")
            .map(|x| parse_shape(x, &format!("{path}.shape")))
            .transpose()?,
        material: obj
            .get("material")
            .map(|x| parse_material(x, &format!("{path}.material")))
            .transpose()?,
        body: obj
            .get("body")
            .map(|x| parse_body(x, &format!("{path}.body")))
            .transpose()?,
        grabbable: obj
            .get("grabbable")
            .map(|x| parse_bool(x, &format!("{path}.grabbable")))
            .transpose()?,
        label: obj
            .get("label")
            .map(|x| parse_label(x, &format!("{path}.label")))
            .transpose()?,
        tags: obj
            .get("tags")
            .map(|x| parse_tags(x, &format!("{path}.tags")))
            .transpose()?,
        model: obj
            .get("model")
            .map(|x| parse_model(x, &format!("{path}.model")))
            .transpose()?,
        sound: obj
            .get("sound")
            .map(|x| parse_sound(x, &format!("{path}.sound")))
            .transpose()?,
    })
}

fn parse_patch_field<T, F>(
    obj: &Map<String, Value>,
    key: &str,
    path: &str,
    parser: F,
) -> Result<PatchField<T>>
where
    F: FnOnce(&Value, &str) -> Result<T>,
{
    match obj.get(key) {
        None => Ok(PatchField::Absent),
        Some(Value::Null) => Ok(PatchField::Remove),
        Some(v) => Ok(PatchField::Set(parser(v, &format!("{path}.{key}"))?)),
    }
}

fn parse_patch(v: &Value, path: &str) -> Result<WorldPatch> {
    let obj = as_obj(v, path)?;
    reject_unknown_keys(
        obj,
        &[
            "pos",
            "rot",
            "scale",
            "shape",
            "material",
            "body",
            "grabbable",
            "label",
            "tags",
            "model",
            "sound",
            "linvel",
            "angvel",
        ],
        path,
    )?;
    Ok(WorldPatch {
        pos: obj
            .get("pos")
            .map(|x| parse_vec3(x, &format!("{path}.pos"), WORLD_BOUNDS_M))
            .transpose()?,
        rot: obj
            .get("rot")
            .map(|x| parse_quat(x, &format!("{path}.rot")))
            .transpose()?,
        scale: parse_patch_field(obj, "scale", path, |x, p| {
            Ok(parse_number(x, p, WORLD_MIN_SCALE, WORLD_MAX_SCALE)? as f32)
        })?,
        shape: parse_patch_field(obj, "shape", path, parse_shape)?,
        material: parse_patch_field(obj, "material", path, parse_material)?,
        body: parse_patch_field(obj, "body", path, parse_body)?,
        grabbable: parse_patch_field(obj, "grabbable", path, parse_bool)?,
        label: parse_patch_field(obj, "label", path, parse_label)?,
        tags: parse_patch_field(obj, "tags", path, parse_tags)?,
        model: parse_patch_field(obj, "model", path, parse_model)?,
        sound: parse_patch_field(obj, "sound", path, parse_sound)?,
        linvel: obj
            .get("linvel")
            .map(|x| parse_vec3(x, &format!("{path}.linvel"), WORLD_MAX_SPEED))
            .transpose()?,
        angvel: obj
            .get("angvel")
            .map(|x| parse_vec3(x, &format!("{path}.angvel"), WORLD_MAX_SPEED))
            .transpose()?,
    })
}

fn parse_physics(v: &Value, path: &str) -> Result<WorldPhysics> {
    let obj = as_obj(v, path)?;
    reject_unknown_keys(
        obj,
        &["engine", "gravity", "time_scale", "floor", "params"],
        path,
    )?;
    Ok(WorldPhysics {
        engine: parse_engine(
            obj.get("engine")
                .with_context(|| format!("{path}.engine: required"))?,
            &format!("{path}.engine"),
        )?,
        gravity: parse_vec3(
            obj.get("gravity")
                .with_context(|| format!("{path}.gravity: required"))?,
            &format!("{path}.gravity"),
            WORLD_MAX_GRAVITY,
        )?,
        time_scale: obj
            .get("time_scale")
            .map(|x| parse_number(x, &format!("{path}.time_scale"), 0.0, 4.0))
            .transpose()?
            .map(|n| n as f32),
        floor: obj
            .get("floor")
            .map(|x| parse_bool(x, &format!("{path}.floor")))
            .transpose()?,
        params: obj
            .get("params")
            .map(|x| parse_scalars(x, &format!("{path}.params")))
            .transpose()?,
    })
}

fn parse_event(v: &Value, path: &str) -> Result<WorldEvent> {
    let obj = as_obj(v, path)?;
    reject_unknown_keys(obj, &["name", "id", "other", "peer_id", "data"], path)?;
    Ok(WorldEvent {
        name: parse_id(
            obj.get("name")
                .with_context(|| format!("{path}.name: required"))?,
            &format!("{path}.name"),
        )?,
        id: obj
            .get("id")
            .map(|x| parse_id(x, &format!("{path}.id")))
            .transpose()?,
        other: obj
            .get("other")
            .map(|x| parse_id(x, &format!("{path}.other")))
            .transpose()?,
        peer_id: obj
            .get("peer_id")
            .map(|x| parse_peer_id(x, &format!("{path}.peer_id")))
            .transpose()?,
        data: obj
            .get("data")
            .map(|x| parse_scalars(x, &format!("{path}.data")))
            .transpose()?,
    })
}

fn parse_mime(v: &Value, path: &str) -> Result<WorldAssetMime> {
    match v.as_str() {
        Some("model/gltf-binary") => Ok(WorldAssetMime::GltfBinary),
        Some("image/png") => Ok(WorldAssetMime::ImagePng),
        Some("image/jpeg") => Ok(WorldAssetMime::ImageJpeg),
        Some("image/webp") => Ok(WorldAssetMime::ImageWebp),
        Some("audio/mpeg") => Ok(WorldAssetMime::AudioMpeg),
        Some("audio/ogg") => Ok(WorldAssetMime::AudioOgg),
        Some("audio/wav") => Ok(WorldAssetMime::AudioWav),
        _ => bail!("{path}: invalid asset mime"),
    }
}

pub fn serialize_world_message(msg: &WorldMessage) -> Result<String> {
    let json = serde_json::to_string(msg).context("serializing world message")?;
    if json.len() > WORLD_MAX_MESSAGE_BYTES {
        bail!(
            "world message exceeds {WORLD_MAX_MESSAGE_BYTES} bytes ({})",
            json.len()
        );
    }
    Ok(json)
}

fn parse_json_hex4(bytes: &[u8]) -> Option<u16> {
    if bytes.len() < 4 || !bytes[..4].iter().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let s = std::str::from_utf8(&bytes[..4]).ok()?;
    u16::from_str_radix(s, 16).ok()
}

/// Reversibly escapes lone UTF-16 surrogate escapes (`\uD800`..=`\uDFFF`) and literal `U+E000`
/// inside JSON string literals so `serde_json` can decode `world_script` parts sliced mid-pair by
/// a UTF-16 peer. Valid surrogate pairs (`\uD800..DBFF\uDC00..DFFF`) and escaped backslashes
/// (`\\ud83d`) are preserved intact.
fn escape_lone_surrogates_in_json(raw: &str) -> String {
    use std::fmt::Write as _;

    let bytes = raw.as_bytes();
    let mut out = String::with_capacity(raw.len());
    let mut i = 0;
    let mut in_string = false;

    while i < bytes.len() {
        if !in_string {
            let ch = raw[i..].chars().next().unwrap();
            out.push(ch);
            if ch == '"' {
                in_string = true;
            }
            i += ch.len_utf8();
            continue;
        }
        match bytes[i] {
            b'"' => {
                out.push('"');
                in_string = false;
                i += 1;
            }
            b'\\' => {
                if i + 1 >= bytes.len() {
                    out.push('\\');
                    i += 1;
                    continue;
                }
                match bytes[i + 1] {
                    b'\\' => {
                        // Consuming backslash pairs keeps the next byte at an even backslash count.
                        out.push_str("\\\\");
                        i += 2;
                    }
                    b'u' => {
                        if let Some(code) = parse_json_hex4(&bytes[i + 2..]) {
                            if code == 0xE000 {
                                out.push_str("\\uE000E");
                                i += 6;
                            } else if (0xD800..=0xDBFF).contains(&code) {
                                let has_low = bytes.len() >= i + 12
                                    && bytes[i + 6] == b'\\'
                                    && bytes[i + 7] == b'u'
                                    && parse_json_hex4(&bytes[i + 8..])
                                        .is_some_and(|lo| (0xDC00..=0xDFFF).contains(&lo));
                                if has_low {
                                    out.push_str(&raw[i..i + 12]);
                                    i += 12;
                                } else {
                                    let _ = write!(out, "\\uE000{code:04x}");
                                    i += 6;
                                }
                            } else if (0xDC00..=0xDFFF).contains(&code) {
                                let _ = write!(out, "\\uE000{code:04x}");
                                i += 6;
                            } else {
                                out.push_str(&raw[i..i + 6]);
                                i += 6;
                            }
                        } else {
                            out.push_str("\\u");
                            i += 2;
                        }
                    }
                    _ => {
                        out.push('\\');
                        let ch = raw[i + 1..].chars().next().unwrap();
                        out.push(ch);
                        i += 1 + ch.len_utf8();
                    }
                }
            }
            _ => {
                let ch = raw[i..].chars().next().unwrap();
                if ch == '\u{E000}' {
                    out.push_str("\\uE000E");
                } else {
                    out.push(ch);
                }
                i += ch.len_utf8();
            }
        }
    }
    out
}

/// Joins `world_script` part `text` values decoded by [`parse_world_message`], reversing the
/// private `U+E000` escape back into UTF-16 code units so surrogate pairs split across part
/// boundaries rejoin losslessly into UTF-8.
pub fn join_world_script_parts(parts: &[String]) -> Result<String> {
    let mut units: Vec<u16> = Vec::new();
    let mut chars = parts.iter().flat_map(|p| p.chars());
    while let Some(ch) = chars.next() {
        if ch == '\u{E000}' {
            let first = chars
                .next()
                .context("truncated surrogate escape in world_script")?;
            if first == 'E' {
                units.push(0xE000);
            } else {
                let hex = [
                    first,
                    chars
                        .next()
                        .context("truncated surrogate escape in world_script")?,
                    chars
                        .next()
                        .context("truncated surrogate escape in world_script")?,
                    chars
                        .next()
                        .context("truncated surrogate escape in world_script")?,
                ];
                if !hex.iter().all(|c| c.is_ascii_hexdigit()) {
                    bail!("invalid surrogate escape in world_script");
                }
                let s: String = hex.into_iter().collect();
                let unit = u16::from_str_radix(&s, 16)
                    .context("invalid surrogate code unit in world_script")?;
                if !(0xD800..=0xDFFF).contains(&unit) {
                    bail!("surrogate escape out of range in world_script: 0x{unit:04x}");
                }
                units.push(unit);
            }
        } else {
            let mut buf = [0u16; 2];
            units.extend_from_slice(ch.encode_utf16(&mut buf));
        }
    }
    String::from_utf16(&units).context("invalid UTF-16 sequence in joined world_script")
}

/// Validates a JSON message received on the `"world"` DataChannel per `protocol/world.md` §1.
/// Top-level unknown fields next to `"type"` are ignored; nested unknown fields are rejected.
pub fn parse_world_message(raw: &str) -> Result<ParsedWorldMessage> {
    if raw.len() > WORLD_MAX_MESSAGE_BYTES {
        bail!(
            "world message too large: {} > {WORLD_MAX_MESSAGE_BYTES}",
            raw.len()
        );
    }
    let (val, used_surrogate_escape): (Value, bool) = match serde_json::from_str(raw) {
        Ok(v) => (v, false),
        Err(orig_err) => {
            let escaped = escape_lone_surrogates_in_json(raw);
            match (escaped != raw)
                .then(|| serde_json::from_str(&escaped).ok())
                .flatten()
            {
                Some(v) => (v, true),
                None => return Err(orig_err).context("parsing world JSON"),
            }
        }
    };
    let obj = as_obj(&val, "message")?;
    let msg_type = obj
        .get("type")
        .and_then(|v| v.as_str())
        .context("message.type: must be a string")?;
    if used_surrogate_escape && msg_type != "world_script" {
        bail!("parsing world JSON: lone UTF-16 surrogate escape outside world_script");
    }

    let msg = match msg_type {
        "world_hello" => {
            let v_val = obj.get("v").cloned().unwrap_or(Value::Null);
            if v_val.as_f64() != Some(WORLD_VERSION as f64) {
                return Ok(ParsedWorldMessage::UnsupportedVersion { version: v_val });
            }
            WorldMessage::WorldHello {
                v: WORLD_VERSION,
                peer_id: parse_peer_id(obj.get("peer_id").context("peer_id: required")?, "peer_id")?,
                engines: parse_engines(obj.get("engines").context("engines: required")?, "engines")?,
                entities: parse_integer(
                    obj.get("entities").context("entities: required")?,
                    "entities",
                    0,
                    WORLD_MAX_ENTITIES_HELD as u64,
                )? as u16,
            }
        }
        "world_join" => WorldMessage::WorldJoin {
            rev: parse_rev(obj.get("rev").context("rev: required")?, "rev")?,
            physics: parse_physics(obj.get("physics").context("physics: required")?, "physics")?,
            entities: parse_integer(
                obj.get("entities").context("entities: required")?,
                "entities",
                0,
                WORLD_MAX_ENTITIES_HELD as u64,
            )? as u16,
        },
        "world_reset" => WorldMessage::WorldReset {
            rev: parse_rev(obj.get("rev").context("rev: required")?, "rev")?,
        },
        "world_spawn" => WorldMessage::WorldSpawn {
            rev: parse_rev(obj.get("rev").context("rev: required")?, "rev")?,
            entity: parse_entity(obj.get("entity").context("entity: required")?, "entity")?,
        },
        "world_update" => WorldMessage::WorldUpdate {
            rev: parse_rev(obj.get("rev").context("rev: required")?, "rev")?,
            id: parse_id(obj.get("id").context("id: required")?, "id")?,
            nid: parse_nid(obj.get("nid").context("nid: required")?, "nid")?,
            patch: parse_patch(obj.get("patch").context("patch: required")?, "patch")?,
        },
        "world_remove" => WorldMessage::WorldRemove {
            rev: parse_rev(obj.get("rev").context("rev: required")?, "rev")?,
            id: parse_id(obj.get("id").context("id: required")?, "id")?,
        },
        "world_physics" => WorldMessage::WorldPhysics {
            rev: parse_rev(obj.get("rev").context("rev: required")?, "rev")?,
            physics: parse_physics(obj.get("physics").context("physics: required")?, "physics")?,
        },
        "world_own" => WorldMessage::WorldOwn {
            id: parse_id(obj.get("id").context("id: required")?, "id")?,
            nid: parse_nid(obj.get("nid").context("nid: required")?, "nid")?,
            peer_id: parse_peer_id(obj.get("peer_id").context("peer_id: required")?, "peer_id")?,
            seq: parse_rev(obj.get("seq").context("seq: required")?, "seq")?,
        },
        "world_event" => WorldMessage::WorldEvent {
            event: parse_event(obj.get("event").context("event: required")?, "event")?,
        },
        "world_engines" => WorldMessage::WorldEngines {
            engines: parse_engines(obj.get("engines").context("engines: required")?, "engines")?,
        },
        "world_asset_need" => WorldMessage::WorldAssetNeed {
            hash: parse_asset(obj.get("hash").context("hash: required")?, "hash")?,
        },
        "world_asset_meta" => WorldMessage::WorldAssetMeta {
            hash: parse_asset(obj.get("hash").context("hash: required")?, "hash")?,
            size: parse_integer(
                obj.get("size").context("size: required")?,
                "size",
                1,
                WORLD_ASSET_MAX_BYTES as u64,
            )? as u32,
            mime: parse_mime(obj.get("mime").context("mime: required")?, "mime")?,
        },
        "world_asset_none" => WorldMessage::WorldAssetNone {
            hash: parse_asset(obj.get("hash").context("hash: required")?, "hash")?,
        },
        "world_script" => {
            let parts = parse_integer(
                obj.get("parts").context("parts: required")?,
                "parts",
                1,
                WORLD_SCRIPT_MAX_PARTS as u64,
            )? as u8;
            let part = parse_integer(
                obj.get("part").context("part: required")?,
                "part",
                0,
                (parts - 1) as u64,
            )? as u8;
            let raw_text = obj
                .get("text")
                .and_then(|x| x.as_str())
                .context("text: must be a string")?;
            let text = if used_surrogate_escape {
                raw_text.to_string()
            } else {
                raw_text.replace('\u{E000}', "\u{E000}E")
            };
            WorldMessage::WorldScript {
                name: parse_id(obj.get("name").context("name: required")?, "name")?,
                load: parse_rev(obj.get("load").context("load: required")?, "load")?,
                part,
                parts,
                text,
            }
        }
        "world_script_end" => WorldMessage::WorldScriptEnd {
            name: parse_id(obj.get("name").context("name: required")?, "name")?,
        },
        "world_talk" => WorldMessage::WorldTalk {
            on: parse_bool(obj.get("on").context("on: required")?, "on")?,
        },
        other => {
            return Ok(ParsedWorldMessage::UnknownType {
                msg_type: other.to_string(),
            });
        }
    };

    Ok(ParsedWorldMessage::Message(Box::new(msg)))
}

/// Applies a validated `WorldPatch` to an entity (ignoring transient `linvel`/`angvel`).
pub fn apply_world_patch(entity: &mut WorldEntity, patch: &WorldPatch) {
    if let Some(pos) = patch.pos {
        entity.pos = pos;
    }
    if let Some(rot) = patch.rot {
        entity.rot = rot;
    }
    match &patch.scale {
        PatchField::Absent => {}
        PatchField::Remove => entity.scale = None,
        PatchField::Set(v) => entity.scale = Some(*v),
    }
    match &patch.shape {
        PatchField::Absent => {}
        PatchField::Remove => entity.shape = None,
        PatchField::Set(v) => entity.shape = Some(v.clone()),
    }
    match &patch.material {
        PatchField::Absent => {}
        PatchField::Remove => entity.material = None,
        PatchField::Set(v) => entity.material = Some(v.clone()),
    }
    match &patch.body {
        PatchField::Absent => {}
        PatchField::Remove => entity.body = None,
        PatchField::Set(v) => entity.body = Some(v.clone()),
    }
    match &patch.grabbable {
        PatchField::Absent => {}
        PatchField::Remove => entity.grabbable = None,
        PatchField::Set(v) => entity.grabbable = Some(*v),
    }
    match &patch.label {
        PatchField::Absent => {}
        PatchField::Remove => entity.label = None,
        PatchField::Set(v) => entity.label = Some(v.clone()),
    }
    match &patch.tags {
        PatchField::Absent => {}
        PatchField::Remove => entity.tags = None,
        PatchField::Set(v) => entity.tags = Some(v.clone()),
    }
    match &patch.model {
        PatchField::Absent => {}
        PatchField::Remove => entity.model = None,
        PatchField::Set(v) => entity.model = Some(v.clone()),
    }
    match &patch.sound {
        PatchField::Absent => {}
        PatchField::Remove => entity.sound = None,
        PatchField::Set(v) => entity.sound = Some(v.clone()),
    }
}

// --- Binary `"world-state"` (0xB1) codec ---

#[derive(Clone, Debug, PartialEq)]
pub struct WorldBodyState {
    pub nid: u16,
    pub pos: [f32; 3],
    pub rot: [f32; 4],
    pub linvel: [f32; 3],
    pub sleeping: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct WorldStatePacket {
    pub peer_id: u8,
    pub seq: u16,
    pub bodies: Vec<WorldBodyState>,
}

fn write_i16_vec3(buf: &mut Vec<u8>, v: [f32; 3], units_per_m: f64) {
    for c in v {
        let q = js_round(c as f64 * units_per_m).clamp(-32_767.0, 32_767.0) as i16;
        buf.extend_from_slice(&q.to_le_bytes());
    }
}

fn read_i16_vec3(slice: &[u8], units_per_m: f64) -> [f32; 3] {
    [
        i16::from_le_bytes([slice[0], slice[1]]) as f64 as f32 / units_per_m as f32,
        i16::from_le_bytes([slice[2], slice[3]]) as f64 as f32 / units_per_m as f32,
        i16::from_le_bytes([slice[4], slice[5]]) as f64 as f32 / units_per_m as f32,
    ]
}

pub fn encode_world_state_packet(packet: &WorldStatePacket) -> Result<Vec<u8>> {
    if packet.bodies.len() > 255 {
        bail!("a body-state packet holds at most 255 bodies");
    }
    let mut out =
        Vec::with_capacity(WORLD_STATE_HEADER_BYTES + packet.bodies.len() * WORLD_STATE_BODY_BYTES);
    out.push(WORLD_STATE_MAGIC_VER);
    out.push(packet.peer_id);
    out.extend_from_slice(&packet.seq.to_le_bytes());
    out.push(packet.bodies.len() as u8);
    for body in &packet.bodies {
        if !is_valid_nid(body.nid) {
            bail!("invalid body nid: {}", body.nid);
        }
        out.extend_from_slice(&body.nid.to_le_bytes());
        write_i16_vec3(&mut out, body.pos, MM_PER_M);
        out.extend_from_slice(&encode_smallest_three(body.rot).to_le_bytes());
        write_i16_vec3(&mut out, body.linvel, CM_PER_M);
        out.push(if body.sleeping {
            WORLD_BODY_FLAG_SLEEPING
        } else {
            0
        });
    }
    Ok(out)
}

pub fn decode_world_state_packet(bytes: &[u8]) -> Option<WorldStatePacket> {
    if bytes.len() < WORLD_STATE_HEADER_BYTES || bytes[0] != WORLD_STATE_MAGIC_VER {
        return None;
    }
    let count = bytes[4] as usize;
    if bytes.len() != WORLD_STATE_HEADER_BYTES + count * WORLD_STATE_BODY_BYTES {
        return None;
    }
    let peer_id = bytes[1];
    let seq = u16::from_le_bytes([bytes[2], bytes[3]]);
    let mut bodies = Vec::with_capacity(count);
    let mut off = WORLD_STATE_HEADER_BYTES;
    for _ in 0..count {
        let nid = u16::from_le_bytes([bytes[off], bytes[off + 1]]);
        if !is_valid_nid(nid) {
            return None;
        }
        let pos = read_i16_vec3(&bytes[off + 2..off + 8], MM_PER_M);
        let packed_rot = u32::from_le_bytes([
            bytes[off + 8],
            bytes[off + 9],
            bytes[off + 10],
            bytes[off + 11],
        ]);
        let rot = decode_smallest_three(packed_rot);
        let linvel = read_i16_vec3(&bytes[off + 12..off + 18], CM_PER_M);
        let sleeping = (bytes[off + 18] & WORLD_BODY_FLAG_SLEEPING) != 0;
        bodies.push(WorldBodyState {
            nid,
            pos,
            rot,
            linvel,
            sleeping,
        });
        off += WORLD_STATE_BODY_BYTES;
    }
    Some(WorldStatePacket {
        peer_id,
        seq,
        bodies,
    })
}

pub fn encode_world_state_packets(
    peer_id: u8,
    start_seq: u16,
    bodies: &[WorldBodyState],
) -> Result<Vec<Vec<u8>>> {
    let mut packets = Vec::new();
    for (idx, chunk) in bodies.chunks(WORLD_STATE_MAX_BODIES).enumerate() {
        packets.push(encode_world_state_packet(&WorldStatePacket {
            peer_id,
            seq: start_seq.wrapping_add(idx as u16),
            bodies: chunk.to_vec(),
        })?);
    }
    Ok(packets)
}

// --- Binary `"world-assets"` (0xC1) codec ---

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorldAssetChunk {
    pub hash: [u8; 32],
    pub offset: u32,
    pub size: u32,
    pub payload: Vec<u8>,
}

pub fn encode_world_asset_chunk(
    hash: &[u8; 32],
    asset: &[u8],
    offset: u32,
) -> Result<Vec<u8>> {
    let size = asset.len();
    if size == 0 || size > WORLD_ASSET_MAX_BYTES as usize {
        bail!("asset size out of bounds: {size}");
    }
    let off = offset as usize;
    if off >= size {
        bail!("asset chunk offset {off} out of bounds for size {size}");
    }
    let len = (size - off).min(WORLD_ASSET_CHUNK_PAYLOAD_BYTES);
    let mut out = Vec::with_capacity(WORLD_ASSET_CHUNK_HEADER_BYTES + len);
    out.push(WORLD_ASSET_CHUNK_MAGIC_VER);
    out.extend_from_slice(&[0u8; 3]);
    out.extend_from_slice(hash);
    out.extend_from_slice(&offset.to_le_bytes());
    out.extend_from_slice(&(size as u32).to_le_bytes());
    out.extend_from_slice(&asset[off..off + len]);
    Ok(out)
}

pub fn decode_world_asset_chunk(bytes: &[u8]) -> Option<WorldAssetChunk> {
    if bytes.len() <= WORLD_ASSET_CHUNK_HEADER_BYTES || bytes[0] != WORLD_ASSET_CHUNK_MAGIC_VER {
        return None;
    }
    let payload_len = bytes.len() - WORLD_ASSET_CHUNK_HEADER_BYTES;
    if payload_len == 0 || payload_len > WORLD_ASSET_CHUNK_PAYLOAD_BYTES {
        return None;
    }
    let mut hash = [0u8; 32];
    hash.copy_from_slice(&bytes[4..36]);
    let offset = u32::from_le_bytes([bytes[36], bytes[37], bytes[38], bytes[39]]);
    let size = u32::from_le_bytes([bytes[40], bytes[41], bytes[42], bytes[43]]);
    if size == 0 || size > WORLD_ASSET_MAX_BYTES {
        return None;
    }
    if (offset as u64) + (payload_len as u64) > (size as u64) {
        return None;
    }
    Some(WorldAssetChunk {
        hash,
        offset,
        size,
        payload: bytes[WORLD_ASSET_CHUNK_HEADER_BYTES..].to_vec(),
    })
}
