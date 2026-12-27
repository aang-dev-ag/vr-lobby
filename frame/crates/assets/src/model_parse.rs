//! CPU-side glTF 2.0 `.glb` extractor producing render-ready geometry, PBR materials, decoded
//! RGBA8 textures, and resolved node transforms. Matches `web/src/world/assets/modelLoader.ts`.
//!
//! Always runs [`inspect_glb`] before invoking the `gltf` crate. Animations, lights, and cameras
//! are ignored (preserving node hierarchy transforms).

use std::collections::HashMap;

use glam::{Mat4, Vec3};
use gltf::mesh::Mode;
use serde_json::Value;

use crate::audio_decode::{decode_image_rgba8, DecodedImage};
use crate::glb::inspect_glb;
use crate::inspect::AssetError;

/// Default texture cap when a Steam Frame draws the room itself (`protocol/world.md` §7).
pub const DEFAULT_MAX_TEXTURE_PX: u32 = 1024;
/// Web client texture cap (`WORLD_MAX_TEXTURE_PX`).
pub const WEB_MAX_TEXTURE_PX: u32 = 2048;
/// The room has no environment reflections, and fully metallic surfaces without any render black.
pub const MAX_METALNESS: f32 = 0.5;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ModelParseOptions {
    pub max_texture_px: u32,
    /// When true, replaces refractive transmission with simple alpha blending (mobile GPU parity).
    pub simple: bool,
}

impl Default for ModelParseOptions {
    fn default() -> Self {
        Self {
            max_texture_px: DEFAULT_MAX_TEXTURE_PX,
            simple: true,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum AlphaMode {
    Opaque,
    Mask { cutoff: f32 },
    Blend,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ParsedMaterial {
    pub base_color_factor: [f32; 4],
    pub base_color_texture: Option<usize>,
    pub metallic_factor: f32,
    pub roughness_factor: f32,
    pub metallic_roughness_texture: Option<usize>,
    pub normal_texture: Option<usize>,
    pub normal_scale: f32,
    pub emissive_factor: [f32; 3],
    pub emissive_texture: Option<usize>,
    pub alpha_mode: AlphaMode,
    pub double_sided: bool,
    pub unlit: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ParsedPrimitive {
    pub positions: Vec<[f32; 3]>,
    pub normals: Vec<[f32; 3]>,
    pub uvs: Vec<[f32; 2]>,
    pub indices: Vec<u32>,
    pub material: Option<usize>,
    pub mesh_index: usize,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ParsedNode {
    pub name: Option<String>,
    pub transform: Mat4,
    /// Indices into `ParsedModel::primitives`.
    pub primitives: Vec<usize>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ParsedModel {
    pub primitives: Vec<ParsedPrimitive>,
    pub materials: Vec<ParsedMaterial>,
    pub textures: Vec<DecodedImage>,
    pub nodes: Vec<ParsedNode>,
    pub bounds_min: [f32; 3],
    pub bounds_max: [f32; 3],
}

#[derive(Default)]
struct MaterialExtFlags {
    unlit: bool,
    transmission: bool,
}

fn read_material_ext_flags(bytes: &[u8]) -> Vec<MaterialExtFlags> {
    // Bytes are already validated by `inspect_glb`.
    if bytes.len() < 20 {
        return Vec::new();
    }
    let json_len = u32::from_le_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]) as usize;
    let Some(json_slice) = bytes.get(20..20 + json_len) else {
        return Vec::new();
    };
    let Ok(Value::Object(root)) = serde_json::from_slice::<Value>(json_slice) else {
        return Vec::new();
    };
    let Some(materials) = root.get("materials").and_then(Value::as_array) else {
        return Vec::new();
    };
    materials
        .iter()
        .map(|m| {
            let ext = m.get("extensions").and_then(Value::as_object);
            let unlit = ext.is_some_and(|e| e.contains_key("KHR_materials_unlit"));
            let transmission = ext
                .and_then(|e| e.get("KHR_materials_transmission"))
                .and_then(Value::as_object)
                .and_then(|t| t.get("transmissionFactor"))
                .and_then(Value::as_f64)
                .is_some_and(|f| f > 0.0);
            MaterialExtFlags {
                unlit,
                transmission,
            }
        })
        .collect()
}

fn to_triangle_list(mode: Mode, raw_indices: Vec<u32>) -> Option<Vec<u32>> {
    match mode {
        Mode::Triangles => {
            let tri_len = (raw_indices.len() / 3) * 3;
            Some(raw_indices[..tri_len].to_vec())
        }
        Mode::TriangleStrip => {
            if raw_indices.len() < 3 {
                return Some(Vec::new());
            }
            let mut out = Vec::with_capacity((raw_indices.len() - 2) * 3);
            for i in 0..(raw_indices.len() - 2) {
                let (a, b, c) = if i % 2 == 0 {
                    (raw_indices[i], raw_indices[i + 1], raw_indices[i + 2])
                } else {
                    (raw_indices[i + 1], raw_indices[i], raw_indices[i + 2])
                };
                if a != b && b != c && a != c {
                    out.extend_from_slice(&[a, b, c]);
                }
            }
            Some(out)
        }
        Mode::TriangleFan => {
            if raw_indices.len() < 3 {
                return Some(Vec::new());
            }
            let mut out = Vec::with_capacity((raw_indices.len() - 2) * 3);
            let center = raw_indices[0];
            for i in 1..(raw_indices.len() - 1) {
                out.extend_from_slice(&[center, raw_indices[i], raw_indices[i + 1]]);
            }
            Some(out)
        }
        _ => None,
    }
}

fn compute_normals(positions: &[[f32; 3]], indices: &[u32]) -> Vec<[f32; 3]> {
    let mut accum = vec![Vec3::ZERO; positions.len()];
    for tri in indices.as_chunks::<3>().0 {
        let (i0, i1, i2) = (tri[0] as usize, tri[1] as usize, tri[2] as usize);
        let (Some(&p0), Some(&p1), Some(&p2)) = (
            positions.get(i0),
            positions.get(i1),
            positions.get(i2),
        ) else {
            continue;
        };
        let v0 = Vec3::from_array(p0);
        let v1 = Vec3::from_array(p1);
        let v2 = Vec3::from_array(p2);
        let face = (v1 - v0).cross(v2 - v0);
        accum[i0] += face;
        accum[i1] += face;
        accum[i2] += face;
    }
    accum
        .into_iter()
        .map(|n| {
            let len = n.length();
            if len > 1e-8 {
                (n / len).to_array()
            } else {
                [0.0, 1.0, 0.0]
            }
        })
        .collect()
}

/// Validates and extracts a `.glb` into CPU-side render-ready buffers and decoded RGBA8 textures.
pub fn parse_glb(bytes: &[u8], max_texture_px: u32) -> Result<ParsedModel, AssetError> {
    parse_glb_with_options(
        bytes,
        ModelParseOptions {
            max_texture_px,
            simple: true,
        },
    )
}

pub fn parse_glb_with_options(
    bytes: &[u8],
    options: ModelParseOptions,
) -> Result<ParsedModel, AssetError> {
    inspect_glb(bytes)?;

    let gltf = gltf::Gltf::from_slice(bytes)
        .map_err(|err| AssetError::invalid(format!("the GLB could not be parsed: {err}")))?;
    let blob = gltf.blob.as_deref().unwrap_or(&[]);
    let ext_flags = read_material_ext_flags(bytes);

    let mut image_to_tex = HashMap::<usize, usize>::new();
    let mut textures = Vec::<DecodedImage>::new();
    let mut decode_tex = |tex: gltf::Texture<'_>| -> Result<usize, AssetError> {
        let img = tex.source();
        let img_idx = img.index();
        if let Some(&existing) = image_to_tex.get(&img_idx) {
            return Ok(existing);
        }
        let img_bytes = match img.source() {
            gltf::image::Source::View { view, .. } => {
                let start = view.offset();
                let end = start.checked_add(view.length()).ok_or_else(|| {
                    AssetError::invalid("the GLB is broken: image buffer view overflows")
                })?;
                blob.get(start..end).ok_or_else(|| {
                    AssetError::invalid("the GLB is broken: image buffer view lies outside data")
                })?
            }
            gltf::image::Source::Uri { .. } => {
                return Err(AssetError::invalid(
                    "the GLB refers to an external image URI",
                ));
            }
        };
        let decoded = decode_image_rgba8(img_bytes, options.max_texture_px)?;
        let tex_idx = textures.len();
        textures.push(decoded);
        image_to_tex.insert(img_idx, tex_idx);
        Ok(tex_idx)
    };

    let mut materials = Vec::new();
    for mat in gltf.materials() {
        let pbr = mat.pbr_metallic_roughness();
        let mut base_color_factor = pbr.base_color_factor();
        let base_color_texture = pbr
            .base_color_texture()
            .map(|info| decode_tex(info.texture()))
            .transpose()?;
        let metallic_roughness_texture = pbr
            .metallic_roughness_texture()
            .map(|info| decode_tex(info.texture()))
            .transpose()?;
        let normal_info = mat.normal_texture();
        let normal_scale = normal_info.as_ref().map_or(1.0, |info| info.scale());
        let normal_texture = normal_info
            .map(|info| decode_tex(info.texture()))
            .transpose()?;
        let emissive_texture = mat
            .emissive_texture()
            .map(|info| decode_tex(info.texture()))
            .transpose()?;

        let mut alpha_mode = match mat.alpha_mode() {
            gltf::material::AlphaMode::Opaque => AlphaMode::Opaque,
            gltf::material::AlphaMode::Mask => AlphaMode::Mask {
                cutoff: mat.alpha_cutoff().unwrap_or(0.5),
            },
            gltf::material::AlphaMode::Blend => AlphaMode::Blend,
        };
        let flags = mat.index().and_then(|i| ext_flags.get(i));
        let unlit = flags.is_some_and(|f| f.unlit);
        if options.simple && flags.is_some_and(|f| f.transmission) {
            alpha_mode = AlphaMode::Blend;
            base_color_factor[3] = base_color_factor[3].min(0.4);
        }

        materials.push(ParsedMaterial {
            base_color_factor,
            base_color_texture,
            metallic_factor: pbr.metallic_factor().min(MAX_METALNESS),
            roughness_factor: pbr.roughness_factor(),
            metallic_roughness_texture,
            normal_texture,
            normal_scale,
            emissive_factor: mat.emissive_factor(),
            emissive_texture,
            alpha_mode,
            double_sided: mat.double_sided(),
            unlit,
        });
    }

    let mut primitives = Vec::new();
    let mut mesh_to_prims = HashMap::<usize, Vec<usize>>::new();
    for mesh in gltf.meshes() {
        let mesh_index = mesh.index();
        let mut prim_indices = Vec::new();
        for prim in mesh.primitives() {
            let reader = prim.reader(|buffer| (buffer.index() == 0).then_some(blob));
            let Some(pos_iter) = reader.read_positions() else {
                continue;
            };
            let positions: Vec<[f32; 3]> = pos_iter.collect();
            let raw_indices: Vec<u32> = match reader.read_indices() {
                Some(iter) => iter.into_u32().collect(),
                None => (0..positions.len() as u32).collect(),
            };
            let Some(indices) = to_triangle_list(prim.mode(), raw_indices) else {
                log::debug!(
                    "[world] Skipping non-triangle glTF primitive mode {:?} in mesh {}",
                    prim.mode(),
                    mesh_index
                );
                continue;
            };
            if indices.is_empty() {
                continue;
            }
            let normals: Vec<[f32; 3]> = match reader.read_normals() {
                Some(iter) => iter.collect(),
                None => compute_normals(&positions, &indices),
            };
            let uvs: Vec<[f32; 2]> = match reader.read_tex_coords(0) {
                Some(iter) => iter.into_f32().collect(),
                None => vec![[0.0, 0.0]; positions.len()],
            };
            let prim_idx = primitives.len();
            primitives.push(ParsedPrimitive {
                positions,
                normals,
                uvs,
                indices,
                material: prim.material().index(),
                mesh_index,
            });
            prim_indices.push(prim_idx);
        }
        mesh_to_prims.insert(mesh_index, prim_indices);
    }

    let mut nodes = Vec::new();
    let scene = gltf
        .default_scene()
        .or_else(|| gltf.scenes().next())
        .ok_or_else(|| AssetError::invalid("the GLB has no scene, so there is nothing to show"))?;

    let mut stack: Vec<(gltf::Node<'_>, Mat4)> =
        scene.nodes().map(|n| (n, Mat4::IDENTITY)).collect();
    // Preserve declaration order while avoiding recursion.
    stack.reverse();

    let mut bmin = Vec3::splat(f32::INFINITY);
    let mut bmax = Vec3::splat(f32::NEG_INFINITY);

    while let Some((node, parent_xform)) = stack.pop() {
        let local = Mat4::from_cols_array_2d(&node.transform().matrix());
        let world = parent_xform * local;
        let prim_list = node
            .mesh()
            .and_then(|m| mesh_to_prims.get(&m.index()).cloned())
            .unwrap_or_default();
        if !prim_list.is_empty() {
            for &pi in &prim_list {
                for &p in &primitives[pi].positions {
                    let wp = world.transform_point3(Vec3::from_array(p));
                    bmin = bmin.min(wp);
                    bmax = bmax.max(wp);
                }
            }
            nodes.push(ParsedNode {
                name: node.name().map(str::to_string),
                transform: world,
                primitives: prim_list,
            });
        }
        let children: Vec<gltf::Node<'_>> = node.children().collect();
        for child in children.into_iter().rev() {
            stack.push((child, world));
        }
    }

    let (bounds_min, bounds_max) = if bmin.is_finite() && bmax.is_finite() {
        (bmin.to_array(), bmax.to_array())
    } else {
        ([0.0; 3], [0.0; 3])
    };

    Ok(ParsedModel {
        primitives,
        materials,
        textures,
        nodes,
        bounds_min,
        bounds_max,
    })
}
