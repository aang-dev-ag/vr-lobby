//! Writes the generated protocol files into the repository, or with `--check` says whether they
//! are current.

use std::path::PathBuf;
use std::process::ExitCode;

use vr_lobby_minimal_bridge_proto::export::{
    SCHEMA_PATH, TYPESCRIPT_PATH, json_schema, typescript,
};

fn main() -> ExitCode {
    let check = std::env::args().any(|a| a == "--check");
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let schema = match json_schema() {
        Ok(schema) => schema,
        Err(error) => {
            eprintln!("cannot write the schema: {error}");
            return ExitCode::FAILURE;
        }
    };
    let mut stale = false;
    for (path, text) in [(SCHEMA_PATH, schema), (TYPESCRIPT_PATH, typescript())] {
        let file = root.join(path);
        if std::fs::read_to_string(&file).is_ok_and(|now| now.replace("\r\n", "\n") == text) {
            continue;
        }
        if check {
            eprintln!(
                "{path} is stale: run `cargo run -p vr-lobby-minimal-bridge-proto --bin export_schema`"
            );
            stale = true;
        } else if let Err(error) = std::fs::write(&file, text) {
            eprintln!("cannot write {path}: {error}");
            return ExitCode::FAILURE;
        } else {
            println!("wrote {path}");
        }
    }
    if stale {
        ExitCode::FAILURE
    } else {
        ExitCode::SUCCESS
    }
}
