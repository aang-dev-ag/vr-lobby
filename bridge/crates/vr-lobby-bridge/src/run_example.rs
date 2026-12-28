//! `run-example <file.json>`: carries out the steps of an Agent World example against a running
//! bridge's `/mcp`, as an agent would.

use std::path::Path;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use rmcp::model::{
    CallToolRequestParams, ClientCapabilities, Implementation, InitializeRequestParams,
};
use rmcp::transport::StreamableHttpClientTransport;
use rmcp::transport::streamable_http_client::StreamableHttpClientTransportConfig;
use rmcp::{RoleClient, ServiceExt, service::RunningService};
use serde::Deserialize;
use serde_json::{Map, Value, json};

#[derive(Debug, Deserialize)]
pub struct Example {
    pub title: String,
    pub steps: Vec<Step>,
}

#[derive(Debug, Deserialize)]
pub struct Step {
    pub op: String,
    #[serde(default)]
    pub args: Map<String, Value>,
    #[serde(default)]
    pub wait_s: f64,
}

/// The tool and arguments that carry out one step. `dir` is where the example is: the `file` of an
/// asset is relative to it.
pub fn tool_call(step: &Step, dir: &Path) -> Result<(&'static str, Map<String, Value>)> {
    let part = |name: &str| -> Result<Map<String, Value>> {
        step.args
            .get(name)
            .and_then(Value::as_object)
            .cloned()
            .ok_or_else(|| anyhow!("{} needs an object \"{name}\"", step.op))
    };
    let whole = || step.args.clone();
    Ok(match step.op.as_str() {
        "spawn" => ("world_spawn", part("spec")?),
        "update" => ("world_update", whole()),
        "remove" => ("world_remove", whole()),
        "clear" => ("world_clear", Map::new()),
        "get" => ("world_get", Map::new()),
        "set_physics" => ("world_set_physics", part("physics")?),
        "say" => ("lobby_say", whole()),
        "asset_put" => {
            let file = step
                .args
                .get("file")
                .and_then(Value::as_str)
                .context("asset_put needs \"file\"")?;
            let path = std::path::absolute(dir.join(file))?;
            let args = json!({ "path": path });
            (
                "world_upload_asset",
                args.as_object().cloned().unwrap_or_default(),
            )
        }
        "asset_list" => ("world_assets", Map::new()),
        "play_sound" => ("world_play_sound", whole()),
        "screenshot" => ("lobby_screenshot", whole()),
        "rules_load" => ("rules_load", whole()),
        "rules_unload" => ("rules_unload", whole()),
        "rules_list" => ("rules_list", Map::new()),
        other => bail!("unknown op \"{other}\""),
    })
}

pub async fn connect(url: &str) -> Result<RunningService<RoleClient, InitializeRequestParams>> {
    let client = crate::http_client().no_proxy().build()?;
    let transport = StreamableHttpClientTransport::with_client(
        client,
        StreamableHttpClientTransportConfig::with_uri(url),
    );
    let info = InitializeRequestParams::new(
        ClientCapabilities::default(),
        Implementation::new("run-example", crate::VERSION),
    );
    info.serve(transport).await.with_context(|| {
        format!("cannot reach a bridge at {url}; is `vr-lobby-bridge serve` running?")
    })
}

/// Carries out one example file, saying each step as it is done.
pub async fn run(
    client: &RunningService<RoleClient, InitializeRequestParams>,
    file: &Path,
) -> Result<()> {
    let text =
        std::fs::read_to_string(file).with_context(|| format!("cannot read {}", file.display()))?;
    let example: Example = serde_json::from_str(&text)
        .with_context(|| format!("{} is not an example", file.display()))?;
    println!("{}", example.title);
    let dir = file.parent().unwrap_or(Path::new("."));
    for step in &example.steps {
        tokio::time::sleep(Duration::from_secs_f64(step.wait_s.clamp(0.0, 60.0))).await;
        let (tool, args) = tool_call(step, dir)?;
        let result = client
            .call_tool(CallToolRequestParams::new(tool).with_arguments(args))
            .await?;
        if result.is_error == Some(true) {
            let why: Vec<&str> = result
                .content
                .iter()
                .filter_map(|c| c.as_text().map(|t| t.text.as_str()))
                .collect();
            bail!("{}: {}", step.op, why.join("\n"));
        }
        let named = ["file", "id", "name"]
            .iter()
            .find_map(|key| step.args.get(*key).and_then(Value::as_str))
            .or_else(|| step.args.get("spec")?.get("id")?.as_str())
            .or_else(|| step.args.get("physics")?.get("engine")?.as_str())
            .unwrap_or_default();
        println!("  {} {named}", step.op);
    }
    Ok(())
}
