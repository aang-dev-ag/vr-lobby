//! `cargo bundle`: what a computer needs to run the Minimal Bridge, in `target/bundle`: the bridge
//! and `vr-lobby-moonlight`, which it runs for video. The sidecar is GPL-3.0, so it is a workspace
//! and a program of its own, built here and never linked.

use std::env::consts::EXE_SUFFIX;
use std::error::Error;
use std::fs;
use std::path::Path;
use std::process::Command;

/// Each program and the folder of its workspace, seen from `minimal-bridge/`.
const PROGRAMS: [(&str, &str); 2] = [
    ("vr-lobby-minimal-bridge", "."),
    ("vr-lobby-moonlight", "../sidecars/moonlight"),
];

fn main() -> Result<(), Box<dyn Error>> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let bundle = root.join("target/bundle");
    fs::create_dir_all(&bundle)?;
    for (program, folder) in PROGRAMS {
        let workspace = root.join(folder);
        // A target folder that is named here, whatever CARGO_TARGET_DIR says.
        let target = workspace.join("target");
        let status = Command::new(env!("CARGO"))
            .args(["build", "--release", "--locked", "--bin", program])
            .arg("--target-dir")
            .arg(&target)
            .current_dir(&workspace)
            .status()?;
        if !status.success() {
            return Err(format!("building {program} failed").into());
        }
        let file = format!("{program}{EXE_SUFFIX}");
        fs::copy(target.join("release").join(&file), bundle.join(&file))?;
    }
    let sidecar = root.join("../sidecars/moonlight");
    let mut license = fs::read(sidecar.join("LICENSE"))?;
    license.extend(fs::read(sidecar.join("COPYING"))?);
    fs::write(bundle.join("LICENSE.moonlight"), license)?;
    println!("{}", bundle.canonicalize()?.display());
    Ok(())
}
