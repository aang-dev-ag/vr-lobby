//! `overrides/` in the config directory: the owner's own versions of what is otherwise compiled
//! into the bridge, so that changing it needs no rebuild.
//!
//! ```text
//! overrides/
//!   prompt.md     what a hosted agent is told first, after its opening sentence
//!   guide.md      the panel guide (`ui_get_guide`)
//!   recipes/      `<name>.md` replaces a recipe or adds one; `README.md` replaces the list
//!   tools.toml    tool descriptions, server instructions, and which tools ask first
//!   agents.json   the agent catalog, merged by name ([`crate::acp::catalog`])
//! ```
//!
//! Each is read when it is needed, so a change takes effect with the next conversation or call.
//! The folder is the owner's: it is outside the hosted agent's workspace, as it says among other
//! things what the agent may do without asking.

use std::collections::{BTreeSet, HashMap};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde::Deserialize;

pub const DIR: &str = "overrides";
pub const AGENTS_FILE: &str = "agents.json";
const PROMPT_FILE: &str = "prompt.md";
const GUIDE_FILE: &str = "guide.md";
const TOOLS_FILE: &str = "tools.toml";
const RECIPES_DIR: &str = "recipes";
const INDEX_NAME: &str = "README";
const MAX_BYTES: u64 = 256 * 1024;

#[derive(Debug, Default, Clone, PartialEq, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct InstructionOverrides {
    pub pulling: Option<String>,
    pub hosted: Option<String>,
}

/// `tools.toml`.
#[derive(Debug, Default, Clone, PartialEq, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ToolOverrides {
    pub instructions: InstructionOverrides,
    /// Tool name to the description an agent reads.
    pub descriptions: HashMap<String, String>,
    /// Room tools the hosted agent must ask before using.
    pub ask: Vec<String>,
    /// Room tools it may use without asking, beside the built-in ones.
    pub unasked: Vec<String>,
}

#[derive(Debug, Default)]
pub struct Files {
    /// Without it there is only what is built in.
    dir: OnceLock<PathBuf>,
}

/// The file's text; `None` when there is no such file.
pub fn read(file: &Path) -> Result<Option<String>, String> {
    let opened = match std::fs::File::open(file) {
        Ok(opened) => opened,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("cannot be read: {e}")),
    };
    let mut text = String::new();
    opened
        .take(MAX_BYTES + 1)
        .read_to_string(&mut text)
        .map_err(|e| format!("cannot be read: {e}"))?;
    if text.len() as u64 > MAX_BYTES {
        return Err(format!("is larger than {MAX_BYTES} bytes"));
    }
    // Windows editors put a byte order mark first.
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    if text.trim().is_empty() {
        return Err("is empty".into());
    }
    Ok(Some(text.to_owned()))
}

fn parse_tools(text: &str) -> Result<ToolOverrides, String> {
    // The message alone: the full form quotes the line.
    toml::from_str(text).map_err(|e| e.message().to_owned())
}

/// Lower-case letters, digits and `-`, as `ui_get_recipe` takes a name.
fn is_recipe_name(name: &str) -> bool {
    (1..=48).contains(&name.len())
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

impl Files {
    pub fn keep_in(&self, dir: PathBuf) {
        let _ = self.dir.set(dir);
    }

    /// A file that cannot be used is reported and left out, so that the built-in text is used.
    fn text(&self, name: &str) -> Option<String> {
        let file = self.dir.get()?.join(name);
        read(&file).unwrap_or_else(|why| {
            tracing::warn!("{} {why}; the built-in one is used", file.display());
            None
        })
    }

    pub fn prompt(&self) -> Option<String> {
        self.text(PROMPT_FILE)
    }

    /// The guide, which also names the recipes the owner added: an agent that reads it need not
    /// ask for the list, and would not learn of them otherwise.
    pub fn guide(&self, built_in: &str, recipes: &[(&str, &str)]) -> String {
        let guide = self.text(GUIDE_FILE).unwrap_or_else(|| built_in.to_owned());
        self.with_added(guide, recipes)
    }

    /// `text` with the recipes the owner added named below it, each with its heading.
    fn with_added(&self, text: String, recipes: &[(&str, &str)]) -> String {
        let added: Vec<String> = self
            .own_recipes()
            .into_iter()
            .filter(|n| !recipes.iter().any(|(b, _)| b == n))
            .map(|name| {
                let recipe = self.text(&format!("{RECIPES_DIR}/{name}.md"));
                let heading = recipe
                    .as_deref()
                    .and_then(|r| r.lines().next()?.strip_prefix('#'));
                match heading {
                    Some(h) => format!("- `{name}`: {}", h.trim_start_matches('#').trim()),
                    None => format!("- `{name}`"),
                }
            })
            .collect();
        if added.is_empty() {
            return text;
        }
        format!(
            "{text}\n## Your player's own recipes\n\nRead one with `ui_get_recipe`.\n\n{}\n",
            added.join("\n")
        )
    }

    /// The names of the recipes added or replaced.
    fn own_recipes(&self) -> BTreeSet<String> {
        let Some(dir) = self.dir.get() else {
            return BTreeSet::new();
        };
        std::fs::read_dir(dir.join(RECIPES_DIR))
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| e.file_name().into_string().ok())
            .filter_map(|n| n.strip_suffix(".md").map(str::to_owned))
            .filter(|n| is_recipe_name(n))
            .collect()
    }

    pub fn recipe(&self, name: &str, built_in: &[(&str, &str)]) -> Result<String, Vec<String>> {
        let own = is_recipe_name(name)
            .then(|| self.text(&format!("{RECIPES_DIR}/{name}.md")))
            .flatten();
        own.or_else(|| {
            let found = built_in.iter().find(|(n, _)| *n == name);
            found.map(|(_, text)| (*text).to_owned())
        })
        .ok_or_else(|| {
            let mut names: Vec<String> = built_in.iter().map(|(n, _)| (*n).to_owned()).collect();
            let own = self.own_recipes();
            names.extend(
                own.into_iter()
                    .filter(|n| !built_in.iter().any(|(b, _)| b == n)),
            );
            names
        })
    }

    /// The list of recipes, with those the owner added named below it.
    pub fn recipe_index(&self, built_in: &str, recipes: &[(&str, &str)]) -> String {
        if let Some(own) = self.text(&format!("{RECIPES_DIR}/{INDEX_NAME}.md")) {
            return own;
        }
        self.with_added(built_in.to_owned(), recipes)
    }

    /// `Err`: there is a `tools.toml` and it cannot be used.
    fn try_tools(&self) -> Result<ToolOverrides, String> {
        let Some(dir) = self.dir.get() else {
            return Ok(ToolOverrides::default());
        };
        match read(&dir.join(TOOLS_FILE))? {
            Some(text) => parse_tools(&text),
            None => Ok(ToolOverrides::default()),
        }
    }

    pub fn tools(&self) -> ToolOverrides {
        self.try_tools().unwrap_or_else(|why| {
            tracing::warn!("{DIR}/{TOOLS_FILE} {why}; the built-in texts are used");
            ToolOverrides::default()
        })
    }

    /// The room tools the hosted agent uses without asking. With a `tools.toml` that cannot be
    /// used there are none: it may have said to ask about one of them.
    pub fn unasked(&self, built_in: &[&str]) -> Vec<String> {
        match self.try_tools() {
            Ok(tools) => built_in
                .iter()
                .map(|n| (*n).to_owned())
                .chain(tools.unasked)
                .filter(|n| !tools.ask.contains(n))
                .collect(),
            Err(why) => {
                tracing::warn!(
                    "{DIR}/{TOOLS_FILE} {why}; the agent asks before each of the room's tools until it is fixed"
                );
                Vec::new()
            }
        }
    }
}

/// For `config check`: the override files in use, and what is wrong with any of them.
pub fn check(dir: &Path, known_tool: impl Fn(&str) -> bool) -> (Vec<String>, Vec<String>) {
    let (mut used, mut wrong) = (Vec::new(), Vec::new());
    let mut names: Vec<String> = [PROMPT_FILE, GUIDE_FILE, TOOLS_FILE, AGENTS_FILE]
        .map(str::to_owned)
        .into();
    let recipes = std::fs::read_dir(dir.join(RECIPES_DIR));
    names.extend(
        recipes
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| e.file_name().into_string().ok())
            .map(|n| format!("{RECIPES_DIR}/{n}")),
    );
    names.sort_unstable();
    for name in names {
        let shown = format!("{DIR}/{name}");
        let text = match read(&dir.join(&name)) {
            Ok(Some(text)) => text,
            Ok(None) => continue,
            Err(why) => {
                wrong.push(format!("{shown} {why}"));
                continue;
            }
        };
        let problem = match name.as_str() {
            TOOLS_FILE => match parse_tools(&text) {
                Ok(tools) => tools
                    .descriptions
                    .keys()
                    .chain(&tools.ask)
                    .chain(&tools.unasked)
                    .find(|n| !known_tool(n))
                    .map(|n| format!("there is no tool \"{n}\"")),
                Err(why) => Some(why),
            },
            AGENTS_FILE => crate::acp::catalog::merged(&text).err(),
            PROMPT_FILE if text.contains(crate::hosted::FIRST_PROMPT_END) => Some(format!(
                "may not contain \"{}\"",
                crate::hosted::FIRST_PROMPT_END
            )),
            _ => match name.strip_prefix(&format!("{RECIPES_DIR}/")) {
                Some(file) => (!file
                    .strip_suffix(".md")
                    .is_some_and(|n| n == INDEX_NAME || is_recipe_name(n)))
                .then(|| "is not read: a recipe is <name>.md, of a-z, 0-9 and -".to_owned()),
                None => None,
            },
        };
        match problem {
            Some(why) => wrong.push(format!("{shown}: {why}")),
            None => used.push(shown),
        }
    }
    (used, wrong)
}

#[cfg(test)]
mod tests {
    use super::*;

    const RECIPES: [(&str, &str); 1] = [("counter", "built in")];

    fn files(with: &[(&str, &str)]) -> (tempfile::TempDir, Files) {
        let dir = tempfile::tempdir().unwrap();
        for (name, text) in with {
            let file = dir.path().join(name);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, text).unwrap();
        }
        let files = Files::default();
        files.keep_in(dir.path().to_owned());
        (dir, files)
    }

    #[test]
    fn without_files_everything_is_as_built_in() {
        for files in [Files::default(), files(&[]).1] {
            assert_eq!(files.prompt(), None);
            assert_eq!(files.guide("g", &RECIPES), "g");
            assert_eq!(files.recipe("counter", &RECIPES).unwrap(), "built in");
            assert_eq!(files.recipe_index("list", &RECIPES), "list");
            assert_eq!(files.unasked(&["a"]), ["a"]);
        }
    }

    #[test]
    fn files_replace_and_add_and_are_read_each_time() {
        let (dir, files) = files(&[
            ("guide.md", "\u{feff}mine"),
            ("recipes/counter.md", "my counter"),
            ("recipes/clock.md", "# A clock\nmy clock"),
            ("tools.toml", "ask = [\"a\"]\nunasked = [\"c\"]\n"),
        ]);
        let added = "- `clock`: A clock\n";
        let guide = files.guide("g", &RECIPES);
        assert!(
            guide.starts_with("mine\n") && guide.ends_with(added),
            "{guide}"
        );
        assert_eq!(files.recipe("counter", &RECIPES).unwrap(), "my counter");
        assert!(
            files
                .recipe("clock", &RECIPES)
                .unwrap()
                .ends_with("my clock")
        );
        assert_eq!(
            files.recipe("../guide", &RECIPES).unwrap_err(),
            ["counter", "clock"]
        );
        assert!(files.recipe_index("list", &RECIPES).ends_with(added));
        assert_eq!(files.unasked(&["a", "b"]), ["b", "c"]);
        std::fs::write(dir.path().join("guide.md"), "  \n").unwrap();
        assert!(
            files.guide("g", &RECIPES).starts_with("g\n"),
            "an empty file is left out"
        );
    }

    #[test]
    fn a_broken_tools_file_makes_the_agent_ask() {
        let (dir, files) = files(&[("tools.toml", "ask = \"a\"")]);
        assert!(files.unasked(&["a", "b"]).is_empty());
        assert_eq!(files.tools(), ToolOverrides::default());
        let (used, wrong) = check(dir.path(), |_| true);
        assert!(used.is_empty() && wrong[0].starts_with("overrides/tools.toml:"));
    }

    #[test]
    fn check_names_what_is_wrong() {
        let (dir, _) = files(&[
            ("guide.md", "fine"),
            ("tools.toml", "ask = [\"nothing\"]"),
            ("recipes/No Good.md", "x"),
        ]);
        let (used, wrong) = check(dir.path(), |_| false);
        assert_eq!(used, ["overrides/guide.md"]);
        assert_eq!(wrong.len(), 2, "{wrong:?}");
    }
}
