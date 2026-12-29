//! The generated files in the repository are the ones these types give.

use vr_lobby_minimal_bridge_proto::export::{
    SCHEMA_PATH, TYPESCRIPT_PATH, json_schema, typescript,
};

#[test]
fn the_generated_files_are_current() {
    for (path, text) in [
        (SCHEMA_PATH, json_schema().unwrap()),
        (TYPESCRIPT_PATH, typescript()),
    ] {
        let file = format!("{}/../../../{path}", env!("CARGO_MANIFEST_DIR"));
        let now = std::fs::read_to_string(&file).unwrap_or_default();
        assert_eq!(
            now.replace("\r\n", "\n"),
            text,
            "{path} is stale: run `cargo run -p vr-lobby-minimal-bridge-proto --bin export_schema`"
        );
    }
}
