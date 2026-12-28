use std::path::PathBuf;
use std::process::Command;

fn compile(src: &str, stage: &str, out_name: &str) {
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap()).join(out_name);
    println!("cargo::rerun-if-changed={src}");
    let status = Command::new("glslangValidator")
        .args(["-V", "--target-env", "vulkan1.2", "-S", stage, "-o"])
        .arg(&out)
        .arg(src)
        .status()
        .expect("glslangValidator must be installed");
    assert!(status.success(), "glslangValidator failed for {src}");
}

fn main() {
    compile("shaders/sky.vert", "vert", "sky.vert.spv");
    compile("shaders/sky_void.frag", "frag", "sky_void.frag.spv");
    compile("shaders/sky_cube.frag", "frag", "sky_cube.frag.spv");
    compile("shaders/sky_bake.vert", "vert", "sky_bake.vert.spv");
    compile("shaders/sky_bake.frag", "frag", "sky_bake.frag.spv");
    compile("shaders/floor.vert", "vert", "floor.vert.spv");
    compile("shaders/floor.frag", "frag", "floor.frag.spv");
    compile("shaders/mesh.vert", "vert", "mesh.vert.spv");
    compile("shaders/mesh.frag", "frag", "mesh.frag.spv");
    compile("shaders/mesh_pbr.vert", "vert", "mesh_pbr.vert.spv");
    compile("shaders/mesh_pbr.frag", "frag", "mesh_pbr.frag.spv");
    compile("shaders/punch.frag", "frag", "punch.frag.spv");
    compile("shaders/sign.vert", "vert", "sign.vert.spv");
    compile("shaders/sign.frag", "frag", "sign.frag.spv");
    compile("shaders/video.frag", "frag", "video.frag.spv");
    compile("shaders/nv12_to_rgba.comp", "comp", "nv12_to_rgba.comp.spv");
}
