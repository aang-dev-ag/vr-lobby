//! The host side of a panel (`protocol/agent-ui.md` §4, §5): the state store, the timers and what
//! a press does.
//!
//! State is a flat map of scalars. A running timer is kept as its deadline (UTC milliseconds), so
//! it goes on while no page is connected and across a restart; its `remaining` is derived from the
//! clock. The page sends only the id of a control: [`UiRuntime::dispatch`] looks it up in the
//! actions of the current document and runs what it declares. A refusal is an answer, and it is
//! remembered for `ui_get_panel`.
//!
//! No I/O and no clock of its own: the caller says what time it is, writes [`UiRuntime::saved`]
//! when [`UiRuntime::take_dirty`] says so, and carries out the [`Effect`] a press asks for.

use std::collections::VecDeque;
use std::time::Duration;

use indexmap::{IndexMap, IndexSet};
use serde::Serialize;
use serde_json::{Map, Value, json};
use vr_lobby_agent_ui::{
    Control, TIMER_FIELDS, WORLD_OPS, canonical, is_id, is_state_key, is_timer_key, limits,
    sanitize_text, utf16_len, utf16_prefix,
};

pub const PROMPT_INTERVAL_MS: i64 = 2000;
pub const TICK_FLOOR_MS: i64 = 250;
pub const MAX_REFUSALS: usize = 20;
/// A page that sends more presses than this in a second is refused: nobody presses that fast.
pub const MAX_INPUTS_PER_SECOND: usize = 20;
/// `world.invoke` actions waiting for the page's answer.
pub const MAX_INVOKES_IN_FLIGHT: usize = 8;

pub type State = IndexMap<String, Value>;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Refusal {
    pub at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub widget: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    pub message: String,
}

/// Which control an effect came from, for the note when it fails.
#[derive(Debug, Clone, PartialEq)]
pub struct Origin {
    pub widget: String,
    pub node: String,
    pub kind: &'static str,
}

/// What a press asks of the world outside the runtime.
#[derive(Debug, Clone, PartialEq)]
pub enum Effect {
    Prompt(String),
    Invoke { op: String, args: Value },
    Cancel,
}

#[derive(Debug, PartialEq)]
pub struct Dispatch {
    pub result: Result<(), String>,
    /// The state changed and the page is to be told, before the effect is carried out.
    pub changed: bool,
    pub effect: Option<(Effect, Origin)>,
}

#[derive(Default)]
pub struct UiRuntime {
    state: State,
    /// Every timer that was ever started or reset; with a deadline while it runs.
    timers: IndexMap<String, Option<i64>>,
    /// What the current panel uses.
    declared_keys: IndexSet<String>,
    declared_timers: IndexSet<String>,
    refusals: VecDeque<Refusal>,
    input_times: VecDeque<i64>,
    last_prompt: Option<i64>,
    invokes: usize,
    dirty: bool,
}

fn is_scalar(value: &Value) -> bool {
    matches!(value, Value::String(_) | Value::Bool(_) | Value::Number(_))
}

fn truthy(value: Option<&Value>) -> bool {
    match value {
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64() != Some(0.0),
        Some(Value::String(s)) => !s.is_empty(),
        _ => false,
    }
}

/// Whole seconds, if `value` is a sensible count of them.
fn whole_seconds(value: Option<&Value>) -> Option<i64> {
    let x = value?.as_f64()?;
    (x.is_finite() && x >= 0.0).then(|| (x.ceil() as i64).min(limits::TIMER_SECONDS))
}

fn number(x: f64) -> Value {
    canonical(&json!(x))
}

/// Seconds left until `deadline`, rounded up.
fn seconds_left(deadline: i64, now: i64) -> i64 {
    (deadline - now).div_euclid(1000) + i64::from((deadline - now).rem_euclid(1000) > 0)
}

fn state_bytes(state: &State) -> usize {
    serde_json::to_string(state).map_or(usize::MAX, |s| s.len())
}

impl UiRuntime {
    /// What an earlier run left, as [`UiRuntime::saved`] wrote it. `None` for anything else.
    pub fn load(saved: &Value, now: i64) -> Option<Self> {
        let state = saved.get("state")?.as_object()?;
        let mut runtime = Self::default();
        for (key, value) in state {
            if runtime.state.len() >= limits::STATE_KEYS {
                break;
            }
            if !is_state_key(key) || !is_scalar(value) {
                continue;
            }
            let value = match value {
                Value::String(s) => Value::from(utf16_prefix(
                    &sanitize_text(s, false),
                    limits::STATE_STRING_CHARS,
                )),
                other => other.clone(),
            };
            runtime.state.insert(key.clone(), value);
        }
        while !runtime.state.is_empty() && state_bytes(&runtime.state) > limits::STATE_BYTES {
            runtime.state.pop();
        }
        if let Some(timers) = saved.get("timers").and_then(Value::as_object) {
            let latest = now + limits::TIMER_SECONDS * 1000;
            for (key, timer) in timers {
                if runtime.timers.len() >= limits::TIMERS {
                    break;
                }
                if !is_timer_key(key) {
                    continue;
                }
                let deadline = timer.get("deadline").and_then(Value::as_i64);
                runtime
                    .timers
                    .insert(key.clone(), deadline.map(|d| d.min(latest)));
            }
        }
        for (key, deadline) in &runtime.timers {
            let running = format!("{key}.running");
            if deadline.is_some() || runtime.state.get(&running) == Some(&Value::Bool(true)) {
                runtime
                    .state
                    .insert(running, Value::Bool(deadline.is_some()));
            }
        }
        runtime.advance(now);
        // What the clock alone changed needs no write: it is derived from the deadlines again.
        runtime.dirty = false;
        Some(runtime)
    }

    pub fn saved(&self) -> Value {
        let timers: Map<String, Value> = self
            .timers
            .iter()
            .map(|(key, deadline)| (key.clone(), json!({ "deadline": deadline })))
            .collect();
        json!({ "version": 1, "state": self.state, "timers": timers })
    }

    /// Whether something changed that has to be written.
    pub fn take_dirty(&mut self) -> bool {
        std::mem::take(&mut self.dirty)
    }

    pub fn state(&self) -> &State {
        &self.state
    }

    pub fn refused(&self) -> impl Iterator<Item = &Refusal> {
        self.refusals.iter()
    }

    fn note(&mut self, refusal: Refusal) {
        self.refusals.push_back(refusal);
        while self.refusals.len() > MAX_REFUSALS {
            self.refusals.pop_front();
        }
    }

    /// The timer that owns `key`, if one does.
    fn owner<'k>(&self, key: &'k str) -> Option<&'k str> {
        let (owner, field) = key.rsplit_once('.')?;
        (TIMER_FIELDS.contains(&field)
            && (self.timers.contains_key(owner) || self.declared_timers.contains(owner)))
        .then_some(owner)
    }

    /// Drops what the current panel does not use. True when that made room.
    fn evict(&mut self) -> bool {
        let mut removed = false;
        let unused: Vec<String> = self
            .timers
            .iter()
            .filter(|(key, deadline)| deadline.is_none() && !self.declared_timers.contains(*key))
            .map(|(key, _)| key.clone())
            .collect();
        for key in unused {
            self.timers.shift_remove(&key);
            for field in TIMER_FIELDS {
                self.state.shift_remove(&format!("{key}.{field}"));
            }
            removed = true;
        }
        let stale: Vec<String> = self
            .state
            .keys()
            .filter(|key| !self.declared_keys.contains(*key) && self.owner(key).is_none())
            .cloned()
            .collect();
        for key in stale {
            self.state.shift_remove(&key);
            removed = true;
        }
        self.dirty |= removed;
        removed
    }

    /// Sets all of `entries` or none of them. `Ok(true)` when the state changed.
    fn apply(&mut self, entries: &[(String, Value)]) -> Result<bool, String> {
        for attempt in 0..2 {
            let before = self.state.clone();
            for (key, value) in entries {
                self.state.insert(key.clone(), value.clone());
            }
            let error = if self.state.len() > limits::STATE_KEYS {
                format!(
                    "the state is full: it holds at most {} keys",
                    limits::STATE_KEYS
                )
            } else if state_bytes(&self.state) > limits::STATE_BYTES {
                format!(
                    "the state is full: as JSON it may be at most {} bytes",
                    limits::STATE_BYTES
                )
            } else {
                let changed = entries.iter().any(|(k, v)| before.get(k) != Some(v));
                self.dirty |= changed;
                return Ok(changed);
            };
            self.state = before;
            if attempt == 1 || !self.evict() {
                return Err(error);
            }
        }
        Err("the state is full".into())
    }

    fn set_timer(
        &mut self,
        key: &str,
        running: bool,
        remaining: i64,
        total: i64,
    ) -> Result<bool, String> {
        self.apply(&[
            (format!("{key}.running"), running.into()),
            (format!("{key}.remaining"), remaining.into()),
            (format!("{key}.total"), total.into()),
            (format!("{key}.done"), false.into()),
        ])
    }

    fn ensure_timer(&mut self, key: &str) -> Result<(), String> {
        if self.timers.contains_key(key) {
            return Ok(());
        }
        if self.timers.len() >= limits::TIMERS {
            self.evict();
        }
        if self.timers.len() >= limits::TIMERS {
            return Err(format!(
                "there are {} timers already, the most allowed; reuse one of their keys",
                limits::TIMERS
            ));
        }
        self.timers.insert(key.to_owned(), None);
        self.dirty = true;
        Ok(())
    }

    fn finish_timer(&mut self, key: &str) {
        if let Some(deadline) = self.timers.get_mut(key) {
            *deadline = None;
        }
        // Three keys that are there already: there is room.
        let _ = self.apply(&[
            (format!("{key}.running"), false.into()),
            (format!("{key}.remaining"), 0.into()),
            (format!("{key}.done"), true.into()),
        ]);
        self.dirty = true;
    }

    /// Brings every running timer up to the clock. True when the state changed.
    pub fn advance(&mut self, now: i64) -> bool {
        let running: Vec<(String, i64)> = self
            .timers
            .iter()
            .filter_map(|(key, deadline)| Some((key.clone(), (*deadline)?)))
            .collect();
        let mut changed = false;
        for (key, deadline) in running {
            let left = seconds_left(deadline, now);
            let remaining = format!("{key}.remaining");
            if left <= 0 {
                self.finish_timer(&key);
                changed = true;
            } else if self.state.get(&remaining).and_then(Value::as_i64) != Some(left) {
                self.state.insert(remaining, left.into());
                changed = true;
            }
        }
        changed
    }

    /// How long until the next `remaining` changes; `None` when no timer runs.
    pub fn next_tick(&self, now: i64) -> Option<Duration> {
        self.timers
            .values()
            .flatten()
            .map(|deadline| {
                let ms = deadline - now;
                if ms <= 0 {
                    0
                } else if ms % 1000 == 0 {
                    1000
                } else {
                    ms % 1000
                }
            })
            .min()
            .map(|ms| Duration::from_millis(ms.max(TICK_FLOOR_MS) as u64))
    }

    /// Sets each key that has no value yet, and notes which keys and timers the panel uses: when
    /// the state is full, what no panel uses makes room. True when the state changed.
    pub fn apply_defaults(
        &mut self,
        defaults: &IndexMap<String, Value>,
        keys: &IndexSet<String>,
        timers: &IndexSet<String>,
        now: i64,
    ) -> bool {
        self.declared_keys = keys.clone();
        self.declared_timers = timers.clone();
        let mut changed = false;
        for (key, value) in defaults {
            if !is_state_key(key) || !is_scalar(value) || self.state.contains_key(key) {
                continue;
            }
            let too_long = value
                .as_str()
                .is_some_and(|s| utf16_len(s) > limits::STATE_STRING_CHARS);
            let owner = self.owner(key).map(str::to_owned);
            let timer_default = (key.ends_with(".total") || key.ends_with(".remaining"))
                && value.as_f64().is_some_and(|x| {
                    x.fract() == 0.0 && (0.0..=limits::TIMER_SECONDS as f64).contains(&x)
                });
            let outcome = if too_long {
                Err(format!(
                    "the text is longer than {} characters",
                    limits::STATE_STRING_CHARS
                ))
            } else if let Some(owner) = owner.filter(|_| !timer_default) {
                Err(format!(
                    "it belongs to the timer \"{owner}\"; only its total and remaining can have a default, a whole number of seconds from 0 to {}",
                    limits::TIMER_SECONDS
                ))
            } else {
                self.apply(&[(key.clone(), value.clone())])
            };
            match outcome {
                Ok(set) => changed |= set,
                Err(error) => {
                    let message = format!("the default for \"{key}\" was not set: {error}");
                    if !self.refusals.iter().any(|r| r.message == message) {
                        self.note(Refusal {
                            at_ms: now,
                            widget: None,
                            node: None,
                            kind: None,
                            message,
                        });
                    }
                }
            }
        }
        changed
    }

    /// Runs an action. `Ok(changed)`, with the effect to carry out when there is one.
    fn run(&mut self, action: &Value, now: i64) -> Result<(bool, Option<Effect>), String> {
        let kind = action["kind"].as_str().unwrap_or_default();
        let key = action["key"].as_str();
        let done = |changed| Ok((changed, None));
        match kind {
            "timer.start" => {
                let key = key
                    .filter(|k| is_timer_key(k))
                    .ok_or("the action has no valid timer key")?;
                self.ensure_timer(key)?;
                if self.timers[key].is_some() {
                    return done(false);
                }
                let mut left = whole_seconds(self.state.get(&format!("{key}.remaining")));
                let mut total = whole_seconds(self.state.get(&format!("{key}.total")));
                match whole_seconds(action.get("seconds")).filter(|&s| s > 0) {
                    Some(seconds) if left.is_none_or(|l| l <= 0) => {
                        total = Some(seconds);
                        left = Some(seconds);
                    }
                    _ => {
                        if left.is_none() {
                            left = total.filter(|&t| t > 0);
                        }
                    }
                }
                let left = left.filter(|&l| l > 0).ok_or_else(|| {
                    format!("timer \"{key}\" has nothing to run: it is at zero or was never set; give timer.start \"seconds\", or reset it first")
                })?;
                let total = total.filter(|&t| t >= left).unwrap_or(left);
                self.set_timer(key, true, left, total)?;
                self.timers.insert(key.to_owned(), Some(now + left * 1000));
                self.dirty = true;
                done(true)
            }
            "timer.pause" => {
                let key = key
                    .filter(|k| is_timer_key(k))
                    .ok_or("the action has no valid timer key")?;
                let Some(Some(deadline)) = self.timers.get(key).copied() else {
                    return done(false);
                };
                let left = seconds_left(deadline, now);
                if left <= 0 {
                    self.finish_timer(key);
                    return done(true);
                }
                self.timers.insert(key.to_owned(), None);
                self.apply(&[
                    (format!("{key}.running"), false.into()),
                    (format!("{key}.remaining"), left.into()),
                ])?;
                self.dirty = true;
                done(true)
            }
            "timer.reset" => {
                let key = key
                    .filter(|k| is_timer_key(k))
                    .ok_or("the action has no valid timer key")?;
                self.ensure_timer(key)?;
                let total = whole_seconds(action.get("seconds"))
                    .filter(|&s| s > 0)
                    .or_else(|| whole_seconds(self.state.get(&format!("{key}.total"))))
                    .unwrap_or(0);
                self.set_timer(key, false, total, total)?;
                self.timers.insert(key.to_owned(), None);
                self.dirty = true;
                done(true)
            }
            "state.set" | "state.add" | "state.toggle" => {
                let key = key
                    .filter(|k| is_state_key(k))
                    .ok_or("the action has no valid state key")?;
                if let Some(owner) = self.owner(key) {
                    return Err(format!(
                        "\"{key}\" belongs to the timer \"{owner}\"; only timer.start, timer.pause and timer.reset change it"
                    ));
                }
                let value = match kind {
                    "state.set" => action
                        .get("value")
                        .filter(|v| is_scalar(v))
                        .filter(|v| {
                            v.as_str()
                                .is_none_or(|s| utf16_len(s) <= limits::STATE_STRING_CHARS)
                        })
                        .ok_or("the value is not a number, a short text, true or false")?
                        .clone(),
                    "state.toggle" => Value::Bool(!truthy(self.state.get(key))),
                    _ => {
                        let by = action["value"]
                            .as_f64()
                            .ok_or("the value to add is not a number")?;
                        let mut sum =
                            self.state.get(key).and_then(Value::as_f64).unwrap_or(0.0) + by;
                        if let Some(max) = action["max"].as_f64() {
                            sum = sum.min(max);
                        }
                        if let Some(min) = action["min"].as_f64() {
                            sum = sum.max(min);
                        }
                        if !sum.is_finite() {
                            return Err("the result is not a number that can be kept".into());
                        }
                        number(sum)
                    }
                };
                let changed = self.apply(&[(key.to_owned(), value)])?;
                done(changed)
            }
            "prompt" => {
                let text = sanitize_text(action["text"].as_str().unwrap_or_default(), true);
                let text = utf16_prefix(&text, limits::PROMPT_CHARS);
                if text.trim().is_empty() {
                    return Err("the prompt has no text".into());
                }
                if self
                    .last_prompt
                    .is_some_and(|at| now - at < PROMPT_INTERVAL_MS)
                {
                    return Err("a prompt was sent less than 2 seconds ago; wait a moment".into());
                }
                Ok((false, Some(Effect::Prompt(text.to_owned()))))
            }
            "world.invoke" => {
                let op = action["op"]
                    .as_str()
                    .filter(|op| WORLD_OPS.contains(op))
                    .ok_or_else(|| format!("the op is not one of {}", WORLD_OPS.join(", ")))?;
                let args = action
                    .get("args")
                    .filter(|a| a.is_object())
                    .ok_or("the args are not an object")?;
                if args.to_string().len() > limits::INVOKE_ARGS_BYTES {
                    return Err(format!(
                        "the args are more than {} bytes as JSON",
                        limits::INVOKE_ARGS_BYTES
                    ));
                }
                if self.invokes >= MAX_INVOKES_IN_FLIGHT {
                    return Err(
                        "too many actions are still waiting for the page; try again in a moment"
                            .into(),
                    );
                }
                self.invokes += 1;
                Ok((
                    false,
                    Some(Effect::Invoke {
                        op: op.to_owned(),
                        args: args.clone(),
                    }),
                ))
            }
            "agent.cancel" => Ok((false, Some(Effect::Cancel))),
            _ => Err("the action is of a kind this bridge does not know".into()),
        }
    }

    /// The press of a button, a toggle or a slider let go.
    pub fn dispatch(
        &mut self,
        widget: &str,
        node: &str,
        value: Option<&Value>,
        actions: &IndexMap<String, Control>,
        now: i64,
    ) -> Dispatch {
        let mut out = Dispatch {
            result: Ok(()),
            changed: false,
            effect: None,
        };
        if !is_id(widget) || !is_id(node) {
            self.note(Refusal {
                at_ms: now,
                widget: None,
                node: None,
                kind: None,
                message: "an input without a valid widget and node id was ignored".into(),
            });
            out.result = Err("The input names no control.".into());
            return out;
        }
        out.result = self.press(widget, node, value, actions, now, &mut out);
        if let Err(message) = &out.result {
            let kind = actions
                .get(&format!("{widget}/{node}"))
                .and_then(|c| c.action.as_ref())
                .and_then(|a| a["kind"].as_str())
                .map(str::to_owned);
            self.note(Refusal {
                at_ms: now,
                widget: Some(widget.to_owned()),
                node: Some(node.to_owned()),
                kind,
                message: message.clone(),
            });
        }
        out
    }

    fn press(
        &mut self,
        widget: &str,
        node: &str,
        value: Option<&Value>,
        actions: &IndexMap<String, Control>,
        now: i64,
        out: &mut Dispatch,
    ) -> Result<(), String> {
        while self.input_times.front().is_some_and(|at| now - at >= 1000) {
            self.input_times.pop_front();
        }
        if self.input_times.len() >= MAX_INPUTS_PER_SECOND {
            return Err("too many inputs in one second; this one was ignored".into());
        }
        self.input_times.push_back(now);

        let control = actions.get(&format!("{widget}/{node}")).ok_or_else(|| {
            format!("there is no control \"{node}\" in widget \"{widget}\" of the current panel")
        })?;
        let spec = &control.node;
        let kind = spec["type"].as_str().unwrap_or_default();
        match kind {
            "toggle" | "slider" => {
                let next = if kind == "toggle" {
                    value
                        .filter(|v| v.is_boolean())
                        .ok_or("a toggle takes true or false")?
                        .clone()
                } else {
                    let value = value
                        .and_then(Value::as_f64)
                        .ok_or("a slider takes a number")?;
                    let (Some(min), Some(max), Some(step)) = (
                        spec["min"].as_f64(),
                        spec["max"].as_f64(),
                        spec["step"].as_f64(),
                    ) else {
                        return Err("the slider has no valid range".into());
                    };
                    if !(step > 0.0 && min < max) {
                        return Err("the slider has no valid range".into());
                    }
                    let clamped = value.clamp(min, max);
                    let stepped = (min + ((clamped - min) / step + 0.5).floor() * step).min(max);
                    // Twelve significant digits, so that 0.1 + 0.2 reads 0.3.
                    number(format!("{stepped:.11e}").parse().unwrap_or(stepped))
                };
                let bind = spec["bind"]
                    .as_str()
                    .filter(|k| is_state_key(k))
                    .ok_or_else(|| format!("the {kind} is bound to no valid state key"))?;
                if let Some(owner) = self.owner(bind) {
                    return Err(format!(
                        "\"{bind}\" belongs to the timer \"{owner}\"; a {kind} cannot change it"
                    ));
                }
                out.changed = self.apply(&[(bind.to_owned(), next)])?;
            }
            "button" => {}
            _ => return Err("that node is not a control".into()),
        }
        if let Some(action) = &control.action {
            let (changed, effect) = self.run(action, now)?;
            out.changed |= changed;
            out.effect = effect.map(|effect| {
                let kind = match &effect {
                    Effect::Prompt(_) => "prompt",
                    Effect::Invoke { .. } => "world.invoke",
                    Effect::Cancel => "agent.cancel",
                };
                let origin = Origin {
                    widget: widget.to_owned(),
                    node: node.to_owned(),
                    kind,
                };
                (effect, origin)
            });
        }
        Ok(())
    }

    /// What became of the effect of a press.
    pub fn finish(
        &mut self,
        origin: &Origin,
        outcome: Result<(), String>,
        now: i64,
    ) -> Result<(), String> {
        if origin.kind == "world.invoke" {
            self.invokes = self.invokes.saturating_sub(1);
        }
        match outcome {
            Ok(()) => {
                if origin.kind == "prompt" {
                    self.last_prompt = Some(now);
                }
                Ok(())
            }
            Err(message) => {
                let message = sanitize_text(&message, false);
                let message = match utf16_prefix(&message, 200) {
                    "" => "failed".to_owned(),
                    text => text.to_owned(),
                };
                self.note(Refusal {
                    at_ms: now,
                    widget: Some(origin.widget.clone()),
                    node: Some(origin.node.clone()),
                    kind: Some(origin.kind.to_owned()),
                    message: message.clone(),
                });
                Err(message)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn actions(controls: Value) -> IndexMap<String, Control> {
        controls
            .as_object()
            .unwrap()
            .iter()
            .map(|(key, node)| {
                (
                    key.clone(),
                    Control {
                        node: node.clone(),
                        action: node.get("action").cloned(),
                    },
                )
            })
            .collect()
    }

    fn button(action: Value) -> Value {
        json!({ "type": "button", "action": action })
    }

    fn timers() -> IndexMap<String, Control> {
        actions(json!({
            "t/start": button(json!({ "kind": "timer.start", "key": "t", "seconds": 10 })),
            "t/pause": button(json!({ "kind": "timer.pause", "key": "t" })),
            "t/reset": button(json!({ "kind": "timer.reset", "key": "t", "seconds": 5 })),
            "t/add": button(json!({ "kind": "state.add", "key": "t.total", "value": 1 })),
        }))
    }

    #[test]
    fn a_timer_counts_pauses_and_survives_a_restart() {
        let actions = timers();
        let mut ui = UiRuntime::default();
        assert_eq!(
            ui.dispatch("t", "start", None, &actions, 1_000).result,
            Ok(())
        );
        assert_eq!(ui.state()["t.remaining"], 10);
        assert_eq!(ui.next_tick(1_000), Some(Duration::from_millis(1000)));
        assert!(!ui.advance(1_900));
        assert!(ui.advance(3_500));
        assert_eq!(ui.state()["t.remaining"], 8);
        ui.dispatch("t", "pause", None, &actions, 4_200);
        assert_eq!(ui.state()["t.running"], false);
        assert_eq!(ui.state()["t.remaining"], 7);
        assert_eq!(ui.next_tick(5_000), None);

        ui.dispatch("t", "start", None, &actions, 10_000);
        let saved = ui.saved();
        let restored = UiRuntime::load(&saved, 14_000).unwrap();
        assert_eq!(restored.state()["t.remaining"], 3);
        assert_eq!(restored.state()["t.running"], true);
        let late = UiRuntime::load(&saved, 100_000).unwrap();
        assert_eq!(late.state()["t.done"], true);
        assert_eq!(late.state()["t.remaining"], 0);

        ui.dispatch("t", "reset", None, &actions, 20_000);
        assert_eq!(ui.state()["t.remaining"], 5);
        let refused = ui.dispatch("t", "add", None, &actions, 20_100).result;
        assert!(refused.unwrap_err().contains("belongs to the timer \"t\""));
        assert_eq!(
            ui.refused().last().unwrap().kind.as_deref(),
            Some("state.add")
        );
    }

    #[test]
    fn state_actions_toggles_and_sliders() {
        let actions = actions(json!({
            "c/plus": button(json!({ "kind": "state.add", "key": "n", "value": 0.1, "max": 0.25 })),
            "c/flip": button(json!({ "kind": "state.toggle", "key": "on" })),
            "c/volume": { "type": "slider", "bind": "v", "min": 0, "max": 1, "step": 0.1 },
            "c/mute": { "type": "toggle", "bind": "m" },
        }));
        let mut ui = UiRuntime::default();
        for _ in 0..3 {
            ui.dispatch("c", "plus", None, &actions, 0);
        }
        assert_eq!(ui.state()["n"], 0.25);
        ui.dispatch("c", "flip", None, &actions, 0);
        assert_eq!(ui.state()["on"], true);
        ui.dispatch("c", "volume", Some(&json!(0.3000001)), &actions, 0);
        assert_eq!(ui.state()["v"], 0.3);
        ui.dispatch("c", "volume", Some(&json!(7)), &actions, 0);
        assert_eq!(ui.state()["v"], 1);
        assert!(
            ui.dispatch("c", "mute", Some(&json!(1)), &actions, 0)
                .result
                .is_err()
        );
        assert!(
            ui.dispatch("c", "nothing", None, &actions, 0)
                .result
                .is_err()
        );
        for _ in 0..MAX_INPUTS_PER_SECOND {
            ui.dispatch("c", "flip", None, &actions, 0);
        }
        let flooded = ui.dispatch("c", "flip", None, &actions, 500).result;
        assert!(flooded.unwrap_err().starts_with("too many inputs"));
    }

    #[test]
    fn effects_are_asked_for_and_their_failures_noted() {
        let actions = actions(json!({
            "c/ask": button(json!({ "kind": "prompt", "text": "hi" })),
            "c/go": button(json!({ "kind": "world.invoke", "op": "spawn", "args": {} })),
        }));
        let mut ui = UiRuntime::default();
        let (effect, origin) = ui.dispatch("c", "ask", None, &actions, 0).effect.unwrap();
        assert_eq!(effect, Effect::Prompt("hi".into()));
        assert_eq!(ui.finish(&origin, Ok(()), 0), Ok(()));
        let soon = ui.dispatch("c", "ask", None, &actions, 1500).result;
        assert!(soon.unwrap_err().contains("less than 2 seconds"));
        for _ in 0..MAX_INVOKES_IN_FLIGHT {
            assert!(
                ui.dispatch("c", "go", None, &actions, 3000)
                    .effect
                    .is_some()
            );
        }
        assert!(ui.dispatch("c", "go", None, &actions, 3000).result.is_err());
        let (_, origin) = {
            let first = Origin {
                widget: "c".into(),
                node: "go".into(),
                kind: "world.invoke",
            };
            ((), first)
        };
        let failed = ui.finish(&origin, Err("spawn failed: no".into()), 3000);
        assert_eq!(failed, Err("spawn failed: no".into()));
        assert!(
            ui.dispatch("c", "go", None, &actions, 3000)
                .effect
                .is_some()
        );
    }

    #[test]
    fn defaults_fill_only_what_is_empty_and_unused_keys_make_room() {
        let mut ui = UiRuntime::default();
        let keys = |names: &[&str]| {
            names
                .iter()
                .map(|s| (*s).to_owned())
                .collect::<IndexSet<_>>()
        };
        let defaults: IndexMap<String, Value> = [
            ("a".to_owned(), json!(1)),
            ("t.done".to_owned(), json!(true)),
        ]
        .into();
        assert!(ui.apply_defaults(&defaults, &keys(&["a"]), &keys(&["t"]), 0));
        assert!(!ui.state().contains_key("t.done"));
        assert!(!ui.apply_defaults(&defaults, &keys(&["a"]), &keys(&["t"]), 0));
        assert_eq!(ui.refused().count(), 1);

        let many: IndexMap<String, Value> = (0..limits::STATE_KEYS)
            .map(|n| (format!("k{n}"), json!(0)))
            .collect();
        ui.apply_defaults(&many, &IndexSet::new(), &IndexSet::new(), 0);
        let next: IndexMap<String, Value> = [("z".to_owned(), json!(2))].into();
        ui.apply_defaults(&next, &keys(&["z"]), &IndexSet::new(), 0);
        assert_eq!(ui.state()["z"], 2);
        assert!(ui.state().len() < limits::STATE_KEYS);
    }
}
