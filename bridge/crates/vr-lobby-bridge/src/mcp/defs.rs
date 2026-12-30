//! The tool table: each tool's name, description and argument schema, and how it is carried out
//! (`run`). What is compiled in is `assets/tools.json`; the owner's files add to it and change it
//! ([`crate::ext`]), which makes a new [`ToolSet`] that takes the place of the one before as a
//! whole. The descriptions are the whole reference an agent is sure to see, and `rules_load`
//! holds the script API in full.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use rmcp::model::Tool;
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::overrides::ToolOverrides;
use crate::page_link::{OP_TIMEOUT, PageError};

/// A puppet that has to go somewhere first answers when it is there, after 12 s at the latest.
const MOVE_TIMEOUT: Duration = Duration::from_secs(15);
/// The hosted agent is shown under the name it was started by, and its state is its turn's.
const NOT_HOSTED: [&str; 3] = ["lobby_set_name", "lobby_task", "lobby_lead"];
/// Offered only where a puppet can have a voice of its own.
const NEEDS_VOICES: &str = "puppet_voice";
/// What says who is calling. The bridge sets them; a tool from a file never does.
const CALLER_KEYS: [&str; 2] = ["by", "convo"];
/// Ops of the page that the bridge itself uses to speak as the lobby, to take pictures and to
/// store files: no tool from a file reaches them.
const OWN_OPS: [&str; 6] = [
    "room_caption",
    "say",
    "speak",
    "screenshot",
    "ui_screenshot",
    "asset_put",
];
const MAX_DESCRIPTION_BYTES: usize = 8 * 1024;

/// A tool that does its work in the bridge.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Builtin {
    WorldEvents,
    LobbyNextRequest,
    LobbySay,
    LobbySetName,
    LobbyTask,
    LobbyLead,
    WorldUploadAsset,
    LobbyScreenshot,
    LobbyGetPicture,
    PuppetList,
    PuppetVoice,
    RulesLoad,
    BehaviorList,
    BehaviorSave,
    BehaviorRemove,
    /// One of the panel's tools, for a hosted agent only.
    Ui,
}

const BUILTINS: [(&str, Builtin); 16] = [
    ("world_events", Builtin::WorldEvents),
    ("lobby_next_request", Builtin::LobbyNextRequest),
    ("lobby_say", Builtin::LobbySay),
    ("lobby_set_name", Builtin::LobbySetName),
    ("lobby_task", Builtin::LobbyTask),
    ("lobby_lead", Builtin::LobbyLead),
    ("world_upload_asset", Builtin::WorldUploadAsset),
    ("lobby_screenshot", Builtin::LobbyScreenshot),
    ("lobby_get_picture", Builtin::LobbyGetPicture),
    ("puppet_list", Builtin::PuppetList),
    ("puppet_voice", Builtin::PuppetVoice),
    ("rules_load", Builtin::RulesLoad),
    ("behavior_list", Builtin::BehaviorList),
    ("behavior_save", Builtin::BehaviorSave),
    ("behavior_remove", Builtin::BehaviorRemove),
    ("ui", Builtin::Ui),
];

/// What of the call's arguments the page is sent.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ArgsForm {
    #[default]
    AsIs,
    None,
}

/// What the page is told about who calls.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Caller {
    #[default]
    None,
    /// `by`, the agent's id: what is pressed in a window goes back to that agent.
    Agent,
    /// `by`, and for the hosted agent `convo`: the op means the caller's own body where it names
    /// no puppet.
    Body,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TimeoutClass {
    #[default]
    Op,
    /// For what a puppet has to walk to first.
    Move,
}

/// `run` as it is written, in the asset and in a file.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct RunSpec {
    /// The page's op that carries the tool out.
    pub page: Option<String>,
    /// Or the name of what the bridge does for it. Not for a file.
    pub builtin: Option<String>,
    pub args: ArgsForm,
    /// The arguments are sent as the value of this key.
    pub under: Option<String>,
    pub caller: Caller,
    pub timeout: TimeoutClass,
    /// Exactly one of these arguments has to be given.
    pub one_of: Vec<String>,
}

/// A tool that the page carries out: the bridge only names the op and says who calls.
#[derive(Debug, Clone, PartialEq)]
pub struct PageRun {
    pub op: String,
    args: ArgsForm,
    under: Option<String>,
    caller: Caller,
    timeout: TimeoutClass,
    one_of: Vec<String>,
    /// From a file: what the agent itself gives as [`CALLER_KEYS`] is dropped.
    from_file: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Run {
    Page(PageRun),
    Builtin(Builtin),
}

fn is_word(name: &str, max: usize) -> bool {
    let mut chars = name.chars();
    name.len() <= max
        && chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
}

impl RunSpec {
    /// `from_file`: a file names a page op and nothing of the bridge's own.
    pub fn checked(self, from_file: bool) -> Result<Run, String> {
        let page = match (self.page, self.builtin) {
            (Some(page), None) => page,
            (None, Some(name)) if !from_file => {
                let found = BUILTINS.iter().find(|(n, _)| *n == name);
                return found
                    .map(|(_, builtin)| Run::Builtin(*builtin))
                    .ok_or_else(|| format!("there is no builtin \"{name}\""));
            }
            (None, Some(_)) => {
                return Err("run.builtin is not for a file: name a page op with run.page".into());
            }
            _ => return Err("run needs page, the op of the page that carries it out".into()),
        };
        if !is_word(&page, 48) {
            return Err(format!("run.page \"{page}\" is not the name of an op"));
        }
        if from_file && OWN_OPS.contains(&page.as_str()) {
            return Err(format!(
                "run.page \"{page}\" is an op the bridge keeps to itself"
            ));
        }
        if self.args == ArgsForm::None && self.under.is_some() {
            return Err("run.under needs the arguments: leave out args = \"none\"".into());
        }
        let mut keys = self.under.iter().chain(&self.one_of);
        if let Some(key) = keys.clone().find(|k| !is_word(k, 48)) {
            return Err(format!("\"{key}\" is not the name of an argument"));
        }
        if let Some(key) = keys.find(|k| from_file && CALLER_KEYS.contains(&k.as_str())) {
            return Err(format!("\"{key}\" is set by the bridge"));
        }
        Ok(Run::Page(PageRun {
            op: page,
            args: self.args,
            under: self.under,
            caller: self.caller,
            timeout: self.timeout,
            one_of: self.one_of,
            from_file,
        }))
    }
}

/// "a, b and c".
fn listed(names: &[String]) -> String {
    match names.split_last() {
        Some((last, rest)) if !rest.is_empty() => format!("{} and {last}", rest.join(", ")),
        Some((last, _)) => last.clone(),
        None => String::new(),
    }
}

impl PageRun {
    /// The op, its arguments and how long the page has, for a call with `args` by `agent`, whose
    /// conversation is `convo` when it is the hosted one.
    pub fn request(
        &self,
        args: &Map<String, Value>,
        agent: &str,
        convo: Option<&str>,
    ) -> Result<(&str, Value, Duration), PageError> {
        if !self.one_of.is_empty() {
            let given = self.one_of.iter().filter(|n| args.contains_key(*n)).count();
            if given != 1 {
                return Err(PageError::invalid(format!(
                    "give exactly one of {}",
                    listed(&self.one_of)
                )));
            }
        }
        let mut sent = match self.args {
            ArgsForm::AsIs => args.clone(),
            ArgsForm::None => Map::new(),
        };
        if self.from_file {
            for key in CALLER_KEYS {
                sent.remove(key);
            }
        }
        if let Some(key) = &self.under {
            sent = Map::from_iter([(key.clone(), Value::Object(sent))]);
        }
        if self.caller != Caller::None {
            sent.insert("by".into(), json!(agent));
        }
        if let (Caller::Body, Some(convo)) = (self.caller, convo) {
            sent.insert("convo".into(), json!(convo));
        }
        let timeout = match self.timeout {
            TimeoutClass::Op => OP_TIMEOUT,
            TimeoutClass::Move => MOVE_TIMEOUT,
        };
        Ok((&self.op, Value::Object(sent), timeout))
    }
}

#[derive(Deserialize)]
struct Instructions {
    pulling: String,
    hosted: String,
}

#[derive(Deserialize)]
struct Asset {
    instructions: Instructions,
    room: Vec<Value>,
    /// Descriptions that read differently to the hosted agent.
    hosted_descriptions: HashMap<String, String>,
    ui: Vec<Value>,
}

/// One tool, as any agent is offered it.
#[derive(Clone)]
struct Entry {
    tool: Tool,
    hosted_description: Option<String>,
    validator: Arc<jsonschema::Validator>,
    run: Run,
}

struct BuiltIn {
    instructions: Instructions,
    room: Vec<Entry>,
    ui: Vec<Entry>,
}

static BUILT_IN: LazyLock<BuiltIn> = LazyLock::new(|| {
    // The asset is compiled in and the tests read all of it.
    let asset: Asset =
        serde_json::from_str(include_str!("../../assets/tools.json")).expect("assets/tools.json");
    let entry = |value: &Value| -> Entry {
        let mut value = value.clone();
        let run = value
            .as_object_mut()
            .and_then(|tool| tool.remove("run"))
            .expect("a tool's run");
        let run: RunSpec = serde_json::from_value(run).expect("a tool's run");
        let validator = jsonschema::validator_for(&value["inputSchema"]).expect("a schema");
        let tool: Tool = serde_json::from_value(value).expect("a tool");
        Entry {
            hosted_description: asset.hosted_descriptions.get(tool.name.as_ref()).cloned(),
            tool,
            validator: Arc::new(validator),
            run: run.checked(false).expect("a tool's run"),
        }
    };
    BuiltIn {
        room: asset.room.iter().map(entry).collect(),
        ui: asset.ui.iter().map(entry).collect(),
        instructions: asset.instructions,
    }
});

static AS_BUILT: LazyLock<Arc<ToolSet>> =
    LazyLock::new(|| Arc::new(ToolSet::build(Vec::new(), Ok(ToolOverrides::default()))));

/// A tool that a file defines: one the page carries out.
pub struct FileTool {
    entry: Entry,
    /// Its file arrived from outside this computer (the shared pack).
    elsewhere: bool,
}

impl FileTool {
    pub fn name(&self) -> &str {
        &self.entry.tool.name
    }

    /// Marks it as one whose file arrived from outside this computer: the owner's `unasked`
    /// list does not reach it ([`ToolSet::build`]).
    pub fn as_from_elsewhere(mut self) -> Self {
        self.elsewhere = true;
        self
    }
}

/// A tool as a file gives it.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FileToolSpec {
    pub name: String,
    pub title: Option<String>,
    pub description: String,
    /// The arguments, as a JSON Schema of an object. Without it the tool takes none.
    pub schema: Option<Value>,
    pub run: RunSpec,
}

impl FileToolSpec {
    /// What is wrong with it, if anything: a tool of a file is taken whole or not at all.
    pub fn checked(self) -> Result<FileTool, String> {
        let name = self.name;
        let fail = |why: String| format!("tool \"{name}\": {why}");
        if !is_word(&name, 48) || name.len() < 3 {
            return Err(fail("a name is 3 to 48 of a-z, 0-9 and _".into()));
        }
        if name.starts_with("ui_") {
            return Err(fail("names with ui_ are the panel's".into()));
        }
        let own = BUILT_IN.room.iter().find(|e| e.tool.name == name);
        if own.is_some_and(|e| matches!(e.run, Run::Builtin(_))) {
            return Err(fail(
                "the bridge does this one's work itself, so a file cannot take its place".into(),
            ));
        }
        let description = self.description.trim();
        if description.is_empty() || description.len() > MAX_DESCRIPTION_BYTES {
            return Err(fail(format!(
                "a description has 1 to {MAX_DESCRIPTION_BYTES} bytes"
            )));
        }
        let schema = self.schema.unwrap_or_else(
            || json!({ "type": "object", "properties": {}, "additionalProperties": false }),
        );
        if schema["type"] != "object" {
            return Err(fail("schema.type has to be \"object\"".into()));
        }
        let validator = jsonschema::validator_for(&schema).map_err(|e| {
            fail(format!(
                "schema: {}",
                crate::text::clip(&e.to_string(), 200)
            ))
        })?;
        let run = self.run.checked(true).map_err(fail)?;
        let mut tool = json!({ "name": name, "description": description, "inputSchema": schema });
        if let Some(title) = self.title {
            tool["title"] = json!(title);
        }
        let tool: Tool = serde_json::from_value(tool).map_err(|e| fail(e.to_string()))?;
        Ok(FileTool {
            entry: Entry {
                tool,
                hosted_description: None,
                validator: Arc::new(validator),
                run,
            },
            elsewhere: false,
        })
    }
}

/// The tools as they are offered now. Made as a whole and never changed afterwards.
pub struct ToolSet {
    pulling_instructions: String,
    hosted_instructions: String,
    /// What any agent is offered.
    pulling: Vec<Tool>,
    /// What the hosted agent is offered.
    hosted: Vec<Tool>,
    entries: HashMap<String, (Arc<jsonschema::Validator>, Run)>,
    /// Those the owner described in their own words.
    described: HashSet<String>,
    from_files: Vec<String>,
    /// Those of them whose definition in use arrived from outside this computer.
    from_elsewhere: Vec<String>,
    /// The room tools a hosted agent uses without asking.
    unasked: Arc<[String]>,
}

impl ToolSet {
    /// What is compiled in, and nothing else.
    pub fn as_built() -> Arc<Self> {
        AS_BUILT.clone()
    }

    /// The built-in tools with those of `files` (a later one of the same name wins) and the
    /// owner's `tools.toml`. `Err`: there is such a file and it cannot be used; then the hosted
    /// agent asks before every room tool, as the file may have said to ask about one.
    pub fn build(files: Vec<FileTool>, own: Result<ToolOverrides, String>) -> Self {
        let mut room = BUILT_IN.room.clone();
        let mut from_files = Vec::new();
        let mut from_elsewhere: Vec<String> = Vec::new();
        for FileTool { entry, elsewhere } in files {
            let name = entry.tool.name.to_string();
            // The definition in use is the last one: a file of this PC over one of the pack
            // makes the tool this PC's.
            from_elsewhere.retain(|n| *n != name);
            if elsewhere {
                from_elsewhere.push(name.clone());
            }
            if !from_files.contains(&name) {
                from_files.push(name);
            }
            match room.iter_mut().find(|e| e.tool.name == entry.tool.name) {
                Some(there) => *there = entry,
                None => room.push(entry),
            }
        }
        let pulling: Vec<Tool> = room.iter().map(|e| e.tool.clone()).collect();
        let mut hosted: Vec<Tool> = room
            .iter()
            .filter(|e| !NOT_HOSTED.contains(&e.tool.name.as_ref()))
            .map(|e| {
                let mut tool = e.tool.clone();
                if let Some(description) = &e.hosted_description {
                    tool.description = Some(description.clone().into());
                }
                tool
            })
            .collect();
        hosted.extend(BUILT_IN.ui.iter().map(|e| e.tool.clone()));
        let entries = room
            .iter()
            .chain(&BUILT_IN.ui)
            .map(|e| {
                (
                    e.tool.name.to_string(),
                    (e.validator.clone(), e.run.clone()),
                )
            })
            .collect();
        // A tool that a file defines or changes is asked about, whatever its name: only the
        // owner's own list takes the question away. Not for a tool whose definition arrived
        // from elsewhere: what it does can change with the next pack, so a name the owner once
        // listed says nothing about it. Such a tool is always asked about.
        let unasked: Vec<String> = match &own {
            Ok(own) => crate::hosted::UNASKED_ROOM_TOOLS
                .iter()
                .map(|n| (*n).to_owned())
                .filter(|n| !from_files.contains(n))
                .chain(own.unasked.iter().cloned())
                .filter(|n| !own.ask.contains(n))
                .filter(|n| !from_elsewhere.contains(n))
                .collect(),
            Err(_) => Vec::new(),
        };
        let own = own.unwrap_or_default();
        let mut set = Self {
            pulling_instructions: own
                .instructions
                .pulling
                .unwrap_or_else(|| BUILT_IN.instructions.pulling.clone()),
            hosted_instructions: own
                .instructions
                .hosted
                .unwrap_or_else(|| BUILT_IN.instructions.hosted.clone()),
            pulling,
            hosted,
            entries,
            described: own.descriptions.keys().cloned().collect(),
            from_files,
            from_elsewhere,
            unasked: unasked.into(),
        };
        for tool in set.pulling.iter_mut().chain(&mut set.hosted) {
            if let Some(description) = own.descriptions.get(tool.name.as_ref()) {
                tool.description = Some(description.clone().into());
            }
        }
        set
    }

    pub fn instructions(&self, hosted: bool) -> &str {
        if hosted {
            &self.hosted_instructions
        } else {
            &self.pulling_instructions
        }
    }

    /// Whether any agent is offered a tool of this name.
    pub fn exists(&self, name: &str) -> bool {
        self.entries.contains_key(name)
    }

    /// The names of the tools that files define or change.
    pub fn from_files(&self) -> &[String] {
        &self.from_files
    }

    /// Those of [`ToolSet::from_files`] whose definition in use arrived from outside this
    /// computer. Never among [`ToolSet::unasked`].
    pub fn elsewhere(&self) -> &[String] {
        &self.from_elsewhere
    }

    pub fn unasked(&self) -> Arc<[String]> {
        self.unasked.clone()
    }

    pub fn run(&self, name: &str) -> Option<&Run> {
        self.entries.get(name).map(|(_, run)| run)
    }

    /// `voices`: what there is to say of the voices a puppet can be given, where it can be given
    /// one.
    pub fn tools(&self, hosted: bool, voices: Option<&str>) -> Vec<Tool> {
        let mut list = if hosted {
            self.hosted.clone()
        } else {
            self.pulling.clone()
        };
        match voices {
            // The owner's own description says what it says.
            Some(choice) if !self.described.contains(NEEDS_VOICES) => {
                for t in list.iter_mut().filter(|t| t.name == NEEDS_VOICES) {
                    let description = t.description.as_deref().unwrap_or_default();
                    t.description = Some(format!("{description}{choice}").into());
                }
            }
            Some(_) => {}
            None => list.retain(|t| t.name != NEEDS_VOICES),
        }
        list
    }

    pub fn has(&self, name: &str, hosted: bool, voices: bool) -> bool {
        let list = if hosted { &self.hosted } else { &self.pulling };
        (voices || name != NEEDS_VOICES) && list.iter().any(|t| t.name == name)
    }

    /// What is wrong with `args`, at most three findings.
    pub fn validate(&self, name: &str, args: &Map<String, Value>) -> Result<(), String> {
        let Some((validator, _)) = self.entries.get(name) else {
            return Ok(());
        };
        let value = Value::Object(args.clone());
        let errors: Vec<String> = validator
            .iter_errors(&value)
            .take(3)
            .map(|e| {
                let path = e.instance_path().to_string();
                let mut what = e.to_string();
                // Not the whole of a 4 MiB argument back at the agent.
                if what.len() > 300 {
                    let end = what.floor_char_boundary(300);
                    what.truncate(end);
                    what.push('…');
                }
                if path.is_empty() {
                    what
                } else {
                    format!("{path}: {what}")
                }
            })
            .collect();
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join("; "))
        }
    }
}

#[cfg(test)]
mod tests;
