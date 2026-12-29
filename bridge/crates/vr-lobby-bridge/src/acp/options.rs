//! The model and the effort (thought level) of a session, as the agent offers them: the
//! `configOptions` of categories `model` and `thought_level` (and the usual ids without one), and
//! the older `models` (`currentModelId`, `availableModels`).

use serde_json::Value;
use vr_lobby_bridge_proto::v2_page::{ConfigChoice, ConfigKind, ConfigSelector};

use super::modes::plain;
use crate::text::clean_line;

pub const MAX_MODEL_OPTIONS: usize = 256;
pub const MAX_EFFORT_OPTIONS: usize = 16;
const MAX_ID_CHARS: usize = 160;
const MAX_NAME_CHARS: usize = 80;

const EFFORT_IDS: [&str; 5] = [
    "effort",
    "thoughtlevel",
    "thinking",
    "thinkinglevel",
    "reasoningeffort",
];

/// One selector of the open session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OptionSelector {
    /// `None` for the older `models`, which has no config option.
    pub config_id: Option<String>,
    pub current: String,
    pub available: Vec<ConfigChoice>,
}

impl OptionSelector {
    pub fn offers(&self, value: &str) -> bool {
        self.available.iter().any(|o| o.value == value)
    }
}

fn id(value: &Value) -> Option<&str> {
    value
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= MAX_ID_CHARS)
}

fn choices(list: &Value, key: &str, max: usize, out: &mut Vec<ConfigChoice>) {
    for item in list.as_array().into_iter().flatten() {
        if out.len() >= max {
            break;
        }
        // Config options may come in groups.
        if key == "value" && item["options"].is_array() {
            choices(&item["options"], key, max, out);
            continue;
        }
        let Some(value) = id(&item[key]) else {
            continue;
        };
        if out.iter().any(|o| o.value == value) {
            continue;
        }
        let mut name = clean_line(item["name"].as_str().unwrap_or_default(), MAX_NAME_CHARS);
        if name.is_empty() {
            name = clean_line(value, MAX_NAME_CHARS);
        }
        out.push(ConfigChoice {
            value: value.to_owned(),
            name,
        });
    }
}

fn selector(option: &Value, max: usize) -> Option<OptionSelector> {
    let mut available = Vec::new();
    choices(&option["options"], "value", max, &mut available);
    Some(OptionSelector {
        config_id: Some(id(&option["id"])?.to_owned()),
        current: id(&option["currentValue"])?.to_owned(),
        available,
    })
}

#[derive(Debug, Default)]
pub struct SessionOptions {
    model: Option<OptionSelector>,
    effort: Option<OptionSelector>,
}

impl SessionOptions {
    pub fn clear(&mut self) {
        *self = Self::default();
    }

    /// Takes in an answer to `session/new`, `session/load` or `session/set_config_option`, or an
    /// update: whatever of it is about model and effort. Gives whether something changed.
    pub fn absorb(&mut self, said: &Value) -> bool {
        let before = (self.model.clone(), self.effort.clone());
        if let Some(options) = said["configOptions"].as_array() {
            let (mut model, mut effort) = (None, None);
            for option in options {
                if option.get("type").is_some_and(|t| t != "select") {
                    continue;
                }
                let category = option["category"].as_str().unwrap_or_default();
                let named = plain(option["id"].as_str().unwrap_or_default());
                if model.is_none()
                    && (category == "model" || (category.is_empty() && named == "model"))
                {
                    model = selector(option, MAX_MODEL_OPTIONS);
                } else if effort.is_none()
                    && (category == "thought_level"
                        || (category.is_empty() && EFFORT_IDS.contains(&named.as_str())))
                {
                    effort = selector(option, MAX_EFFORT_OPTIONS);
                }
            }
            // `configOptions` is always the full set; a model known only from `models` stays.
            if model.is_some() || self.model.as_ref().is_some_and(|m| m.config_id.is_some()) {
                self.model = model;
            }
            self.effort = effort;
        }
        if self.model.as_ref().is_none_or(|m| m.config_id.is_none())
            && let Some(current) = id(&said["models"]["currentModelId"])
        {
            let mut available = Vec::new();
            choices(
                &said["models"]["availableModels"],
                "modelId",
                MAX_MODEL_OPTIONS,
                &mut available,
            );
            self.model = Some(OptionSelector {
                config_id: None,
                current: current.to_owned(),
                available,
            });
        }
        before != (self.model.clone(), self.effort.clone())
    }

    pub fn selector(&self, kind: ConfigKind) -> Option<&OptionSelector> {
        match kind {
            ConfigKind::Model => self.model.as_ref(),
            ConfigKind::Effort => self.effort.as_ref(),
        }
    }

    /// The older `models` has no answer that says what is set now.
    pub fn set_legacy_model(&mut self, value: &str) {
        if let Some(model) = self.model.as_mut().filter(|m| m.config_id.is_none()) {
            value.clone_into(&mut model.current);
        }
    }

    /// For `acp.agent`. `filter` restricts and orders the models offered; the current one stays.
    pub fn view(&self, kind: ConfigKind, filter: &[String]) -> Option<ConfigSelector> {
        let selector = self.selector(kind)?;
        if selector.available.is_empty() {
            return None;
        }
        let mut options = selector.available.clone();
        if kind == ConfigKind::Model && !filter.is_empty() {
            let mut wanted: Vec<ConfigChoice> = Vec::new();
            for value in filter {
                if let Some(hit) = selector.available.iter().find(|o| &o.value == value)
                    && !wanted.contains(hit)
                {
                    wanted.push(hit.clone());
                }
            }
            if !wanted.iter().any(|o| o.value == selector.current) {
                let active = selector
                    .available
                    .iter()
                    .find(|o| o.value == selector.current)
                    .cloned()
                    .unwrap_or_else(|| ConfigChoice {
                        value: selector.current.clone(),
                        name: clean_line(&selector.current, MAX_NAME_CHARS),
                    });
                wanted.insert(0, active);
            }
            options = wanted;
        }
        Some(ConfigSelector {
            current: selector.current.clone(),
            options,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn option(id: &str, category: Value, current: &str, values: &[&str]) -> Value {
        let options: Vec<Value> = values.iter().map(|v| json!({ "value": v })).collect();
        let mut out =
            json!({ "type": "select", "id": id, "currentValue": current, "options": options });
        if !category.is_null() {
            out["category"] = category;
        }
        out
    }

    #[test]
    fn config_options_win_over_the_older_models() {
        let mut options = SessionOptions::default();
        assert!(options.absorb(&json!({
            "models": { "currentModelId": "a", "availableModels": [{ "modelId": "a", "name": "A" }, { "modelId": "b" }] },
        })));
        options.set_legacy_model("b");
        assert_eq!(options.view(ConfigKind::Model, &[]).unwrap().current, "b");
        // An effort alone does not take the model away.
        options.absorb(
            &json!({ "configOptions": [option("thinking", Value::Null, "low", &["low", "high"])] }),
        );
        assert_eq!(
            options.view(ConfigKind::Effort, &[]).unwrap().current,
            "low"
        );
        assert_eq!(options.selector(ConfigKind::Model).unwrap().config_id, None);

        options.absorb(
            &json!({ "configOptions": [option("m", json!("model"), "x", &["x", "y", "z"])] }),
        );
        assert_eq!(options.selector(ConfigKind::Effort), None);
        let view = options
            .view(ConfigKind::Model, &["z".into(), "gone".into()])
            .unwrap();
        let values: Vec<_> = view.options.iter().map(|o| o.value.as_str()).collect();
        assert_eq!(values, ["x", "z"]);
        // And once it was a config option, an empty set takes it away.
        options.absorb(&json!({ "configOptions": [] }));
        assert_eq!(options.view(ConfigKind::Model, &[]), None);
    }
}
