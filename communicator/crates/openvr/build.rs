//! Generates the types and function tables from Valve's C header (BSD-3, `licenses/openvr-LICENSE.txt`). The library
//! itself is loaded at run time, so nothing links to it.

fn main() {
    println!("cargo:rerun-if-changed=vendor/openvr_capi.h");
    let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").expect("cargo sets OUT_DIR"));
    bindgen::Builder::default()
        .header("vendor/openvr_capi.h")
        .allowlist_type("VR_IVR(System|Compositor|Overlay|Applications|Settings)_FnTable")
        .allowlist_type("VREvent_t|Compositor_FrameTiming|Compositor_CumulativeStats|VRVulkanTextureData_t|Texture_t")
        .allowlist_type("E.*|VROverlayFlags")
        .allowlist_var("k_.*|IVR.*_Version")
        .prepend_enum_name(false)
        .derive_default(true)
        .layout_tests(false)
        .generate_comments(false)
        .generate()
        .expect("bindgen reads the OpenVR header")
        .write_to_file(out.join("openvr.rs"))
        .expect("OUT_DIR is writable");
}
