//! An extension's `tools.toml`: tools that the page carries out.
//!
//! ```toml
//! [[tool]]
//! name = "world_fog"
//! description = "Sets the fog of the room."
//! run = { page = "set_fog" }
//! [tool.schema]
//! type = "object"
//! properties = { density = { type = "number" } }
//! ```

use std::path::Path;

use serde::Deserialize;

use super::Seen;
use crate::mcp::{FileTool, FileToolSpec};

pub const FILE: &str = "tools.toml";
const MAX_TOOLS: usize = 64;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct File {
    tool: Vec<FileToolSpec>,
}

/// The file's tools, all of them or none: one that is wrong leaves the file out.
pub fn read(dir: &Path, seen: &mut Seen) -> Result<Vec<FileTool>, String> {
    let text = seen
        .read(&dir.join(FILE))?
        .ok_or("the extension says it provides tools, and has no such file")?;
    let file: File = toml::from_str(&text).map_err(|e| e.message().to_owned())?;
    if file.tool.len() > MAX_TOOLS {
        return Err(format!("at most {MAX_TOOLS} tools in a file"));
    }
    let mut tools: Vec<FileTool> = Vec::new();
    for spec in file.tool {
        let tool = spec.checked()?;
        if tools.iter().any(|t| t.name() == tool.name()) {
            return Err(format!("tool \"{}\" is there twice", tool.name()));
        }
        tools.push(tool);
    }
    Ok(tools)
}
