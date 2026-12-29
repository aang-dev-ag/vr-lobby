//! Writing files of the configuration directory: atomically, for the owner only. The one place
//! that knows how `config.toml` is edited without losing its comments.

use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::Path;

use toml_edit::{ArrayOfTables, DocumentMut, Item, Table, value};

/// Creates `dir` and its parents, for the owner only.
pub fn create_private_dir(dir: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)
}

/// Replaces `file` whole: a reader sees the old or the new, never a part. Mode `0600`.
pub fn write_atomic(file: &Path, contents: &[u8]) -> io::Result<()> {
    let dir = file
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "a file needs a directory"))?;
    create_private_dir(dir)?;
    let mut random = [0u8; 8];
    getrandom::fill(&mut random).map_err(io::Error::other)?;
    let name = file.file_name().unwrap_or_default().to_string_lossy();
    let temp = dir.join(format!(".{name}.{:016x}.tmp", u64::from_le_bytes(random)));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| {
        let mut out = options.open(&temp)?;
        out.write_all(contents)?;
        out.sync_all()?;
        fs::rename(&temp, file)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

fn providers(doc: &mut DocumentMut) -> Result<&mut ArrayOfTables, String> {
    doc.entry("providers")
        .or_insert_with(|| Item::ArrayOfTables(ArrayOfTables::new()))
        .as_array_of_tables_mut()
        .ok_or_else(|| "`providers` must be written as [[providers]] tables".into())
}

fn id_of(table: &Table) -> Option<&str> {
    table.get("id").and_then(Item::as_str)
}

/// A provider to add with `providers add`.
#[derive(Debug, Default)]
pub struct NewProvider<'a> {
    pub id: &'a str,
    pub name: Option<&'a str>,
    pub command: Option<&'a str>,
    pub endpoint: Option<&'a str>,
    pub url: Option<&'a str>,
    pub agent: Option<&'a str>,
    pub secret_ref: Option<&'a str>,
}

pub fn add_provider(text: &str, new: &NewProvider<'_>) -> Result<String, String> {
    let mut doc: DocumentMut = text.parse().map_err(|e| format!("{e}"))?;
    let list = providers(&mut doc)?;
    if list.iter().any(|t| id_of(t) == Some(new.id)) {
        return Err(format!("there is a provider \"{}\" already", new.id));
    }
    let mut table = Table::new();
    table["id"] = value(new.id);
    for (key, v) in [
        ("name", new.name),
        ("command", new.command),
        ("endpoint", new.endpoint),
        ("url", new.url),
        ("agent", new.agent),
        ("secret_ref", new.secret_ref),
    ] {
        if let Some(v) = v {
            table[key] = value(v);
        }
    }
    list.push(table);
    Ok(doc.to_string())
}

pub fn remove_provider(text: &str, id: &str) -> Result<String, String> {
    let mut doc: DocumentMut = text.parse().map_err(|e| format!("{e}"))?;
    let list = providers(&mut doc)?;
    let at = list
        .iter()
        .position(|t| id_of(t) == Some(id))
        .ok_or_else(|| format!("there is no provider \"{id}\""))?;
    list.remove(at);
    if doc.get("default_provider").and_then(Item::as_str) == Some(id) {
        doc.remove("default_provider");
    }
    Ok(doc.to_string())
}

pub fn set_default_provider(text: &str, id: &str) -> Result<String, String> {
    let mut doc: DocumentMut = text.parse().map_err(|e| format!("{e}"))?;
    if !providers(&mut doc)?.iter().any(|t| id_of(t) == Some(id)) {
        return Err(format!("there is no provider \"{id}\""));
    }
    doc["default_provider"] = value(id);
    Ok(doc.to_string())
}

pub fn set_auto_approve(text: &str, on: bool) -> Result<String, String> {
    let mut doc: DocumentMut = text.parse().map_err(|e| format!("{e}"))?;
    doc.entry("node")
        .or_insert_with(|| Item::Table(Table::new()))
        .as_table_like_mut()
        .ok_or("`node` must be a table")?
        .insert("auto_approve", value(on));
    Ok(doc.to_string())
}

/// Sets `key` in the table `[section]`, or takes it out for `None`.
pub fn set_in_section(
    text: &str,
    section: &str,
    key: &str,
    to: Option<toml_edit::Value>,
) -> Result<String, String> {
    let mut doc: DocumentMut = text.parse().map_err(|e| format!("{e}"))?;
    let table = doc
        .entry(section)
        .or_insert_with(|| Item::Table(Table::new()))
        .as_table_like_mut()
        .ok_or_else(|| format!("`{section}` must be a table"))?;
    match to {
        Some(to) => {
            table.insert(key, Item::Value(to));
        }
        None => {
            table.remove(key);
        }
    }
    Ok(doc.to_string())
}

/// Sets whole numbers of the `[[video.sources]]` table of `id`.
pub fn set_video_source(text: &str, id: &str, numbers: &[(&str, i64)]) -> Result<String, String> {
    let mut doc: DocumentMut = text.parse().map_err(|e| format!("{e}"))?;
    let source = doc
        .get_mut("video")
        .and_then(|v| v.get_mut("sources"))
        .and_then(Item::as_array_of_tables_mut)
        .and_then(|list| list.iter_mut().find(|t| id_of(t) == Some(id)))
        .ok_or_else(|| format!("there is no [[video.sources]] \"{id}\""))?;
    for (key, number) in numbers {
        source[*key] = value(*number);
    }
    Ok(doc.to_string())
}

fn offers<'a>(doc: &'a mut DocumentMut, kind: &str) -> Result<&'a mut ArrayOfTables, String> {
    let wrong = || format!("offers must be written as [[offers.{kind}]] tables");
    doc.entry("offers")
        .or_insert_with(|| {
            let mut table = Table::new();
            table.set_implicit(true);
            Item::Table(table)
        })
        .as_table_mut()
        .ok_or_else(wrong)?
        .entry(kind)
        .or_insert_with(|| Item::ArrayOfTables(ArrayOfTables::new()))
        .as_array_of_tables_mut()
        .ok_or_else(wrong)
}

/// Adds a `[[offers.<kind>]]` table of these strings.
pub fn add_offer(text: &str, kind: &str, fields: &[(&str, &str)]) -> Result<String, String> {
    let mut doc: DocumentMut = text.parse().map_err(|e| format!("{e}"))?;
    let mut table = Table::new();
    for (key, v) in fields {
        table[*key] = value(*v);
    }
    offers(&mut doc, kind)?.push(table);
    Ok(doc.to_string())
}

/// Takes out the `[[offers.<kind>]]` tables that `gone` picks.
pub fn remove_offers(
    text: &str,
    kind: &str,
    gone: impl Fn(&Table) -> bool,
) -> Result<String, String> {
    let mut doc: DocumentMut = text.parse().map_err(|e| format!("{e}"))?;
    offers(&mut doc, kind)?.retain(|table| !gone(table));
    Ok(doc.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn editing_providers_keeps_the_comments() {
        let text = "# mine\nschema_version = 1\n\n[[providers]]\nid = \"a\" # the first\ncommand = \"claude\"\n";
        let added = add_provider(
            text,
            &NewProvider {
                id: "b",
                command: Some("codex"),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(
            added.contains("# mine")
                && added.contains("# the first")
                && added.contains("id = \"b\"")
        );
        let default = set_default_provider(&added, "b").unwrap();
        assert!(default.contains("default_provider = \"b\""));
        let removed = remove_provider(&default, "b").unwrap();
        assert!(
            !removed.contains("codex") && !removed.contains("default_provider"),
            "{removed}"
        );
        assert!(
            add_provider(
                text,
                &NewProvider {
                    id: "a",
                    ..Default::default()
                }
            )
            .is_err()
        );
    }

    #[test]
    fn writes_whole_files_for_the_owner() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("sub/x");
        write_atomic(&file, b"one").unwrap();
        write_atomic(&file, b"two").unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), b"two");
        assert_eq!(
            std::fs::read_dir(file.parent().unwrap()).unwrap().count(),
            1
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&file).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }
}
