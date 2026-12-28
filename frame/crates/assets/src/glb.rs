//! Strict pre-decode glTF 2.0 GLB validator matching `web/src/world/assets/glb.ts`.
//!
//! Enforces `vr_lobby_proto::world` caps plus anti-expansion limits (max list length, accessor
//! vertex cap, bufferView overlap cap, unbacked/sparse accessor cap, morph target cap, animation
//! key cap, cycle/DAG detection, zero `uri`s outside `extras`, refused extensions).

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use vr_lobby_proto::world::{
    WorldAssetMime, WORLD_ASSET_MAX_IMAGE_PIXELS, WORLD_ASSET_MAX_MODEL_PARTS,
    WORLD_ASSET_MAX_MODEL_TEXTURES, WORLD_ASSET_MAX_MODEL_TRIANGLES,
};

use crate::inspect::AssetError;
use crate::sniff::{image_size, sniff_mime};

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct GlbBounds {
    pub min: [f64; 3],
    pub max: [f64; 3],
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct GlbInfo {
    pub triangles: usize,
    pub textures: usize,
    /// The corners of its box, in the file's own metres. `None` when the file does not say.
    pub bounds: Option<GlbBounds>,
}

const REFUSED: &[(&str, &str)] = &[
    ("KHR_draco_mesh_compression", "Draco compression"),
    ("EXT_meshopt_compression", "meshopt compression"),
    ("KHR_meshopt_compression", "meshopt compression"),
    ("KHR_texture_basisu", "KTX2 textures"),
    ("EXT_texture_avif", "AVIF textures"),
    ("EXT_mesh_gpu_instancing", "GPU instancing"),
];

const SUPPORTED: &[&str] = &[
    "KHR_lights_punctual",
    "KHR_materials_anisotropy",
    "KHR_materials_clearcoat",
    "KHR_materials_diffuse_roughness",
    "KHR_materials_dispersion",
    "KHR_materials_emissive_strength",
    "KHR_materials_ior",
    "KHR_materials_iridescence",
    "KHR_materials_sheen",
    "KHR_materials_specular",
    "KHR_materials_transmission",
    "KHR_materials_unlit",
    "KHR_materials_volume",
    "KHR_mesh_quantization",
    "KHR_texture_transform",
    "EXT_texture_webp",
];

const JSON_CHUNK: u32 = 0x4e4f_534a;
const BIN_CHUNK: u32 = 0x004e_4942;
const MAX_VERTICES: usize = 3 * WORLD_ASSET_MAX_MODEL_TRIANGLES;
const MAX_LIST: usize = 4096;
const MAX_UNBACKED: u128 = 2 * MAX_VERTICES as u128;
const MAX_MORPHED_VERTICES: u128 = 1_000_000;
const MAX_ANIMATION_KEYS: u128 = 1_000_000;
const MAX_SAFE_INT: f64 = 9_007_199_254_740_991.0;

type Obj = Map<String, Value>;

fn bad(problem: impl Into<String>) -> AssetError {
    AssetError::invalid(format!("the GLB {}", problem.into()))
}

fn too_much(problem: impl Into<String>) -> AssetError {
    AssetError::limit(format!("the GLB {}", problem.into()))
}

fn as_count(v: &Value) -> Option<u64> {
    if let Some(u) = v.as_u64() {
        return Some(u);
    }
    let f = v.as_f64()?;
    if f.is_finite() && f >= 0.0 && f.fract() == 0.0 && f <= MAX_SAFE_INT {
        Some(f as u64)
    } else {
        None
    }
}

fn as_usize_index(v: &Value) -> Option<usize> {
    usize::try_from(as_count(v)?).ok()
}

fn component_bytes(component_type: Option<u64>) -> u64 {
    match component_type {
        Some(5120 | 5121) => 1,
        Some(5122 | 5123) => 2,
        Some(5125 | 5126) => 4,
        _ => 0,
    }
}

fn type_components(ty: Option<&str>) -> u64 {
    match ty {
        Some("SCALAR") => 1,
        Some("VEC2") => 2,
        Some("VEC3") => 3,
        Some("VEC4") | Some("MAT2") => 4,
        Some("MAT3") => 9,
        Some("MAT4") => 16,
        _ => 0,
    }
}

fn value_desc(v: Option<&Value>) -> String {
    match v {
        None => "undefined".to_string(),
        Some(Value::Null) => "null".to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    }
}

fn list<'a>(json: &'a Obj, key: &str) -> Result<Vec<&'a Obj>, AssetError> {
    let Some(val) = json.get(key) else {
        return Ok(Vec::new());
    };
    let Some(arr) = val.as_array() else {
        return Err(bad(format!("is broken: \"{key}\" is not a list of objects")));
    };
    let mut out = Vec::with_capacity(arr.len().min(MAX_LIST + 1));
    for item in arr {
        let Some(obj) = item.as_object() else {
            return Err(bad(format!("is broken: \"{key}\" is not a list of objects")));
        };
        out.push(obj);
    }
    if out.len() > MAX_LIST {
        return Err(too_much(format!(
            "has {} {key}; at most {MAX_LIST} are allowed",
            out.len()
        )));
    }
    Ok(out)
}

fn at<'a>(items: &[&'a Obj], index: Option<&Value>, what: &str) -> Result<&'a Obj, AssetError> {
    let idx = index.and_then(as_usize_index);
    match idx.and_then(|i| items.get(i).copied()) {
        Some(item) => Ok(item),
        None => Err(bad(format!(
            "is broken: it refers to {what} {}, which does not exist",
            value_desc(index)
        ))),
    }
}

fn unpack(bytes: &[u8]) -> Result<(Obj, &[u8]), AssetError> {
    if bytes.len() < 20 || sniff_mime(bytes) != Some(WorldAssetMime::GltfBinary) {
        return Err(bad("is not a GLB file (it does not begin with \"glTF\")"));
    }
    let version = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
    if version != 2 {
        return Err(bad(format!(
            "is version {version}; only glTF 2.0 is supported"
        )));
    }
    let declared_len = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]) as usize;
    if declared_len != bytes.len() {
        return Err(bad(format!(
            "is cut short or has extra bytes: its header says {declared_len} bytes, it has {}",
            bytes.len()
        )));
    }

    let mut json_obj: Option<Obj> = None;
    let mut bin: &[u8] = &[];
    let mut offset = 12usize;
    let mut n = 0usize;
    while offset < bytes.len() {
        if offset.checked_add(8).is_none_or(|end| end > bytes.len()) {
            return Err(bad("is broken: a chunk header is cut off"));
        }
        let length = u32::from_le_bytes([
            bytes[offset],
            bytes[offset + 1],
            bytes[offset + 2],
            bytes[offset + 3],
        ]) as usize;
        let chunk_type = u32::from_le_bytes([
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7],
        ]);
        let start = offset + 8;
        let Some(end) = start.checked_add(length) else {
            return Err(bad("is broken: a chunk runs past the end of the file"));
        };
        if end > bytes.len() {
            return Err(bad("is broken: a chunk runs past the end of the file"));
        }
        let chunk = &bytes[start..end];
        if n == 0 {
            if chunk_type != JSON_CHUNK {
                return Err(bad("is broken: its first chunk is not JSON"));
            }
            let text = std::str::from_utf8(chunk)
                .map_err(|_| bad("is broken: its JSON cannot be read"))?;
            let parsed: Value = serde_json::from_str(text)
                .map_err(|_| bad("is broken: its JSON cannot be read"))?;
            let Value::Object(obj) = parsed else {
                return Err(bad("is broken: its JSON is not an object"));
            };
            json_obj = Some(obj);
        } else if n == 1 && chunk_type == BIN_CHUNK {
            bin = chunk;
        }
        offset = end;
        n += 1;
    }

    match json_obj {
        Some(obj) => Ok((obj, bin)),
        None => Err(bad("is broken: its JSON is not an object")),
    }
}

fn scan(json: &Obj) -> Result<HashSet<String>, AssetError> {
    let mut names = HashSet::new();
    for key in ["extensionsUsed", "extensionsRequired"] {
        if let Some(arr) = json.get(key).and_then(Value::as_array) {
            for name in arr {
                names.insert(value_desc(Some(name)));
            }
        }
    }
    enum Item<'a> {
        Obj(&'a Obj),
        Arr(&'a [Value]),
    }
    let mut stack = vec![Item::Obj(json)];
    while let Some(item) = stack.pop() {
        match item {
            Item::Obj(map) => {
                for (key, child) in map {
                    if key == "extras" {
                        continue; // free-form, and nothing reads it
                    }
                    if key == "uri" {
                        return Err(bad(
                            "refers to another file or address (\"uri\"); export it as one self-contained .glb with everything embedded",
                        ));
                    }
                    if key == "extensions" {
                        if let Some(ext_map) = child.as_object() {
                            for name in ext_map.keys() {
                                names.insert(name.clone());
                            }
                        }
                    }
                    match child {
                        Value::Object(m) => stack.push(Item::Obj(m)),
                        Value::Array(a) => stack.push(Item::Arr(a)),
                        _ => {}
                    }
                }
            }
            Item::Arr(arr) => {
                for child in arr {
                    match child {
                        Value::Object(m) => stack.push(Item::Obj(m)),
                        Value::Array(a) => stack.push(Item::Arr(a)),
                        _ => {}
                    }
                }
            }
        }
    }
    Ok(names)
}

fn check_extensions(json: &Obj) -> Result<(), AssetError> {
    let names = scan(json)?;
    for &(name, what) in REFUSED {
        if names.contains(name) {
            return Err(bad(format!(
                "uses {what} ({name}), which is not supported here; export it without"
            )));
        }
    }
    if let Some(required) = json.get("extensionsRequired").and_then(Value::as_array) {
        let missing: Vec<String> = required
            .iter()
            .map(|v| value_desc(Some(v)))
            .filter(|name| !SUPPORTED.contains(&name.as_str()))
            .collect();
        if !missing.is_empty() {
            return Err(bad(format!(
                "requires {}, which is not supported here; export it without",
                missing.join(", ")
            )));
        }
    }
    Ok(())
}

fn check_buffers<'a>(json: &'a Obj, bin: &[u8]) -> Result<Vec<&'a Obj>, AssetError> {
    let buffers = list(json, "buffers")?;
    if buffers.len() > 1 {
        return Err(bad(
            "has more than one buffer; a GLB holds its data in one",
        ));
    }
    let size = if let Some(first) = buffers.first() {
        let Some(s) = first.get("byteLength").and_then(as_count) else {
            return Err(bad("is broken: its buffer is longer than the data in the file"));
        };
        s
    } else {
        0
    };
    if size > bin.len() as u64 {
        return Err(bad(
            "is broken: its buffer is longer than the data in the file",
        ));
    }
    let views = list(json, "bufferViews")?;
    let mut total = 0u128;
    for view in &views {
        let buf_idx = view.get("buffer").and_then(as_count);
        let offset = match view.get("byteOffset") {
            None => Some(0u64),
            Some(v) => as_count(v),
        };
        let byte_length = view.get("byteLength").and_then(as_count);
        let (Some(0), Some(offset), Some(byte_length)) = (buf_idx, offset, byte_length) else {
            return Err(bad("is broken: a buffer view lies outside the data"));
        };
        if (offset as u128) + (byte_length as u128) > size as u128 {
            return Err(bad("is broken: a buffer view lies outside the data"));
        }
        if let Some(stride_val) = view.get("byteStride") {
            match as_count(stride_val) {
                Some(4..=252) => {}
                _ => return Err(bad("is broken: a buffer view has an impossible stride")),
            }
        }
        total += byte_length as u128;
    }
    if total > 2 * bin.len() as u128 {
        return Err(bad("is broken: its buffer views overlap"));
    }
    Ok(views)
}

fn check_fits(
    views: &[&Obj],
    view_index: Option<&Value>,
    byte_offset: Option<&Value>,
    count: u64,
    item_bytes: u64,
    strided: bool,
) -> Result<(), AssetError> {
    let view = at(views, view_index, "buffer view")?;
    let offset = match byte_offset {
        None => Some(0u64),
        Some(v) => as_count(v),
    };
    let Some(offset) = offset else {
        return Err(bad("is broken: an accessor runs past its buffer view"));
    };
    let view_len = view
        .get("byteLength")
        .and_then(as_count)
        .unwrap_or(0) as u128;
    let stride = if strided {
        view.get("byteStride")
            .and_then(as_count)
            .unwrap_or(item_bytes)
    } else {
        item_bytes
    };
    let end = (offset as u128) + ((count.saturating_sub(1)) as u128) * (stride as u128) + (item_bytes as u128);
    if end > view_len {
        return Err(bad("is broken: an accessor runs past its buffer view"));
    }
    Ok(())
}

fn check_accessors<'a>(json: &'a Obj, views: &[&Obj]) -> Result<Vec<&'a Obj>, AssetError> {
    let accessors = list(json, "accessors")?;
    let mut unbacked = 0u128;
    for accessor in &accessors {
        let comp_bytes = component_bytes(accessor.get("componentType").and_then(as_count));
        let comps = type_components(accessor.get("type").and_then(Value::as_str));
        let item_bytes = comp_bytes * comps;
        let count = accessor.get("count").and_then(as_count);
        let (Some(count), true) = (count, item_bytes > 0 && count.is_some_and(|c| c >= 1)) else {
            return Err(bad("is broken: an accessor has no valid type or count"));
        };
        if count > MAX_VERTICES as u64 {
            return Err(too_much(format!(
                "has {count} vertices in one mesh; at most {MAX_VERTICES} are allowed"
            )));
        }
        if let Some(bv) = accessor.get("bufferView") {
            check_fits(views, Some(bv), accessor.get("byteOffset"), count, item_bytes, true)?;
        } else {
            unbacked += count as u128;
        }
        if let Some(sparse_val) = accessor.get("sparse") {
            let Some(sparse) = sparse_val.as_object() else {
                return Err(bad("is broken: a sparse accessor is malformed"));
            };
            let sparse_count = sparse.get("count").and_then(as_count);
            let indices = sparse.get("indices").and_then(Value::as_object);
            let values = sparse.get("values").and_then(Value::as_object);
            let (Some(sc), Some(indices), Some(values)) = (sparse_count, indices, values) else {
                return Err(bad("is broken: a sparse accessor is malformed"));
            };
            if sc < 1 || sc > count {
                return Err(bad("is broken: a sparse accessor is malformed"));
            }
            let index_bytes = component_bytes(indices.get("componentType").and_then(as_count));
            if index_bytes == 0 {
                return Err(bad("is broken: a sparse accessor is malformed"));
            }
            check_fits(
                views,
                indices.get("bufferView"),
                indices.get("byteOffset"),
                sc,
                index_bytes,
                false,
            )?;
            check_fits(
                views,
                values.get("bufferView"),
                values.get("byteOffset"),
                sc,
                item_bytes,
                false,
            )?;
            unbacked += count as u128;
        }
    }
    if unbacked > MAX_UNBACKED {
        return Err(too_much("describes far more geometry than it contains"));
    }
    Ok(accessors)
}

fn check_images(json: &Obj, bin: &[u8], views: &[&Obj]) -> Result<usize, AssetError> {
    let images = list(json, "images")?;
    let textures = list(json, "textures")?;
    let count = images.len().max(textures.len());
    if count > WORLD_ASSET_MAX_MODEL_TEXTURES {
        return Err(too_much(format!(
            "has {count} textures; at most {WORLD_ASSET_MAX_MODEL_TEXTURES} are allowed (combine them into an atlas)"
        )));
    }
    let mut pixels = 0u128;
    for image in images {
        let view = at(views, image.get("bufferView"), "buffer view")?;
        let start = view
            .get("byteOffset")
            .and_then(as_count)
            .unwrap_or(0) as usize;
        let len = view
            .get("byteLength")
            .and_then(as_count)
            .unwrap_or(0) as usize;
        let end = start
            .checked_add(len)
            .filter(|&e| e <= bin.len())
            .ok_or_else(|| bad("is broken: a buffer view lies outside the data"))?;
        let bytes = &bin[start..end];
        let size = sniff_mime(bytes).and_then(|mime| image_size(bytes, mime));
        let Some(size) = size else {
            return Err(bad(
                "holds a texture that is not a PNG, JPEG or WebP picture",
            ));
        };
        pixels += (size.width as u128) * (size.height as u128);
    }
    if pixels > WORLD_ASSET_MAX_IMAGE_PIXELS as u128 {
        let million = |n: u128| (n as f64 / 1e6).round() as u64;
        return Err(too_much(format!(
            "has {} megapixels of textures; at most {} are allowed",
            million(pixels),
            million(WORLD_ASSET_MAX_IMAGE_PIXELS as u128)
        )));
    }
    Ok(textures.len())
}

struct MeshStats {
    triangles: u128,
    parts: usize,
    box_bounds: Option<([f64; 3], [f64; 3])>,
}

fn vec_f64<const N: usize>(v: Option<&Value>) -> Option<[f64; N]> {
    let arr = v?.as_array()?;
    if arr.len() != N {
        return None;
    }
    let mut out = [0.0f64; N];
    for (i, item) in arr.iter().enumerate() {
        let n = item.as_f64()?;
        if !n.is_finite() {
            return None;
        }
        out[i] = n;
    }
    Some(out)
}

fn measure_mesh(mesh: &Obj, accessors: &[&Obj]) -> Result<MeshStats, AssetError> {
    let mut stats = MeshStats {
        triangles: 0,
        parts: 0,
        box_bounds: None,
    };
    for primitive in list(mesh, "primitives")? {
        let Some(attrs) = primitive.get("attributes").and_then(Value::as_object) else {
            return Err(bad("has a mesh without vertex positions"));
        };
        let Some(pos_idx) = attrs.get("POSITION") else {
            return Err(bad("has a mesh without vertex positions"));
        };
        let position = at(accessors, Some(pos_idx), "accessor")?;
        if position.get("type").and_then(Value::as_str) != Some("VEC3") {
            return Err(bad("is broken: vertex positions are not three numbers each"));
        }
        let vertices = position.get("count").and_then(as_count).unwrap_or(0);
        for index in attrs.values() {
            let acc = at(accessors, Some(index), "accessor")?;
            if acc.get("count").and_then(as_count) != Some(vertices) {
                return Err(bad("is broken: a mesh's attributes differ in length"));
            }
        }
        let targets = list(primitive, "targets")?;
        for target in &targets {
            for index in target.values() {
                at(accessors, Some(index), "accessor")?;
            }
        }
        if (targets.len() as u128) * (vertices as u128) > MAX_MORPHED_VERTICES {
            return Err(too_much(
                "has too many morph targets; export it without shape keys",
            ));
        }
        let drawn = match primitive.get("indices") {
            None => vertices,
            Some(idx) => at(accessors, Some(idx), "accessor")?
                .get("count")
                .and_then(as_count)
                .unwrap_or(0),
        };
        let mode = match primitive.get("mode") {
            None => Some(4u64),
            Some(v) => as_count(v),
        };
        let Some(mode @ 0..=6) = mode else {
            return Err(bad("is broken: a mesh has an unknown drawing mode"));
        };
        stats.parts += 1;
        // Points and lines cost about as much as a triangle each.
        let prim_tris = match mode {
            4 => drawn / 3,
            5 | 6 => drawn.saturating_sub(2),
            _ => drawn,
        };
        stats.triangles += prim_tris as u128;

        let (Some(min), Some(max)) = (
            vec_f64::<3>(position.get("min")),
            vec_f64::<3>(position.get("max")),
        ) else {
            continue;
        };
        let (bmin, bmax) = stats
            .box_bounds
            .get_or_insert(([f64::INFINITY; 3], [f64::NEG_INFINITY; 3]));
        for i in 0..3 {
            bmin[i] = bmin[i].min(min[i]);
            bmax[i] = bmax[i].max(max[i]);
        }
    }
    Ok(stats)
}

/// Column-major 4x4 matrix, matching glTF.
type Mat4 = [f64; 16];

const IDENTITY: Mat4 = [
    1.0, 0.0, 0.0, 0.0, //
    0.0, 1.0, 0.0, 0.0, //
    0.0, 0.0, 1.0, 0.0, //
    0.0, 0.0, 0.0, 1.0,
];

fn multiply(a: &Mat4, b: &Mat4) -> Mat4 {
    let mut out = [0.0f64; 16];
    for c in 0..4 {
        for r in 0..4 {
            for k in 0..4 {
                out[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
            }
        }
    }
    out
}

fn local_matrix(node: &Obj) -> Mat4 {
    if let Some(matrix) = vec_f64::<16>(node.get("matrix")) {
        return matrix;
    }
    let [x, y, z, w] = vec_f64::<4>(node.get("rotation")).unwrap_or([0.0, 0.0, 0.0, 1.0]);
    let [sx, sy, sz] = vec_f64::<3>(node.get("scale")).unwrap_or([1.0, 1.0, 1.0]);
    let [tx, ty, tz] = vec_f64::<3>(node.get("translation")).unwrap_or([0.0, 0.0, 0.0]);
    [
        (1.0 - 2.0 * (y * y + z * z)) * sx,
        2.0 * (x * y + z * w) * sx,
        2.0 * (x * z - y * w) * sx,
        0.0,
        2.0 * (x * y - z * w) * sy,
        (1.0 - 2.0 * (x * x + z * z)) * sy,
        2.0 * (y * z + x * w) * sy,
        0.0,
        2.0 * (x * z + y * w) * sz,
        2.0 * (y * z - x * w) * sz,
        (1.0 - 2.0 * (x * x + y * y)) * sz,
        0.0,
        tx,
        ty,
        tz,
        1.0,
    ]
}

fn tidy(v: f64) -> f64 {
    if v == 0.0 || !v.is_finite() {
        return 0.0;
    }
    let exp = v.abs().log10().floor() as i32;
    let scale = 10f64.powi(4 - exp);
    let rounded = (v * scale).round() / scale;
    if rounded == 0.0 {
        0.0
    } else {
        rounded
    }
}

fn measure_scene(json: &Obj, accessors: &[&Obj]) -> Result<(usize, Option<GlbBounds>), AssetError> {
    let nodes = list(json, "nodes")?;
    let scenes = list(json, "scenes")?;
    let meshes: Vec<MeshStats> = list(json, "meshes")?
        .into_iter()
        .map(|mesh| measure_mesh(mesh, accessors))
        .collect::<Result<_, _>>()?;
    if scenes.is_empty() {
        return Err(bad("has no scene, so there is nothing to show"));
    }
    let default_scene = Value::from(0u64);
    let shown = at(&scenes, Some(json.get("scene").unwrap_or(&default_scene)), "scene")?;

    let mut min = [f64::INFINITY; 3];
    let mut max = [f64::NEG_INFINITY; 3];
    let mut triangles = 0u128;
    let mut parts = 0usize;
    let mut seen = HashSet::<usize>::new();
    let mut stack = Vec::<(Option<&Value>, Mat4)>::new();

    fn push_children<'a>(
        children: Option<&'a Value>,
        parent: Mat4,
        stack: &mut Vec<(Option<&'a Value>, Mat4)>,
    ) -> Result<(), AssetError> {
        let Some(children) = children else {
            return Ok(());
        };
        let Some(arr) = children.as_array() else {
            return Err(bad("is broken: a list of nodes is not a list"));
        };
        for idx in arr {
            stack.push((Some(idx), parent));
        }
        Ok(())
    }

    push_children(shown.get("nodes"), IDENTITY, &mut stack)?;

    while let Some((index_val, parent)) = stack.pop() {
        let node = at(&nodes, index_val, "node")?;
        let index = index_val
            .and_then(as_usize_index)
            .ok_or_else(|| bad("is broken: it refers to a node that does not exist"))?;
        if !seen.insert(index) {
            return Err(bad(
                "is broken: a node has two parents, or is inside itself",
            ));
        }
        let matrix = multiply(&parent, &local_matrix(node));
        push_children(node.get("children"), matrix, &mut stack)?;
        let Some(mesh_val) = node.get("mesh") else {
            continue;
        };
        let Some(mesh_idx) = as_usize_index(mesh_val).filter(|&i| i < meshes.len()) else {
            return Err(bad(format!(
                "is broken: it refers to mesh {}, which does not exist",
                value_desc(Some(mesh_val))
            )));
        };
        let mesh = &meshes[mesh_idx];
        triangles += mesh.triangles;
        parts += mesh.parts;
        if let Some((bmin, bmax)) = mesh.box_bounds {
            for corner in 0..8usize {
                let p = [
                    if (corner & 1) != 0 { bmax[0] } else { bmin[0] },
                    if (corner & 2) != 0 { bmax[1] } else { bmin[1] },
                    if (corner & 4) != 0 { bmax[2] } else { bmin[2] },
                ];
                for i in 0..3 {
                    let v =
                        matrix[i] * p[0] + matrix[4 + i] * p[1] + matrix[8 + i] * p[2] + matrix[12 + i];
                    min[i] = min[i].min(v);
                    max[i] = max[i].max(v);
                }
            }
        }
    }

    if scenes.len() > 1
        && scenes.iter().any(|scene| {
            !std::ptr::eq(*scene, shown)
                && scene
                    .get("nodes")
                    .and_then(Value::as_array)
                    .is_some_and(|n| !n.is_empty())
        })
    {
        return Err(bad(format!(
            "has {} scenes; export the one to show",
            scenes.len()
        )));
    }
    if parts == 0 {
        return Err(bad("has no mesh in its scene, so there is nothing to show"));
    }
    if triangles > WORLD_ASSET_MAX_MODEL_TRIANGLES as u128 {
        return Err(too_much(format!(
            "has {triangles} triangles; at most {WORLD_ASSET_MAX_MODEL_TRIANGLES} are allowed (simplify or decimate it)"
        )));
    }
    if parts > WORLD_ASSET_MAX_MODEL_PARTS {
        return Err(too_much(format!(
            "is made of {parts} separate meshes; at most {WORLD_ASSET_MAX_MODEL_PARTS} are allowed (join them)"
        )));
    }
    let bounds = if min.iter().chain(max.iter()).all(|v| v.is_finite()) {
        Some(GlbBounds {
            min: [tidy(min[0]), tidy(min[1]), tidy(min[2])],
            max: [tidy(max[0]), tidy(max[1]), tidy(max[2])],
        })
    } else {
        None
    };
    Ok((triangles as usize, bounds))
}

fn check_animations(json: &Obj, accessors: &[&Obj]) -> Result<(), AssetError> {
    let mut keys = 0u128;
    for animation in list(json, "animations")? {
        let samplers = list(animation, "samplers")?;
        for channel in list(animation, "channels")? {
            let sampler = at(&samplers, channel.get("sampler"), "animation sampler")?;
            let output = at(accessors, sampler.get("output"), "accessor")?;
            keys += output.get("count").and_then(as_count).unwrap_or(0) as u128;
        }
    }
    if keys > MAX_ANIMATION_KEYS {
        return Err(too_much(
            "has too much animation, which is not played here anyway; export it without",
        ));
    }
    Ok(())
}

/// Validates a GLB before decoding, returning `AssetError` telling an agent what to change.
pub fn inspect_glb(bytes: &[u8]) -> Result<GlbInfo, AssetError> {
    let (json, bin) = unpack(bytes)?;
    let version_ok = json
        .get("asset")
        .and_then(Value::as_object)
        .and_then(|a| a.get("version"))
        .and_then(Value::as_str)
        .is_some_and(|v| v.starts_with("2."));
    if !version_ok {
        return Err(bad("is not glTF 2.0"));
    }
    check_extensions(&json)?;
    let views = check_buffers(&json, bin)?;
    let accessors = check_accessors(&json, &views)?;
    let textures = check_images(&json, bin, &views)?;
    check_animations(&json, &accessors)?;
    let (triangles, bounds) = measure_scene(&json, &accessors)?;
    Ok(GlbInfo {
        triangles,
        textures,
        bounds,
    })
}
