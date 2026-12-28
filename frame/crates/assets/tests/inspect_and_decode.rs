use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use image::{ImageBuffer, ImageFormat, Rgba};
use serde_json::{json, Value};
use std::io::Cursor;
use vr_lobby_assets::{
    decode_asset_base64, decode_audio_pcm48k, decode_image_rgba8, has_alpha, hash_asset,
    image_size, inspect_asset, parse_glb, parse_glb_with_options, sniff_mime, AlphaMode,
    AssetErrorCode, ModelParseOptions, MAX_METALNESS, TARGET_SAMPLE_RATE,
};
use vr_lobby_proto::world::{
    WorldAssetMime, WORLD_ASSET_MAX_BYTES, WORLD_ASSET_MAX_MODEL_TRIANGLES,
};

fn build_glb(json_val: &str, bin: &[u8]) -> Vec<u8> {
    let padded_len = json_val.len().div_ceil(4) * 4;
    let mut json_bytes = json_val.as_bytes().to_vec();
    json_bytes.resize(padded_len, b' ');
    let total = 12 + 8 + json_bytes.len() + 8 + bin.len();
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(b"glTF");
    out.extend_from_slice(&2u32.to_le_bytes());
    out.extend_from_slice(&(total as u32).to_le_bytes());
    out.extend_from_slice(&(json_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(&0x4e4f_534au32.to_le_bytes());
    out.extend_from_slice(&json_bytes);
    out.extend_from_slice(&(bin.len() as u32).to_le_bytes());
    out.extend_from_slice(&0x004e_4942u32.to_le_bytes());
    out.extend_from_slice(bin);
    out
}

fn triangle_glb(edit: impl FnOnce(&mut Value), extra_bin: &[u8]) -> Vec<u8> {
    let pts: [f32; 9] = [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0];
    let mut bin = Vec::with_capacity(36 + extra_bin.len());
    for p in pts {
        bin.extend_from_slice(&p.to_le_bytes());
    }
    bin.extend_from_slice(extra_bin);
    let mut doc = json!({
        "asset": { "version": "2.0" },
        "scene": 0,
        "scenes": [{ "nodes": [0] }],
        "nodes": [{ "mesh": 0 }],
        "meshes": [{ "primitives": [{ "attributes": { "POSITION": 0 } }] }],
        "accessors": [{
            "bufferView": 0,
            "componentType": 5126,
            "count": 3,
            "type": "VEC3",
            "min": [0, 0, 0],
            "max": [1, 1, 0]
        }],
        "bufferViews": [{ "buffer": 0, "byteOffset": 0, "byteLength": 36 }],
        "buffers": [{ "byteLength": bin.len() }]
    });
    edit(&mut doc);
    build_glb(&serde_json::to_string(&doc).unwrap(), &bin)
}

fn png_header(width: u32, height: u32, filler: usize) -> Vec<u8> {
    let mut out = vec![0u8; 33 + filler];
    out[0..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
    out[8..12].copy_from_slice(&13u32.to_be_bytes());
    out[12..16].copy_from_slice(b"IHDR");
    out[16..20].copy_from_slice(&width.to_be_bytes());
    out[20..24].copy_from_slice(&height.to_be_bytes());
    for (i, b) in out.iter_mut().enumerate().skip(33) {
        *b = ((i * 31 + filler) & 255) as u8;
    }
    out
}

fn wav_header_only(seconds: f64, rate: u32) -> Vec<u8> {
    let size = (seconds * rate as f64).round() as u32;
    let mut out = vec![0u8; 44 + size as usize];
    out[0..4].copy_from_slice(b"RIFF");
    out[4..8].copy_from_slice(&(36 + size).to_le_bytes());
    out[8..16].copy_from_slice(b"WAVEfmt ");
    out[16..20].copy_from_slice(&16u32.to_le_bytes());
    out[20..22].copy_from_slice(&1u16.to_le_bytes());
    out[22..24].copy_from_slice(&1u16.to_le_bytes());
    out[24..28].copy_from_slice(&rate.to_le_bytes());
    out[28..32].copy_from_slice(&rate.to_le_bytes());
    out[32..34].copy_from_slice(&1u16.to_le_bytes());
    out[34..36].copy_from_slice(&8u16.to_le_bytes());
    out[36..40].copy_from_slice(b"data");
    out[40..44].copy_from_slice(&size.to_le_bytes());
    out
}

fn wav_pcm16_sine(rate: u32, channels: u16, frames: usize, freq_hz: f32) -> Vec<u8> {
    let data_len = frames * channels as usize * 2;
    let mut out = Vec::with_capacity(44 + data_len);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_len as u32).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&rate.to_le_bytes());
    out.extend_from_slice(&(rate * channels as u32 * 2).to_le_bytes());
    out.extend_from_slice(&(channels * 2).to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(data_len as u32).to_le_bytes());
    for i in 0..frames {
        let t = i as f32 / rate as f32;
        let sample = ((t * freq_hz * std::f32::consts::TAU).sin() * 0.5 * 32_767.0).round() as i16;
        for _ in 0..channels {
            out.extend_from_slice(&sample.to_le_bytes());
        }
    }
    out
}

fn mp3_frames(count: usize, with_id3: bool) -> Vec<u8> {
    let mut out = Vec::new();
    if with_id3 {
        let mut id3 = vec![0u8; 30];
        id3[0..3].copy_from_slice(b"ID3");
        id3[3] = 4;
        id3[9] = 20;
        out.extend_from_slice(&id3);
    }
    for _ in 0..count {
        let mut frame = vec![0u8; 417];
        frame[0..4].copy_from_slice(&[0xff, 0xfb, 0x90, 0x00]);
        out.extend_from_slice(&frame);
    }
    out
}

fn ogg_opus(seconds: u32) -> Vec<u8> {
    let page = |granule: u64, body: &[u8]| {
        let mut out = vec![0u8; 28 + body.len()];
        out[0..4].copy_from_slice(b"OggS");
        out[6..14].copy_from_slice(&granule.to_le_bytes());
        out[26] = 1;
        out[27] = body.len() as u8;
        out[28..].copy_from_slice(body);
        out
    };
    let mut head_body = b"OpusHead".to_vec();
    head_body.resize(19, 0);
    let mut out = page(0, &head_body);
    out.extend_from_slice(&page(seconds as u64 * 48_000, &[0u8; 40]));
    out
}

fn refusal(bytes: &[u8]) -> String {
    let err = inspect_asset(bytes).expect_err("expected refusal");
    err.message
}

fn refused_glb(edit: impl FnOnce(&mut Value), extra_bin: &[u8]) -> String {
    refusal(&triangle_glb(edit, extra_bin))
}

fn encode_real_png(width: u32, height: u32, alpha: u8) -> Vec<u8> {
    let img = ImageBuffer::from_fn(width, height, |x, y| {
        Rgba([(x % 256) as u8, (y % 256) as u8, 128, alpha])
    });
    let mut cursor = Cursor::new(Vec::new());
    img.write_to(&mut cursor, ImageFormat::Png).unwrap();
    cursor.into_inner()
}

fn encode_real_jpeg(width: u32, height: u32) -> Vec<u8> {
    let img = ImageBuffer::from_fn(width, height, |x, y| {
        image::Rgb([(x % 256) as u8, (y % 256) as u8, 64])
    });
    let mut cursor = Cursor::new(Vec::new());
    img.write_to(&mut cursor, ImageFormat::Jpeg).unwrap();
    cursor.into_inner()
}

#[test]
fn inspect_goes_by_contents() {
    let p = inspect_asset(&png_header(64, 32, 0)).unwrap();
    assert_eq!(p.mime, WorldAssetMime::ImagePng);
    assert_eq!(p.details.image.unwrap().width, 64);
    assert_eq!(p.details.image.unwrap().height, 32);

    let w = inspect_asset(&wav_header_only(1.5, 8000)).unwrap();
    assert_eq!(w.mime, WorldAssetMime::AudioWav);
    assert!((w.details.sound.unwrap().seconds - 1.5).abs() < 1e-6);

    let m1 = inspect_asset(&mp3_frames(100, false)).unwrap();
    assert!((m1.details.sound.unwrap().seconds - 2.61).abs() < 0.02);
    let m2 = inspect_asset(&mp3_frames(100, true)).unwrap();
    assert!((m2.details.sound.unwrap().seconds - 2.61).abs() < 0.02);

    let o = inspect_asset(&ogg_opus(12)).unwrap();
    assert_eq!(o.mime, WorldAssetMime::AudioOgg);
    assert!((o.details.sound.unwrap().seconds - 12.0).abs() < 1e-6);

    let g = inspect_asset(&triangle_glb(|_| {}, &[])).unwrap();
    assert_eq!(g.mime, WorldAssetMime::GltfBinary);
    let model = g.details.model.unwrap();
    assert_eq!(model.triangles, 1);
    assert_eq!(model.textures, 0);
    let bounds = model.bounds.unwrap();
    assert_eq!(bounds.min, [0.0, 0.0, 0.0]);
    assert_eq!(bounds.max, [1.0, 1.0, 0.0]);
}

#[test]
fn inspect_describes_unknown_and_enforces_size() {
    assert!(refusal(&[]).contains("empty"));
    assert!(refusal(br#"{"asset":{"version":"2.0"}}"#).contains(".gltf"));
    assert!(refusal(br#"<svg xmlns="http://www.w3.org/2000/svg"/>"#).contains("SVG"));
    assert!(refusal(b"GIF89a..........").contains("GIF"));
    assert!(refusal(&[0u8; 100]).contains(".glb"));
    assert!(refusal(&vec![0u8; WORLD_ASSET_MAX_BYTES as usize + 1]).contains("4 MiB"));
}

#[test]
fn inspect_refuses_small_file_huge_decoded() {
    assert!(refusal(&png_header(60_000, 60_000, 0)).contains("60000 x 60000"));
    assert!(refusal(&ogg_opus(3600)).contains("3600 s"));
    assert!(refusal(&wav_header_only(400.0, 8000)).contains("400 s"));
    assert!(refusal(&png_header(0, 10, 0)).contains("broken"));
}

#[test]
fn inspect_survives_truncated_inputs() {
    let samples = [
        png_header(8, 8, 0),
        wav_header_only(0.01, 8000),
        mp3_frames(2, true),
        ogg_opus(1),
        triangle_glb(|_| {}, &[]),
    ];
    for whole in samples {
        let cap = whole.len().min(700);
        for n in 0..cap {
            let _ = inspect_asset(&whole[..n]);
        }
    }
}

#[test]
fn pictures_jpeg_and_webp_headers() {
    let jpeg = [
        0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2, 0xff, 0xc4, 0, 3, 9, 0xff, 0xc2, 0, 17, 8, 1, 2, 3, 4,
        3,
    ];
    assert_eq!(sniff_mime(&jpeg), Some(WorldAssetMime::ImageJpeg));
    let sz = image_size(&jpeg, WorldAssetMime::ImageJpeg).unwrap();
    assert_eq!((sz.width, sz.height), (0x0304, 0x0102));

    let mut webp = vec![0u8; 30];
    webp[0..16].copy_from_slice(b"RIFF....WEBPVP8X");
    webp[20..30].copy_from_slice(&[0x10, 0, 0, 0, 0xff, 0x01, 0, 0x7f, 0, 0]);
    let wsz = image_size(&webp, WorldAssetMime::ImageWebp).unwrap();
    assert_eq!((wsz.width, wsz.height), (512, 128));
    assert!(has_alpha(&webp, WorldAssetMime::ImageWebp));
}

#[test]
fn glb_must_be_whole() {
    let whole = triangle_glb(|_| {}, &[]);
    assert!(refusal(&whole[..whole.len() - 4]).contains("cut short"));
    let mut old = whole.clone();
    old[4] = 1;
    assert!(refusal(&old).contains("version 1"));
    assert!(refusal(&build_glb("{nope", &[])).contains("JSON"));
    assert!(refusal(&build_glb("[]", &[])).contains("not an object"));
}

#[test]
fn glb_must_be_self_contained() {
    assert!(refused_glb(|j| j["buffers"][0]["uri"] = json!("data.bin"), &[]).contains("embedded"));
    assert!(
        refused_glb(|j| j["images"] = json!([{ "uri": "https://example.com/a.png" }]), &[])
            .contains("embedded")
    );
    assert!(
        refused_glb(|j| j["images"] = json!([{ "uri": "blob:https://example.com/1" }]), &[])
            .contains("embedded")
    );
    assert!(refused_glb(
        |j| j["nodes"][0]["extensions"] = json!({ "SOME_thing": { "deep": [{ "uri": "//x" }] } }),
        &[]
    )
    .contains("embedded"));
    let ok = triangle_glb(
        |j| j["extras"] = json!({ "uri": "where it came from" }),
        &[],
    );
    assert!(inspect_asset(&ok).is_ok());
}

#[test]
fn glb_refuses_disallowed_extensions_everywhere() {
    for (name, word) in [
        ("KHR_draco_mesh_compression", "Draco"),
        ("EXT_meshopt_compression", "meshopt"),
        ("KHR_meshopt_compression", "meshopt"),
        ("KHR_texture_basisu", "KTX2"),
        ("EXT_texture_avif", "AVIF"),
        ("EXT_mesh_gpu_instancing", "instancing"),
    ] {
        assert!(refused_glb(
            |j| {
                j["extensionsRequired"] = json!([name]);
                j["extensionsUsed"] = json!([name]);
            },
            &[]
        )
        .contains(word));
        assert!(refused_glb(|j| j["extensionsUsed"] = json!([name]), &[]).contains(word));
        assert!(
            refused_glb(|j| j["nodes"][0]["extensions"] = json!({ name: {} }), &[]).contains(word)
        );
    }
}

#[test]
fn glb_allows_supported_required_and_unknown_used() {
    let ok = triangle_glb(
        |j| {
            j["extensionsRequired"] = json!(["KHR_materials_unlit"]);
            j["extensionsUsed"] = json!(["KHR_materials_unlit", "VENDOR_nicety"]);
        },
        &[],
    );
    assert!(inspect_asset(&ok).is_ok());
    assert!(refused_glb(
        |j| j["extensionsRequired"] = json!(["VENDOR_must_have"]),
        &[]
    )
    .contains("VENDOR_must_have"));
}

#[test]
fn glb_rejects_broken_references_and_bounds() {
    assert!(refused_glb(|j| j["nodes"][0]["mesh"] = json!(5), &[]).contains("mesh 5"));
    assert!(refused_glb(|j| j["scenes"][0]["nodes"] = json!([9]), &[]).contains("node 9"));
    assert!(
        refused_glb(|j| j["accessors"][0]["bufferView"] = json!(3), &[]).contains("buffer view 3")
    );
    assert!(
        refused_glb(|j| j["meshes"][0]["primitives"][0]["indices"] = json!(-1), &[])
            .contains("accessor")
    );
    assert!(
        refused_glb(|j| j["bufferViews"][0]["byteLength"] = json!(1000), &[])
            .contains("outside the data")
    );
    assert!(
        refused_glb(|j| j["bufferViews"][0]["byteOffset"] = json!(-4), &[])
            .contains("outside the data")
    );
    assert!(
        refused_glb(|j| j["buffers"][0]["byteLength"] = json!(1_000_000_000u64), &[])
            .contains("longer than the data")
    );
    assert!(refused_glb(|j| j["accessors"][0]["count"] = json!(4), &[]).contains("runs past"));
    assert!(refused_glb(
        |j| j["accessors"][0]["byteOffset"] = json!(1_000_000_000_000u64),
        &[]
    )
    .contains("runs past"));
}

#[test]
fn glb_anti_expansion_limits() {
    assert!(refused_glb(
        |j| {
            j["accessors"]
                .as_array_mut()
                .unwrap()
                .push(json!({ "componentType": 5126, "type": "MAT4", "count": 4_000_000_000u64 }));
        },
        &[]
    )
    .contains("at most"));
    assert!(refused_glb(
        |j| {
            let accs = j["accessors"].as_array_mut().unwrap();
            for _ in 0..10 {
                accs.push(json!({ "componentType": 5126, "type": "MAT4", "count": 500_000 }));
            }
        },
        &[]
    )
    .contains("more geometry"));
    assert!(refused_glb(
        |j| {
            let views = j["bufferViews"].as_array_mut().unwrap();
            for _ in 0..100 {
                views.push(json!({ "buffer": 0, "byteLength": 36 }));
            }
        },
        &[]
    )
    .contains("overlap"));
}

#[test]
fn glb_loops_and_duplicate_parents_and_counts() {
    assert!(refused_glb(|j| j["nodes"][0]["children"] = json!([0]), &[]).contains("inside itself"));
    assert!(refused_glb(|j| j["scenes"][0]["nodes"] = json!([0, 0]), &[]).contains("two parents"));

    let n = 600usize;
    let make_many = |vertices: u64| {
        refused_glb(
            |j| {
                j["nodes"] = Value::Array((0..n).map(|_| json!({ "mesh": 0 })).collect());
                j["scenes"][0]["nodes"] = Value::Array((0..n).map(|i| json!(i)).collect());
                j["accessors"][0] =
                    json!({ "componentType": 5126, "type": "VEC3", "count": vertices });
            },
            &[],
        )
    };
    assert!(make_many(3 * 400)
        .contains(&format!("{} triangles; at most {WORLD_ASSET_MAX_MODEL_TRIANGLES}", n * 400)));
    assert!(make_many(3).contains("600 separate meshes"));
}

#[test]
fn glb_texture_limits_and_formats() {
    let pic = png_header(4, 4, 3);
    let with_images = |count: usize, bytes: &[u8]| {
        triangle_glb(
            |j| {
                j["bufferViews"].as_array_mut().unwrap().push(json!({
                    "buffer": 0,
                    "byteOffset": 36,
                    "byteLength": bytes.len()
                }));
                j["images"] = Value::Array(
                    (0..count)
                        .map(|_| json!({ "bufferView": 1, "mimeType": "image/png" }))
                        .collect(),
                );
                j["textures"] = Value::Array((0..count).map(|s| json!({ "source": s })).collect());
            },
            bytes,
        )
    };
    let ok = inspect_asset(&with_images(16, &pic)).unwrap();
    assert_eq!(ok.details.model.unwrap().textures, 16);
    assert!(refusal(&with_images(17, &pic)).contains("17 textures"));
    assert!(refusal(&with_images(1, br#"<svg onload="alert(1)"/>"#)).contains("not a PNG"));
    assert!(refusal(&with_images(16, &png_header(4096, 4096, 3))).contains("megapixels"));
}

#[test]
fn glb_scene_bounds_and_scene_rules() {
    let q = std::f64::consts::FRAC_1_SQRT_2;
    let info = inspect_asset(&triangle_glb(
        |j| {
            j["nodes"] = json!([
                { "translation": [0, 5, 0], "children": [1] },
                { "mesh": 0, "scale": [2, 2, 2], "rotation": [0, q, 0, q] }
            ]);
        },
        &[],
    ))
    .unwrap()
    .details
    .model
    .unwrap();
    let b = info.bounds.unwrap();
    for (got, exp) in b.min.iter().zip([0.0, 5.0, -2.0]) {
        assert!((got - exp).abs() < 1e-3, "min got {got} exp {exp}");
    }
    for (got, exp) in b.max.iter().zip([0.0, 7.0, 0.0]) {
        assert!((got - exp).abs() < 1e-3, "max got {got} exp {exp}");
    }

    assert!(refused_glb(|j| j["scenes"][0]["nodes"] = json!([]), &[]).contains("nothing to show"));
    assert!(
        refused_glb(|j| { j.as_object_mut().unwrap().remove("scenes"); }, &[])
            .contains("nothing to show")
    );
    assert!(
        refused_glb(|j| j["scenes"].as_array_mut().unwrap().push(json!({ "nodes": [0] })), &[])
            .contains("2 scenes")
    );
}

#[test]
fn parse_glb_extracts_texture_caps_metalness_and_transforms() {
    let tex_png = encode_real_png(8, 8, 100);
    let q = std::f32::consts::FRAC_1_SQRT_2;
    let glb = triangle_glb(
        |j| {
            j["extensionsUsed"] = json!(["KHR_materials_unlit", "KHR_materials_transmission"]);
            j["bufferViews"].as_array_mut().unwrap().push(json!({
                "buffer": 0,
                "byteOffset": 36,
                "byteLength": tex_png.len()
            }));
            j["images"] = json!([{ "bufferView": 1, "mimeType": "image/png" }]);
            j["textures"] = json!([{ "source": 0 }]);
            j["materials"] = json!([{
                "pbrMetallicRoughness": {
                    "baseColorTexture": { "index": 0 },
                    "metallicFactor": 1.0,
                    "roughnessFactor": 0.25
                },
                "alphaMode": "MASK",
                "alphaCutoff": 0.6,
                "extensions": {
                    "KHR_materials_unlit": {}
                }
            }, {
                "pbrMetallicRoughness": {
                    "baseColorFactor": [1.0, 0.0, 0.0, 0.9],
                    "metallicFactor": 0.8
                },
                "extensions": {
                    "KHR_materials_transmission": { "transmissionFactor": 1.0 }
                }
            }]);
            j["meshes"][0]["primitives"][0]["material"] = json!(0);
            j["nodes"] = json!([
                { "translation": [0, 2, 0], "children": [1] },
                { "name": "tri", "mesh": 0, "scale": [2, 2, 2], "rotation": [0, q, 0, q] }
            ]);
        },
        &tex_png,
    );

    let parsed = parse_glb(&glb, 4).unwrap();
    assert_eq!(parsed.primitives.len(), 1);
    assert_eq!(parsed.primitives[0].indices, vec![0, 1, 2]);
    assert_eq!(parsed.primitives[0].normals.len(), 3);
    assert_eq!(parsed.primitives[0].uvs.len(), 3);
    assert_eq!(parsed.textures.len(), 1);
    assert_eq!(parsed.textures[0].width, 4);
    assert_eq!(parsed.textures[0].height, 4);
    assert!(parsed.textures[0].has_cutout_alpha);

    assert_eq!(parsed.materials.len(), 2);
    assert!((parsed.materials[0].metallic_factor - MAX_METALNESS).abs() < 1e-6);
    assert_eq!(parsed.materials[0].alpha_mode, AlphaMode::Mask { cutoff: 0.6 });
    assert!(parsed.materials[0].unlit);
    assert_eq!(parsed.materials[0].base_color_texture, Some(0));

    // Simple mode turns transmission into Blend with alpha <= 0.4.
    assert_eq!(parsed.materials[1].alpha_mode, AlphaMode::Blend);
    assert!((parsed.materials[1].base_color_factor[3] - 0.4).abs() < 1e-6);

    assert_eq!(parsed.nodes.len(), 1);
    assert_eq!(parsed.nodes[0].name.as_deref(), Some("tri"));
    assert!((parsed.bounds_min[1] - 2.0).abs() < 1e-3);
    assert!((parsed.bounds_max[1] - 4.0).abs() < 1e-3);

    // Non-simple keeps transmission material opaque when glTF alphaMode is default.
    let fancy = parse_glb_with_options(
        &glb,
        ModelParseOptions {
            max_texture_px: 1024,
            simple: false,
        },
    )
    .unwrap();
    assert_eq!(fancy.materials[1].alpha_mode, AlphaMode::Opaque);
}

#[test]
fn decode_png_jpeg_and_base64_and_hash() {
    let png_bytes = encode_real_png(16, 8, 255);
    let img = decode_image_rgba8(&png_bytes, 8).unwrap();
    assert_eq!((img.width, img.height), (8, 4));
    assert!(!img.has_cutout_alpha);
    assert_eq!(img.rgba.len(), 8 * 4 * 4);

    let png_cutout = encode_real_png(4, 4, 50);
    let cutout = decode_image_rgba8(&png_cutout, 1024).unwrap();
    assert!(cutout.has_cutout_alpha);

    let jpg_bytes = encode_real_jpeg(10, 6);
    let jpg = decode_image_rgba8(&jpg_bytes, 1024).unwrap();
    assert_eq!((jpg.width, jpg.height), (10, 6));
    assert!(!jpg.has_cutout_alpha);

    let b64 = BASE64_STANDARD.encode(&png_bytes);
    let decoded = decode_asset_base64(&b64).unwrap();
    assert_eq!(decoded, png_bytes);
    assert_eq!(hash_asset(&decoded).len(), 64);
    assert_eq!(decode_asset_base64("").unwrap_err().code, AssetErrorCode::Invalid);
}

#[test]
fn decode_wav_resamples_to_48k_pcm() {
    // 0.25 s at 22 050 Hz mono sine wave.
    let wav = wav_pcm16_sine(22_050, 1, 5_512, 440.0);
    let audio = decode_audio_pcm48k(&wav).unwrap();
    assert_eq!(audio.sample_rate, TARGET_SAMPLE_RATE);
    assert_eq!(audio.channels, 1);
    let expected_frames = (5_512f64 * 48_000.0 / 22_050.0).round() as usize;
    assert_eq!(audio.samples.len(), expected_frames);
    assert!((audio.duration_s - 0.25).abs() < 0.01);
    let peak = audio.samples.iter().map(|s| s.unsigned_abs()).max().unwrap();
    assert!(peak > 12_000 && peak < 18_000, "unexpected peak {peak}");

    // Stereo 48 kHz passes through without resampling.
    let wav_stereo = wav_pcm16_sine(48_000, 2, 480, 1000.0);
    let audio_s = decode_audio_pcm48k(&wav_stereo).unwrap();
    assert_eq!(audio_s.channels, 2);
    assert_eq!(audio_s.samples.len(), 960);
}
