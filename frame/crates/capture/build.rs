use std::path::PathBuf;
use std::process::Command;

fn main() {
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    let src = "shaders/rgba_to_nv12.comp";
    let dst = out.join("rgba_to_nv12.spv");
    println!("cargo::rerun-if-changed={src}");

    if let Ok(status) = Command::new("glslangValidator")
        .args(["-V", "--target-env", "vulkan1.1", "-o"])
        .arg(&dst)
        .arg(src)
        .status()
    {
        assert!(status.success(), "glslangValidator failed to compile {src}");
        return;
    }

    let status = Command::new("glslc")
        .args(["-O", "--target-env=vulkan1.1", "-o"])
        .arg(&dst)
        .arg(src)
        .status()
        .expect("neither glslangValidator nor glslc found");
    assert!(status.success(), "glslc failed to compile {src}");
}
