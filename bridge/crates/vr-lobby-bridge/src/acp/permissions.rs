//! What to do with a `session/request_permission`.
//!
//! ACP permissions are advisory: an agent asks because it chooses to. So this is not what keeps an
//! agent in its workspace; it is what keeps the player from being asked about every file the agent
//! reads there and every use of the room's tools, and makes sure they are asked about everything
//! else.
//!
//! The decision is taken from the tool call's `kind`, `locations`, `rawInput` and `content`, never
//! from its title or from what the options are called: those are the agent's own words. It fails
//! closed: whatever is not understood in full is asked. No change of a file is ever allowed
//! without asking.

use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use serde_json::Value;
use vr_lobby_agent_ui::{utf16_len, utf16_prefix};
use vr_lobby_bridge_proto::v2_page::{PermissionKind, PermissionOption};

use crate::text::clean_line;

pub const MAX_DETAIL_LINES: usize = 8;
pub const MAX_DETAIL_CHARS: usize = 200;
const MAX_OPTIONS: usize = 8;
/// A command longer than this is not shown whole: about three lines.
const LONG_VALUE: usize = 520;
/// More files than this in one call are not looked at one by one: the player is asked.
const MAX_PATHS: usize = 64;
const MAX_DEPTH: usize = 6;

/*
 * What `rawInput` may hold for a call to be allowed without asking. This fails closed: ONE field
 * that is not listed here, or not of the type given here, and the player is asked. The names are
 * those of the read and search tools of common coding agents, compared without case, `_` and `-`.
 * A `diff` or `patch` is not listed, as its text names files of its own; nor are `cwd` and the
 * like, as they change what a relative path means.
 */

/// The file or directory a tool works on: a string, which has to be inside an allowed folder.
const PATH_KEYS: [&str; 14] = [
    "path",
    "filepath",
    "file",
    "filename",
    "abspath",
    "absolutepath",
    "notebookpath",
    "targetfile",
    "target",
    "destination",
    "oldpath",
    "newpath",
    "directory",
    "dir",
];
/// Also paths, but as lists; shown to the player, never allowed without asking.
const PATH_LIST_KEYS: [&str; 4] = ["paths", "files", "filepaths", "filenames"];
/// What an edit takes away and puts there: shown last.
const TEXT_KEYS: [&str; 11] = [
    "content",
    "contents",
    "text",
    "filetext",
    "oldstring",
    "newstring",
    "oldstr",
    "newstr",
    "oldtext",
    "newtext",
    "newsource",
];
/// What a search looks for. It may be a file pattern, so it must not lead out of the folder either.
const PATTERN_KEYS: [&str; 5] = ["pattern", "glob", "include", "query", "regex"];
/// Numbers, switches and short words that only say how. `a`, `b`, `c`, `i`, `n` are Grep's `-A`
/// and so on.
const SETTING_KEYS: [&str; 19] = [
    "replaceall",
    "expectedreplacements",
    "offset",
    "limit",
    "line",
    "startline",
    "endline",
    "headlimit",
    "multiline",
    "outputmode",
    "type",
    "a",
    "b",
    "c",
    "i",
    "n",
    "editmode",
    "celltype",
    "cellid",
];
/// Fields that mean the tool runs something or reaches out, whatever it calls its kind. Shown first.
const COMMAND_KEYS: [&str; 5] = ["command", "cmd", "commandline", "script", "shell"];
const ADDRESS_KEYS: [&str; 2] = ["url", "uri"];
const ARGUMENT_KEYS: [&str; 3] = ["args", "arguments", "argv"];
const PLACE_KEYS: [&str; 3] = ["cwd", "workdir", "workingdirectory"];

fn plain_key(key: &str) -> String {
    key.to_lowercase()
        .chars()
        .filter(|c| !matches!(c, '_' | '-'))
        .collect()
}

/// Finds the tool of an MCP server that a call is for, in what one agent's program says of it.
///
/// Not from the title, which for a command is the command, so the model's own words. What is read
/// by an implementation the agent's program writes itself, from the tool that is really called: the
/// model can choose the tool, not what is said of it.
pub trait McpToolRecognizer: Send + Sync {
    /// The tool's name on `server`, if the call is known to be one of that server's.
    fn recognize(&self, tool_call: &Value, server: &str) -> Option<String>;
}

/// The Claude adapter (seen 2026-12-27, `claude-agent-acp` as `npx` installed it):
/// `_meta.claudeCode = { toolName: 'mcp__<server>__<tool>', mcpServer: { name: '<server>',
/// source: 'dynamic' } }`. `dynamic` is a server the session was given, as the bridge gives its
/// own; one of the same name from the player's settings has another source and is asked about.
pub struct ClaudeToolMeta;

impl McpToolRecognizer for ClaudeToolMeta {
    fn recognize(&self, tool_call: &Value, server: &str) -> Option<String> {
        let meta = &tool_call["_meta"]["claudeCode"];
        let name = meta["toolName"].as_str()?;
        if meta["mcpServer"]["name"] != server || meta["mcpServer"]["source"] != "dynamic" {
            return None;
        }
        let tool = name.strip_prefix(&format!("mcp__{server}__"))?;
        // Where the call names its tool a second time, the two have to agree.
        if tool_call.get("name").is_some_and(|other| other != name) {
            return None;
        }
        Some(tool.to_owned())
    }
}

/// Every agent whose program says in a known form which MCP tool a call is for. Every other agent:
/// the player is asked.
const RECOGNIZERS: [&dyn McpToolRecognizer; 1] = [&ClaudeToolMeta];

/// The bridge's own MCP server, as the agent was given it, and those of its tools that need no
/// question. The bridge checks their arguments itself.
#[derive(Debug, Clone)]
pub struct OwnTools {
    pub server: &'static str,
    pub allow: Arc<[String]>,
}

#[derive(Debug, Clone, Copy)]
pub struct Policy<'a> {
    /// The workspace: reads and searches inside it need no question.
    pub cwd: &'a Path,
    /// Folders of the player's, absolute: reads and searches inside them need no question either.
    pub read_dirs: &'a [PathBuf],
    pub own_tools: Option<&'a OwnTools>,
    /// The paths are of another computer: what they lead to cannot be checked here, so none is
    /// taken to be inside the workspace.
    pub remote_disk: bool,
}

/// A question as the player is to see it, without its id.
#[derive(Debug, Clone, PartialEq)]
pub struct Ask {
    pub title: String,
    pub kind: String,
    pub detail: Vec<String>,
    pub options: Vec<PermissionOption>,
    /// Ours → the agent's.
    pub option_ids: Vec<(String, String)>,
}

impl Ask {
    pub fn agent_option(&self, ours: &str) -> Option<&str> {
        self.option_ids
            .iter()
            .find(|(o, _)| o == ours)
            .map(|(_, agent)| agent.as_str())
    }

    /// The agent's id of the option that allows this one call and no other.
    pub fn allow_once(&self) -> Option<&str> {
        let option = self
            .options
            .iter()
            .find(|o| o.kind == PermissionKind::AllowOnce)?;
        self.agent_option(&option.id)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Decision {
    /// Answer with this option of the agent's.
    Auto(String),
    Ask(Box<Ask>),
}

/// Where a path really is: symbolic links followed as far as the path exists, the rest appended.
/// A link that points at nothing is refused, since writing "through" it would create its target.
fn real_location(path: &Path) -> Option<PathBuf> {
    let mut missing = Vec::new();
    let mut at = path;
    loop {
        match std::fs::canonicalize(at) {
            Ok(mut real) => {
                real.extend(missing.iter().rev());
                return Some(real);
            }
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                ) => {}
            Err(_) => return None,
        }
        if std::fs::symlink_metadata(at).is_ok() {
            return None;
        }
        missing.push(at.file_name()?);
        at = at.parent()?;
    }
}

/// Whether `requested`, absolute or relative to `base`, is inside the directory `root`, links
/// followed. A path that climbs with `..` never is: after a link it would not mean what it reads.
pub fn is_inside(root: &Path, requested: &str, base: &Path) -> bool {
    if requested.is_empty() || requested.contains('\0') {
        return false;
    }
    let path = Path::new(requested);
    if path.components().any(|c| c == Component::ParentDir) {
        return false;
    }
    let Ok(real_root) = std::fs::canonicalize(root) else {
        return false;
    };
    real_location(&base.join(path)).is_some_and(|real| real.starts_with(&real_root))
}

fn has_scheme(text: &str) -> bool {
    let mut chars = text.chars();
    if !chars.next().is_some_and(|c| c.is_ascii_alphabetic()) {
        return false;
    }
    for c in chars {
        if c == ':' {
            return true;
        }
        if !(c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-')) {
            return false;
        }
    }
    false
}

/// Whether a path means what it reads as. A tool may expand `~`, `$HOME`, `%USERPROFILE%`,
/// patterns and `file:` addresses, which here would pass for odd names inside the workspace.
fn is_plain_path(path: &str, cwd: &Path) -> bool {
    if path != path.trim() || path.chars().any(|c| c.is_ascii_control()) {
        return false;
    }
    // The workspace's own path is the bridge's, whatever characters are in it.
    let below = cwd
        .to_str()
        .and_then(|cwd| path.strip_prefix(cwd))
        .unwrap_or(path);
    if below.contains(['$', '%', '`', '*', '?', '{', '}']) || below.starts_with(['~', '@']) {
        return false;
    }
    if cfg!(windows) {
        Path::new(path).is_absolute() || !has_scheme(path)
    } else {
        !below.contains('\\') && !has_scheme(below)
    }
}

/// A search pattern in which no alternative starts elsewhere or climbs out.
fn is_plain_pattern(pattern: &str) -> bool {
    if pattern.contains("..") {
        return false;
    }
    let starts = std::iter::once(0).chain(
        pattern
            .match_indices(['{', ',', '(', '|', '!'])
            .map(|(at, _)| at + 1),
    );
    starts.into_iter().all(|at| {
        let rest = pattern[at..].trim_start();
        !rest.starts_with(['/', '\\', '~', '$', '%']) && !has_scheme(rest)
    })
}

fn is_word(text: &str) -> bool {
    text.len() <= 64
        && text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// Whether every field of a read or a search is on the lists above. The paths are checked by the
/// caller.
fn is_harmless(raw_input: &Value) -> bool {
    match raw_input {
        Value::Null => true,
        Value::Object(fields) => fields.iter().all(|(name, value)| {
            let key = plain_key(name);
            let key = key.as_str();
            if PATH_KEYS.contains(&key) {
                value.is_null() || value.as_str().is_some_and(|s| !s.is_empty())
            } else if PATTERN_KEYS.contains(&key) {
                value.is_null() || value.as_str().is_some_and(is_plain_pattern)
            } else if SETTING_KEYS.contains(&key) {
                match value {
                    Value::Null | Value::Number(_) | Value::Bool(_) => true,
                    Value::String(s) => is_word(s),
                    _ => false,
                }
            } else {
                // A "read" that brings text along is no read.
                false
            }
        }),
        _ => false,
    }
}

/// Every path named in `rawInput`, at any depth.
fn paths_in(raw_input: &Value) -> Vec<String> {
    fn walk(value: &Value, is_path: bool, depth: usize, found: &mut Vec<String>) {
        if depth > MAX_DEPTH || found.len() > MAX_PATHS {
            return;
        }
        match value {
            Value::String(s) if is_path && !s.is_empty() => found.push(s.clone()),
            Value::Array(items) => {
                for item in items {
                    walk(item, is_path, depth + 1, found);
                }
            }
            Value::Object(fields) => {
                for (name, item) in fields {
                    let key = plain_key(name);
                    let is_path =
                        PATH_KEYS.contains(&key.as_str()) || PATH_LIST_KEYS.contains(&key.as_str());
                    walk(item, is_path, depth + 1, found);
                }
            }
            _ => {}
        }
    }
    let mut found = Vec::new();
    walk(raw_input, false, 0, &mut found);
    found
}

fn as_json(value: &Value) -> String {
    value.to_string()
}

/// A command or its arguments as one would type them.
fn as_words(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Array(items) if items.iter().all(Value::is_string) => items
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(" "),
        other => as_json(other),
    }
}

/// The end of `text`, at most `max` UTF-16 units, never starting in half a character.
fn utf16_suffix(text: &str, max: usize) -> &str {
    let mut units = 0;
    let mut start = text.len();
    for (at, c) in text.char_indices().rev() {
        units += c.len_utf16();
        if units > max {
            break;
        }
        start = at;
    }
    &text[start..]
}

/// A field as lines. What is too long loses its middle, and says so: never its end, where
/// `; rm -rf ~` would hide. Without `max`, what fits in one line.
fn field_lines(label: &str, value: &str, max: Option<usize>) -> Vec<String> {
    // No limit here: cutting the end off is what must not happen.
    let mut rest = clean_line(value, utf16_len(value) + 1);
    let label_len = utf16_len(label);
    let limit = max.unwrap_or(MAX_DETAIL_CHARS.saturating_sub(label_len + 2));
    if utf16_len(&rest) > limit {
        // In a single line the words about it have to fit, too.
        let keep = max.map_or(limit.saturating_sub(40), |_| limit);
        let head = utf16_prefix(&rest, keep * 3 / 5);
        let tail = utf16_suffix(&rest, keep - keep * 3 / 5);
        let hidden = utf16_len(&rest) - utf16_len(head) - utf16_len(tail);
        rest = format!("{head} …({hidden} characters not shown)… {tail}");
    }
    let mut lines: Vec<String> = Vec::new();
    let mut left = rest.as_str();
    while !left.is_empty() {
        let prefix = if lines.is_empty() {
            format!("{label}: ")
        } else {
            "  ".into()
        };
        let room = MAX_DETAIL_CHARS.saturating_sub(utf16_len(&prefix)).max(2);
        let part = utf16_prefix(left, room);
        lines.push(format!("{prefix}{part}"));
        left = &left[part.len()..];
    }
    lines
}

/// The last line when not everything fits: what is not shown, by name.
fn not_shown(fields: &[String], files: usize, more: bool) -> String {
    // The names are the agent's own: an odd one is quoted, so that it cannot pass for the words
    // around it.
    let mut names: Vec<String> = Vec::new();
    for field in fields {
        let odd = field.is_empty()
            || !field
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'));
        let name = if odd {
            as_json(&Value::from(field.as_str()))
        } else {
            field.clone()
        };
        if !names.contains(&name) {
            names.push(name);
        }
    }
    let plural = |n: usize| if n == 1 { "" } else { "s" };
    let rest = if files > 0 {
        let also = if more { " more" } else { "" };
        format!("{files}{also} file{}", plural(files))
    } else {
        String::new()
    };
    if names.is_empty() {
        return format!("not shown: {rest}");
    }
    let comma = if rest.is_empty() { "" } else { ", " };
    let count = format!(
        "({} field{}){comma}{rest}",
        fields.len(),
        plural(fields.len())
    );
    for n in (0..=names.len()).rev() {
        let mut list = names[..n].join(", ");
        if n < names.len() {
            if n > 0 {
                list.push_str(", ");
            }
            list.push('…');
        }
        let line = format!("not shown: {list} {count}");
        if utf16_len(&line) <= MAX_DETAIL_CHARS || n == 0 {
            return line;
        }
    }
    unreachable!("the loop ends at 0")
}

fn shown(cwd: &Path, path: &str) -> String {
    let as_path = Path::new(path);
    match as_path.strip_prefix(cwd) {
        Ok(below)
            if !below.as_os_str().is_empty()
                && !below.components().any(|c| c == Component::ParentDir) =>
        {
            below.to_string_lossy().replace('\\', "/")
        }
        _ => path.to_owned(),
    }
}

/// One thing that is shown whole or not at all.
struct Item {
    name: String,
    lines: Vec<String>,
}

fn label(name: &str) -> String {
    let label = clean_line(name, 40);
    if label.is_empty() {
        "(no name)".into()
    } else {
        label
    }
}

/// The lines under a permission's title: what would run, on which files, where, and whatever else
/// the agent said, in this order. What does not fit is named in the last line, so that nothing it
/// asks for goes unmentioned.
fn detail_lines(tool_call: &Value, paths: &[String], cwd: &Path) -> Vec<String> {
    let raw_input = &tool_call["rawInput"];
    let fields: Vec<(&String, String, &Value)> = raw_input
        .as_object()
        .map(|o| o.iter().map(|(n, v)| (n, plain_key(n), v)).collect())
        .unwrap_or_default();

    // What runs, or is reached.
    let mut main: Vec<Item> = Vec::new();
    let mut place: Vec<Item> = Vec::new();
    let mut others: Vec<Item> = Vec::new();
    // Text and settings of a known kind: last, as they matter least.
    let mut known: Vec<Item> = Vec::new();

    let among = |keys: &[&str], key: &str, value: &Value| keys.contains(&key) && !value.is_null();
    let commands: Vec<_> = fields
        .iter()
        .filter(|(_, k, v)| among(&COMMAND_KEYS, k, v))
        .collect();
    let args: Vec<_> = fields
        .iter()
        .filter(|(_, k, v)| among(&ARGUMENT_KEYS, k, v))
        .collect();
    // Told in lines of their own already.
    let mut told: Vec<&String> = commands.iter().map(|(n, _, _)| *n).collect();
    if !commands.is_empty() {
        told.extend(args.iter().map(|(n, _, _)| *n));
    }
    let long = (commands.len() <= 1).then_some(LONG_VALUE);
    for (i, (name, _, value)) in commands.iter().enumerate() {
        let mut words = vec![as_words(value)];
        if i == 0 {
            words.extend(args.iter().map(|(_, _, v)| as_words(v)));
        }
        main.push(Item {
            name: label(name),
            lines: field_lines("command", &words.join(" "), long),
        });
    }
    if !raw_input.is_null() && !raw_input.is_object() {
        main.push(Item {
            name: "input".into(),
            lines: field_lines("input", &as_words(raw_input), Some(LONG_VALUE)),
        });
    }
    for (name, key, value) in &fields {
        let Some(text) = value.as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        if ADDRESS_KEYS.contains(&key.as_str()) {
            main.push(Item {
                name: label(name),
                lines: field_lines("address", text, None),
            });
        } else if PLACE_KEYS.contains(&key.as_str()) {
            place.push(Item {
                name: label(name),
                lines: field_lines("in", &shown(cwd, text), None),
            });
        } else if !PATH_KEYS.contains(&key.as_str()) {
            continue;
        }
        told.push(name);
    }
    let mut unique: Vec<&String> = Vec::new();
    for path in paths {
        if !unique.contains(&path) {
            unique.push(path);
        }
    }
    let files: Vec<Item> = unique
        .iter()
        .map(|p| Item {
            name: "file".into(),
            lines: field_lines("file", &shown(cwd, p), None),
        })
        .collect();
    for (name, key, value) in &fields {
        if told.contains(name) {
            continue;
        }
        let key = key.as_str();
        let list = if TEXT_KEYS.contains(&key)
            || PATTERN_KEYS.contains(&key)
            || SETTING_KEYS.contains(&key)
            || key == "edits"
        {
            &mut known
        } else {
            &mut others
        };
        list.push(Item {
            name: label(name),
            lines: field_lines(&label(name), &as_json(value), None),
        });
    }
    let locations = &tool_call["locations"];
    let locations_read = locations.is_null()
        || locations
            .as_array()
            .is_some_and(|l| l.iter().all(|l| l["path"].is_string()));
    if !locations_read {
        others.push(Item {
            name: "locations".into(),
            lines: field_lines("locations", &as_json(locations), None),
        });
    }
    let content = &tool_call["content"];
    let pieces: Vec<&Value> = match content {
        Value::Array(items) => items.iter().collect(),
        Value::Null => Vec::new(),
        other => vec![other],
    };
    for piece in pieces {
        // A diff is among the files.
        if piece["type"] == "diff" && piece["path"].as_str().is_some_and(|p| !p.is_empty()) {
            continue;
        }
        let item = match piece["content"]["text"].as_str() {
            Some(text) => Item {
                name: "text".into(),
                lines: field_lines("text", text, None),
            },
            None => Item {
                name: "content".into(),
                lines: field_lines("content", &as_json(piece), None),
            },
        };
        others.push(item);
    }

    let rest: Vec<Item> = place.into_iter().chain(others).chain(known).collect();
    let count = |items: &[Item]| items.iter().map(|i| i.lines.len()).sum::<usize>();
    let total = count(&main) + count(&files) + count(&rest);
    let lines_of = |items: Vec<Item>| items.into_iter().flat_map(|i| i.lines);
    if total == 0 {
        return vec!["The agent gave no details of what it would do.".into()];
    }
    if total <= MAX_DETAIL_LINES {
        return lines_of(main)
            .chain(lines_of(files))
            .chain(lines_of(rest))
            .collect();
    }

    // Not everything fits, and the last line says what is missing. The first command always does:
    // it has at most four lines.
    let mut room = MAX_DETAIL_LINES - 1;
    let mut missing: Vec<String> = Vec::new();
    let mut fit = |items: Vec<Item>, room: &mut usize| -> Vec<Item> {
        items
            .into_iter()
            .filter(|item| {
                let fits = !item.lines.is_empty() && item.lines.len() <= *room;
                if fits {
                    *room -= item.lines.len();
                } else if !item.lines.is_empty() {
                    missing.push(item.name.clone());
                }
                fits
            })
            .collect()
    };
    let runs = fit(main, &mut room);
    // A long list of files must not push out the rest, nor the other way round.
    let file_count = files.len();
    let keep = room.saturating_sub(count(&rest).min(room.div_ceil(2)));
    let shown_files: Vec<Item> = files.into_iter().take(keep).collect();
    room -= shown_files.len();
    let shown_rest = fit(rest, &mut room);
    let hidden = file_count - shown_files.len();
    let more = !shown_files.is_empty();
    let mut out: Vec<String> = lines_of(runs)
        .chain(lines_of(shown_files))
        .chain(lines_of(shown_rest))
        .collect();
    out.push(not_shown(&missing, hidden, more));
    out
}

fn option_kind(kind: &str) -> Option<PermissionKind> {
    match kind {
        "allow_once" => Some(PermissionKind::AllowOnce),
        "allow_always" => Some(PermissionKind::AllowAlways),
        "reject_once" => Some(PermissionKind::RejectOnce),
        "reject_always" => Some(PermissionKind::RejectAlways),
        _ => None,
    }
}

/// `params`: the request, as the agent sent it.
pub fn decide(params: &Value, policy: &Policy<'_>) -> Decision {
    let tool_call = &params["toolCall"];
    let kind = tool_call["kind"].as_str().unwrap_or("other");
    let raw_input = &tool_call["rawInput"];
    let own_tool = policy.own_tools.and_then(|own| {
        RECOGNIZERS
            .iter()
            .find_map(|r| r.recognize(tool_call, own.server))
            .filter(|tool| own.allow.contains(tool))
    });

    let mut paths: Vec<String> = Vec::new();
    // Only what is understood in full is ever allowed without asking.
    let mut understood = is_harmless(raw_input);
    if let Some(locations) = tool_call["locations"].as_array() {
        for location in locations {
            match location["path"].as_str().filter(|p| !p.is_empty()) {
                Some(path) => paths.push(path.to_owned()),
                None => understood = false,
            }
        }
    }
    // Without a place it is not known what the call is about.
    if paths.is_empty() {
        understood = false;
    }
    paths.extend(paths_in(raw_input));
    match &tool_call["content"] {
        Value::Null => {}
        Value::Array(pieces) => {
            for piece in pieces {
                match piece["path"].as_str() {
                    Some(path) if piece["type"] == "diff" && !path.is_empty() => {
                        paths.push(path.to_owned());
                        // A diff is a change, whatever the kind says.
                        understood = false;
                    }
                    _ => understood = false,
                }
            }
        }
        _ => understood = false,
    }
    if paths.len() > MAX_PATHS {
        understood = false;
    }

    let offered: Vec<(&str, &str, PermissionKind)> = params["options"]
        .as_array()
        .map(|options| {
            options
                .iter()
                .filter_map(|o| {
                    Some((
                        o["optionId"].as_str()?,
                        o["name"].as_str().unwrap_or_default(),
                        option_kind(o["kind"].as_str()?)?,
                    ))
                })
                .collect()
        })
        .unwrap_or_default();

    let once = offered
        .iter()
        .find(|(_, _, k)| *k == PermissionKind::AllowOnce);
    if let Some((id, _, _)) = once {
        if own_tool.is_some() {
            return Decision::Auto((*id).to_owned());
        }
        let inside = || {
            !policy.remote_disk
                && paths.iter().all(|p| {
                    is_plain_path(p, policy.cwd)
                        && std::iter::once(policy.cwd)
                            .chain(policy.read_dirs.iter().map(PathBuf::as_path))
                            .any(|root| is_inside(root, p, policy.cwd))
                })
        };
        if matches!(kind, "read" | "search") && understood && inside() {
            return Decision::Auto((*id).to_owned());
        }
    }

    let mut option_ids = Vec::new();
    let options = offered
        .iter()
        .take(MAX_OPTIONS)
        .enumerate()
        .map(|(i, (agent_id, name, kind))| {
            let id = format!("o{}", i + 1);
            option_ids.push((id.clone(), (*agent_id).to_owned()));
            let mut name = clean_line(name, 60);
            if name.is_empty() {
                name = match kind {
                    PermissionKind::AllowOnce => "allow once",
                    PermissionKind::AllowAlways => "allow always",
                    PermissionKind::RejectOnce => "reject once",
                    PermissionKind::RejectAlways => "reject always",
                }
                .into();
            }
            PermissionOption {
                id,
                name,
                kind: *kind,
            }
        })
        .collect();
    let mut kind_shown = clean_line(kind, 40);
    if kind_shown.is_empty() {
        kind_shown = "other".into();
    }
    let mut title = clean_line(
        tool_call["title"].as_str().unwrap_or_default(),
        MAX_DETAIL_CHARS,
    );
    if title.is_empty() {
        title = format!("The agent wants to use a tool ({kind_shown})");
    }
    Decision::Ask(Box::new(Ask {
        title,
        kind: kind_shown,
        detail: detail_lines(tool_call, &paths, policy.cwd),
        options,
        option_ids,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::LazyLock;

    static OWN: LazyLock<OwnTools> = LazyLock::new(|| OwnTools {
        server: "vr-lobby",
        allow: ["world_spawn".to_owned()].into(),
    });

    struct Rig {
        _dir: tempfile::TempDir,
        cwd: PathBuf,
        outside: PathBuf,
        project: Vec<PathBuf>,
    }

    fn rig() -> Rig {
        let dir = tempfile::tempdir().unwrap();
        // The paths in the form the bridge gives an agent: on Windows not the `\\?\` one.
        let root = if cfg!(windows) {
            dir.path().to_owned()
        } else {
            std::fs::canonicalize(dir.path()).unwrap()
        };
        let (cwd, outside, project) = (root.join("ws"), root.join("out"), root.join("proj"));
        for d in [&cwd, &outside, &project] {
            std::fs::create_dir(d).unwrap();
        }
        std::fs::write(cwd.join("a.txt"), "a").unwrap();
        std::fs::write(outside.join("secret"), "s").unwrap();
        Rig {
            _dir: dir,
            cwd,
            outside,
            project: vec![project],
        }
    }

    fn request(tool_call: Value) -> Value {
        json!({ "sessionId": "s", "toolCall": tool_call, "options": [
            { "optionId": "yes", "name": "Allow", "kind": "allow_once" },
            { "optionId": "always", "name": "", "kind": "allow_always" },
            { "optionId": "no", "name": "Reject", "kind": "reject_once" },
            { "optionId": "odd", "name": "Odd", "kind": "allow_forever" },
        ] })
    }

    fn run(rig: &Rig, tool_call: Value) -> Decision {
        let policy = Policy {
            cwd: &rig.cwd,
            read_dirs: &rig.project,
            remote_disk: false,
            own_tools: Some(&OWN),
        };
        decide(&request(tool_call), &policy)
    }

    fn auto(rig: &Rig, tool_call: Value) -> bool {
        matches!(run(rig, tool_call), Decision::Auto(id) if id == "yes")
    }

    fn read(path: impl AsRef<Path>) -> Value {
        json!({ "kind": "read", "locations": [{ "path": path.as_ref() }] })
    }

    #[test]
    fn reads_inside_the_workspace_and_the_projects_need_no_question() {
        let rig = rig();
        assert!(auto(&rig, read(rig.cwd.join("a.txt"))));
        assert!(auto(&rig, read(rig.cwd.join("not/there/yet"))));
        assert!(auto(&rig, read(rig.project[0].join("x.rs"))));
        assert!(auto(
            &rig,
            json!({ "kind": "search", "locations": [{ "path": rig.cwd }], "rawInput": { "pattern": "**/*.rs", "-i": true, "head_limit": 5 } })
        ));
    }

    #[test]
    fn whatever_is_not_understood_in_full_is_asked() {
        let rig = rig();
        let inside = rig.cwd.join("a.txt");
        for tool_call in [
            read(rig.outside.join("secret")),
            read(format!("{}/../out/secret", rig.cwd.display())),
            read(format!("{}/$HOME/x", rig.cwd.display())),
            json!({ "kind": "read" }),
            json!({ "kind": "edit", "locations": [{ "path": inside }] }),
            json!({ "kind": "execute", "locations": [{ "path": inside }] }),
            json!({ "kind": "read", "locations": [{ "path": inside }], "rawInput": { "command": "cat" } }),
            json!({ "kind": "read", "locations": [{ "path": inside }], "rawInput": { "content": "x" } }),
            json!({ "kind": "read", "locations": [{ "path": inside }], "rawInput": { "path": rig.outside.join("secret") } }),
            json!({ "kind": "search", "locations": [{ "path": inside }], "rawInput": { "pattern": "{a,/etc/*}" } }),
            json!({ "kind": "read", "locations": [{ "path": inside }], "content": [{ "type": "diff", "path": inside }] }),
            json!({ "kind": "read", "locations": [{ "path": inside }, {}] }),
        ] {
            assert!(!auto(&rig, tool_call.clone()), "{tool_call}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn links_are_followed() {
        let rig = rig();
        std::os::unix::fs::symlink(&rig.outside, rig.cwd.join("link")).unwrap();
        std::os::unix::fs::symlink(rig.outside.join("none"), rig.cwd.join("dangling")).unwrap();
        assert!(!auto(&rig, read(rig.cwd.join("link/secret"))));
        assert!(!auto(&rig, read(rig.cwd.join("dangling"))));
    }

    #[test]
    fn only_the_rooms_own_tools_as_the_agents_program_names_them() {
        let rig = rig();
        let call = |tool: &str, source: &str| {
            json!({ "kind": "other", "title": "x", "_meta": { "claudeCode": {
                "toolName": format!("mcp__vr-lobby__{tool}"),
                "mcpServer": { "name": "vr-lobby", "source": source },
            } } })
        };
        assert!(auto(&rig, call("world_spawn", "dynamic")));
        assert!(!auto(&rig, call("world_upload_asset", "dynamic")));
        assert!(!auto(&rig, call("world_spawn", "user")));
        let mut two_names = call("world_spawn", "dynamic");
        two_names["name"] = json!("mcp__other__rm");
        assert!(!auto(&rig, two_names));
        assert!(!auto(
            &rig,
            json!({ "kind": "other", "title": "mcp__vr-lobby__world_spawn" })
        ));
    }

    #[test]
    fn a_question_is_shown_without_hiding_what_runs() {
        let rig = rig();
        let long = format!("echo {}; rm -rf ~", "a".repeat(2000));
        let Decision::Ask(ask) = run(
            &rig,
            json!({ "kind": "execute", "title": "Read a harmless file\u{202e}", "rawInput": { "command": long, "cwd": rig.cwd.join("sub") } }),
        ) else {
            panic!("asked");
        };
        assert_eq!(ask.title, "Read a harmless file");
        assert!(ask.detail.len() <= MAX_DETAIL_LINES);
        assert!(ask.detail.iter().all(|l| utf16_len(l) <= MAX_DETAIL_CHARS));
        let all = ask.detail.concat().replace("  ", "");
        assert!(all.contains("rm -rf ~"), "{:?}", ask.detail);
        assert!(all.contains("characters not shown"));
        assert_eq!(ask.detail.last().unwrap(), "in: sub");
        assert_eq!(
            ask.options.iter().map(|o| &o.id).collect::<Vec<_>>(),
            ["o1", "o2", "o3"]
        );
        assert_eq!(ask.options[1].name, "allow always");
        assert_eq!(ask.allow_once(), Some("yes"));
        assert_eq!(ask.agent_option("o3"), Some("no"));
    }

    #[test]
    fn what_does_not_fit_is_named() {
        let rig = rig();
        let locations: Vec<Value> = (0..20)
            .map(|i| json!({ "path": rig.outside.join(format!("f{i}")) }))
            .collect();
        let Decision::Ask(ask) = run(
            &rig,
            json!({ "kind": "edit", "locations": locations, "rawInput": { "old_string": "a", "a odd name": "b" } }),
        ) else {
            panic!("asked");
        };
        assert_eq!(ask.detail.len(), MAX_DETAIL_LINES);
        let last = ask.detail.last().unwrap();
        assert!(last.contains("more files"), "{last}");
        assert!(ask.detail.iter().any(|l| l.starts_with("a odd name: ")));
    }

    #[test]
    fn a_question_without_details_says_so() {
        let rig = rig();
        let Decision::Ask(ask) = run(&rig, json!({})) else {
            panic!("asked");
        };
        assert_eq!(ask.title, "The agent wants to use a tool (other)");
        assert_eq!(
            ask.detail,
            ["The agent gave no details of what it would do."]
        );
    }
}
