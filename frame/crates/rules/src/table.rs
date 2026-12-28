//! Table rules: `{ when, if?, do }` as plain validated data.
//!
//! Exact Rust port of `web/src/world/rules/tableRules.ts` plus the JSON-level entity/patch/physics/event
//! validators from `web/src/world/messages.ts` (reusing constants and predicates from `vr-lobby-proto`).
//! Text in a rule is only ever text: `{name}` is substituted in a single pass, never evaluated.

use std::collections::BTreeMap;

use serde_json::{Map, Value};
use vr_lobby_proto::{
    is_valid_world_asset_hash, is_valid_world_color, is_valid_world_engine, is_valid_world_id,
    is_valid_world_param_key, WorldEvent, WorldScalar, WorldScalars, WORLD_BOUNDS_M,
    WORLD_MAX_GRAVITY, WORLD_MAX_LABEL_CHARS, WORLD_MAX_MASS_KG, WORLD_MAX_MODEL_SCALE,
    WORLD_MAX_PARAMS, WORLD_MAX_PARAM_CHARS, WORLD_MAX_REF_DISTANCE_M, WORLD_MAX_SCALE,
    WORLD_MAX_SIZE_M, WORLD_MAX_SPEED, WORLD_MAX_TAGS, WORLD_MIN_MASS_KG, WORLD_MIN_MODEL_SCALE,
    WORLD_MIN_REF_DISTANCE_M, WORLD_MIN_SCALE, WORLD_MIN_SIZE_M, WORLD_QUAT_TOLERANCE,
};

use crate::types::{
    RuleError, RuleScalar, RuleVars, RULES_EVENT, RULES_MAX_ACTIONS, RULES_MAX_CONDITIONS,
    RULES_MAX_RULES, RULES_MAX_SOURCE_BYTES, RULES_MAX_TIMER_S, RULES_MAX_VARS,
    RULES_MAX_VAR_CHARS, RULES_MIN_TIMER_S, SAY_MAX_CHARS,
};

/// Event names with fixed meanings; rule sets must not emit them directly.
pub const BUILT_IN_EVENTS: &[&str] = &[
    "contact",
    "enter",
    "leave",
    "grab",
    "release",
    "start",
    "timer",
    "tick",
    "play",
    "stop",
    RULES_EVENT,
];

const OPS: &[&str] = &["==", "!=", "<", "<=", ">", ">="];
const ACTIONS: &[&str] = &[
    "set", "add", "update", "spawn", "remove", "reset", "physics", "say", "emit", "play", "stop",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CondOp {
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
}

impl CondOp {
    fn parse(s: &str) -> Option<Self> {
        match s {
            "==" => Some(Self::Eq),
            "!=" => Some(Self::Ne),
            "<" => Some(Self::Lt),
            "<=" => Some(Self::Le),
            ">" => Some(Self::Gt),
            ">=" => Some(Self::Ge),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct When {
    pub event: String,
    pub id: Option<String>,
    pub tag: Option<String>,
    pub other: Option<String>,
    pub other_tag: Option<String>,
    pub peer_id: Option<u8>,
    pub every_s: Option<f64>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Condition {
    pub var: String,
    pub op: CondOp,
    pub value: RuleScalar,
}

/// Operations that act outside the rule set, named as they appear in logs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RuleOp {
    Spawn,
    Update,
    Remove,
    Reset,
    Physics,
    Say,
    Emit,
    Play,
    Stop,
}

impl RuleOp {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Spawn => "spawn",
            Self::Update => "update",
            Self::Remove => "remove",
            Self::Reset => "reset",
            Self::Physics => "physics",
            Self::Say => "say",
            Self::Emit => "emit",
            Self::Play => "play",
            Self::Stop => "stop",
        }
    }

    fn parse(s: &str) -> Option<Self> {
        match s {
            "spawn" => Some(Self::Spawn),
            "update" => Some(Self::Update),
            "remove" => Some(Self::Remove),
            "reset" => Some(Self::Reset),
            "physics" => Some(Self::Physics),
            "say" => Some(Self::Say),
            "emit" => Some(Self::Emit),
            "play" => Some(Self::Play),
            "stop" => Some(Self::Stop),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Action {
    Set(Vec<(String, RuleScalar)>),
    Add(Vec<(String, f64)>),
    Call {
        op: RuleOp,
        args: Value,
        templated: bool,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub struct Rule {
    pub when: When,
    pub conditions: Vec<Condition>,
    pub actions: Vec<Action>,
}

/// Event as seen by rules, carrying the tags its entities had when it happened.
#[derive(Clone, Debug, PartialEq)]
pub struct RuleEvent {
    pub event: WorldEvent,
    pub tags: Vec<String>,
    pub other_tags: Vec<String>,
}

/// Context passed into `run_rule`.
pub trait TableContext {
    fn vars_mut(&mut self) -> &mut RuleVars;
    fn act(&mut self, op: RuleOp, args: Value, where_path: &str);
    fn log(&mut self, line: String);
}

// --- Formatting helpers ---

fn fail(path: &str, problem: &str) -> RuleError {
    RuleError::invalid(format!("{path}: {problem}"))
}

fn show(v: &Value) -> String {
    match v {
        Value::String(s) => {
            if s.chars().count() > 60 {
                let prefix: String = s.chars().take(60).collect();
                serde_json::to_string(&format!("{prefix}…")).unwrap_or_else(|_| "\"…\"".to_string())
            } else {
                serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_string())
            }
        }
        Value::Array(_) => "a list".to_string(),
        Value::Object(_) => "an object".to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Null => "null".to_string(),
        Value::Number(n) => n.to_string(),
    }
}

fn show_rule_scalar(v: &RuleScalar) -> String {
    match v {
        RuleScalar::String(s) => show(&Value::String(s.clone())),
        RuleScalar::Bool(b) => b.to_string(),
        RuleScalar::Number(n) => {
            if *n == 0.0 {
                "0".to_string()
            } else {
                n.to_string()
            }
        }
    }
}

fn format_scalar(v: &RuleScalar) -> String {
    match v {
        RuleScalar::Number(n) => {
            // Adding 0.1 ten times is meant to read as 1.
            let rounded = (*n * 1000.0).round() / 1000.0;
            if rounded == 0.0 {
                "0".to_string()
            } else {
                rounded.to_string()
            }
        }
        RuleScalar::Bool(b) => b.to_string(),
        RuleScalar::String(s) => s.clone(),
    }
}

// --- JSON field validators (matching `web/src/world/messages.ts`) ---

fn as_object<'a>(
    v: &'a Value,
    path: &str,
    allowed: Option<&[&str]>,
) -> Result<&'a Map<String, Value>, RuleError> {
    let Some(obj) = v.as_object() else {
        return Err(fail(path, &format!("must be an object, got {}", show(v))));
    };
    if let Some(keys) = allowed {
        for k in obj.keys() {
            if !keys.contains(&k.as_str()) {
                return Err(fail(
                    path,
                    &format!(
                        "unknown field {}; allowed: {}",
                        show(&Value::String(k.clone())),
                        keys.join(", ")
                    ),
                ));
            }
        }
    }
    Ok(obj)
}

fn as_list<'a>(
    v: &'a Value,
    path: &str,
    max: usize,
    what: &str,
) -> Result<&'a Vec<Value>, RuleError> {
    let Some(arr) = v.as_array() else {
        return Err(fail(
            path,
            &format!("must be a list of {what}, got {}", show(v)),
        ));
    };
    if arr.len() > max {
        return Err(fail(
            path,
            &format!("has {} {what}, at most {max} are allowed", arr.len()),
        ));
    }
    Ok(arr)
}

fn parse_number(v: &Value, path: &str, min: f64, max: f64) -> Result<f64, RuleError> {
    let Some(n) = v.as_f64() else {
        return Err(fail(
            path,
            &format!("must be a number from {min} to {max}, got {}", show(v)),
        ));
    };
    if !n.is_finite() || n < min || n > max {
        return Err(fail(
            path,
            &format!("must be a number from {min} to {max}, got {}", show(v)),
        ));
    }
    Ok(n)
}

fn parse_integer(v: &Value, path: &str, min: i64, max: i64) -> Result<i64, RuleError> {
    let n = parse_number(v, path, min as f64, max as f64)?;
    if n.fract() != 0.0 {
        return Err(fail(
            path,
            &format!("must be a whole number, got {}", show(v)),
        ));
    }
    Ok(n as i64)
}

fn parse_bool(v: &Value, path: &str) -> Result<bool, RuleError> {
    v.as_bool()
        .ok_or_else(|| fail(path, &format!("must be true or false, got {}", show(v))))
}

fn as_id(v: &Value, path: &str) -> Result<String, RuleError> {
    match v.as_str() {
        Some(s) if is_valid_world_id(s) => Ok(s.to_string()),
        _ => Err(fail(
            path,
            &format!(
                "must be 1-48 characters of a-z, 0-9, \"-\" and \"_\", starting with a letter or digit, got {}",
                show(v)
            ),
        )),
    }
}

fn parse_color(v: &Value, path: &str) -> Result<String, RuleError> {
    match v.as_str() {
        Some(s) if is_valid_world_color(s) => Ok(s.to_string()),
        _ => Err(fail(
            path,
            &format!(
                "must be a lower-case \"#rrggbb\" colour such as \"#ff8800\", got {}",
                show(v)
            ),
        )),
    }
}

fn parse_asset(v: &Value, path: &str) -> Result<String, RuleError> {
    match v.as_str() {
        Some(s) if is_valid_world_asset_hash(s) => Ok(s.to_string()),
        _ => Err(fail(
            path,
            &format!(
                "must be an asset's hash, the 64 lower-case hex digits that uploading it returned, got {}",
                show(v)
            ),
        )),
    }
}

fn parse_engine(v: &Value, path: &str) -> Result<String, RuleError> {
    match v.as_str() {
        Some(s) if is_valid_world_engine(s) => Ok(s.to_string()),
        _ => Err(fail(
            path,
            &format!("must be a physics engine name such as \"simple\", got {}", show(v)),
        )),
    }
}

fn parse_vec3(v: &Value, path: &str, limit: f64) -> Result<Value, RuleError> {
    let Some(arr) = v.as_array() else {
        return Err(fail(
            path,
            &format!("must be a list of 3 numbers [x, y, z], got {}", show(v)),
        ));
    };
    if arr.len() != 3 {
        return Err(fail(
            path,
            &format!("must be a list of 3 numbers [x, y, z], got {}", show(v)),
        ));
    }
    let mut out = Vec::with_capacity(3);
    for (i, item) in arr.iter().enumerate() {
        out.push(Value::from(parse_number(
            item,
            &format!("{path}[{i}]"),
            -limit,
            limit,
        )?));
    }
    Ok(Value::Array(out))
}

fn parse_quat(v: &Value, path: &str) -> Result<Value, RuleError> {
    let Some(arr) = v.as_array() else {
        return Err(fail(
            path,
            &format!("must be a quaternion [x, y, z, w], got {}", show(v)),
        ));
    };
    if arr.len() != 4 {
        return Err(fail(
            path,
            &format!("must be a quaternion [x, y, z, w], got {}", show(v)),
        ));
    }
    let mut q = [0.0f64; 4];
    for (i, item) in arr.iter().enumerate() {
        q[i] = parse_number(item, &format!("{path}[{i}]"), -2.0, 2.0)?;
    }
    let len = (q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]).sqrt();
    if (len - 1.0).abs() > WORLD_QUAT_TOLERANCE {
        return Err(fail(
            path,
            &format!("must be a unit quaternion [x, y, z, w]; its length is {len:.3}, not 1"),
        ));
    }
    Ok(Value::Array(
        q.iter().map(|c| Value::from(c / len)).collect(),
    ))
}

fn parse_shape(v: &Value, path: &str) -> Result<Value, RuleError> {
    let obj = as_object(v, path, Some(&["kind", "size"]))?;
    let kind = obj.get("kind").and_then(|x| x.as_str()).ok_or_else(|| {
        fail(
            &format!("{path}.kind"),
            &format!(
                "must be one of box, sphere, cylinder, capsule, cone, torus, got {}",
                obj.get("kind").map(show).unwrap_or_else(|| "undefined".to_string())
            ),
        )
    })?;
    let names: &[&str] = match kind {
        "box" => &["x", "y", "z"],
        "sphere" => &["radius"],
        "cylinder" | "capsule" | "cone" => &["radius", "height"],
        "torus" => &["radius", "tube"],
        _ => {
            return Err(fail(
                &format!("{path}.kind"),
                &format!(
                    "must be one of box, sphere, cylinder, capsule, cone, torus, got {}",
                    show(&Value::String(kind.to_string()))
                ),
            ));
        }
    };
    let arr = obj.get("size").and_then(|x| x.as_array()).ok_or_else(|| {
        fail(
            &format!("{path}.size"),
            &format!("a {kind} needs [{}] in metres", names.join(", ")),
        )
    })?;
    if arr.len() != names.len() {
        return Err(fail(
            &format!("{path}.size"),
            &format!("a {kind} needs [{}] in metres", names.join(", ")),
        ));
    }
    let mut size = Vec::with_capacity(names.len());
    for (i, name) in names.iter().enumerate() {
        size.push(parse_number(
            &arr[i],
            &format!("{path}.size[{i}] ({name})"),
            WORLD_MIN_SIZE_M,
            WORLD_MAX_SIZE_M,
        )?);
    }
    if kind == "capsule" && size[1] < 2.0 * size[0] {
        return Err(fail(
            &format!("{path}.size"),
            "a capsule's height includes both round ends, so it must be at least twice the radius",
        ));
    }
    if kind == "torus" && size[1] > size[0] {
        return Err(fail(
            &format!("{path}.size"),
            "a torus's tube must not be larger than its radius",
        ));
    }
    let mut out = Map::new();
    out.insert("kind".to_string(), Value::String(kind.to_string()));
    out.insert(
        "size".to_string(),
        Value::Array(size.into_iter().map(Value::from).collect()),
    );
    Ok(Value::Object(out))
}

fn parse_material(v: &Value, path: &str) -> Result<Value, RuleError> {
    let allowed = &[
        "color",
        "emissive",
        "opacity",
        "metalness",
        "roughness",
        "texture",
    ];
    let obj = as_object(v, path, Some(allowed))?;
    let mut out = Map::new();
    if let Some(x) = obj.get("color") {
        out.insert("color".into(), Value::String(parse_color(x, &format!("{path}.color"))?));
    }
    if let Some(x) = obj.get("emissive") {
        out.insert(
            "emissive".into(),
            Value::String(parse_color(x, &format!("{path}.emissive"))?),
        );
    }
    for (key, min, max) in [
        ("opacity", 0.0, 1.0),
        ("metalness", 0.0, 1.0),
        ("roughness", 0.0, 1.0),
    ] {
        if let Some(x) = obj.get(key) {
            out.insert(
                key.into(),
                Value::from(parse_number(x, &format!("{path}.{key}"), min, max)?),
            );
        }
    }
    if let Some(x) = obj.get("texture") {
        out.insert(
            "texture".into(),
            Value::String(parse_asset(x, &format!("{path}.texture"))?),
        );
    }
    Ok(Value::Object(out))
}

fn parse_body(v: &Value, path: &str) -> Result<Value, RuleError> {
    let allowed = &[
        "type",
        "mass",
        "restitution",
        "friction",
        "linear_damping",
        "angular_damping",
        "gravity_scale",
        "sensor",
    ];
    let obj = as_object(v, path, Some(allowed))?;
    let bt = match obj.get("type").and_then(|x| x.as_str()) {
        Some(s @ ("dynamic" | "fixed" | "kinematic")) => s,
        _ => {
            return Err(fail(
                &format!("{path}.type"),
                &format!(
                    "must be \"dynamic\", \"fixed\" or \"kinematic\", got {}",
                    obj.get("type").map(show).unwrap_or_else(|| "undefined".to_string())
                ),
            ));
        }
    };
    let mut out = Map::new();
    out.insert("type".into(), Value::String(bt.to_string()));
    for (key, min, max) in [
        ("mass", WORLD_MIN_MASS_KG, WORLD_MAX_MASS_KG),
        ("restitution", 0.0, 1.0),
        ("friction", 0.0, 2.0),
        ("linear_damping", 0.0, 100.0),
        ("angular_damping", 0.0, 100.0),
        ("gravity_scale", -10.0, 10.0),
    ] {
        if let Some(x) = obj.get(key) {
            out.insert(
                key.into(),
                Value::from(parse_number(x, &format!("{path}.{key}"), min, max)?),
            );
        }
    }
    if let Some(x) = obj.get("sensor") {
        out.insert("sensor".into(), Value::Bool(parse_bool(x, &format!("{path}.sensor"))?));
    }
    Ok(Value::Object(out))
}

fn parse_label(v: &Value, path: &str) -> Result<Value, RuleError> {
    let obj = as_object(v, path, Some(&["text", "size", "color"]))?;
    let text = match obj.get("text").and_then(|x| x.as_str()) {
        Some(s) if !s.is_empty() && s.chars().count() <= WORLD_MAX_LABEL_CHARS => s,
        _ => {
            return Err(fail(
                &format!("{path}.text"),
                &format!("must be text of 1 to {WORLD_MAX_LABEL_CHARS} characters"),
            ));
        }
    };
    let mut out = Map::new();
    out.insert("text".into(), Value::String(text.to_string()));
    if let Some(x) = obj.get("size") {
        out.insert(
            "size".into(),
            Value::from(parse_number(x, &format!("{path}.size"), 0.01, 2.0)?),
        );
    }
    if let Some(x) = obj.get("color") {
        out.insert("color".into(), Value::String(parse_color(x, &format!("{path}.color"))?));
    }
    Ok(Value::Object(out))
}

fn parse_tags(v: &Value, path: &str) -> Result<Value, RuleError> {
    let Some(arr) = v.as_array() else {
        return Err(fail(
            path,
            &format!("must be a list of at most {WORLD_MAX_TAGS} tags"),
        ));
    };
    if arr.len() > WORLD_MAX_TAGS {
        return Err(fail(
            path,
            &format!("must be a list of at most {WORLD_MAX_TAGS} tags"),
        ));
    }
    let mut out = Vec::with_capacity(arr.len());
    for (i, item) in arr.iter().enumerate() {
        out.push(Value::String(as_id(item, &format!("{path}[{i}]"))?));
    }
    Ok(Value::Array(out))
}

fn parse_model(v: &Value, path: &str) -> Result<Value, RuleError> {
    let obj = as_object(v, path, Some(&["asset", "scale", "offset"]))?;
    let asset = parse_asset(
        obj.get("asset").unwrap_or(&Value::Null),
        &format!("{path}.asset"),
    )?;
    let mut out = Map::new();
    out.insert("asset".into(), Value::String(asset));
    if let Some(x) = obj.get("scale") {
        out.insert(
            "scale".into(),
            Value::from(parse_number(
                x,
                &format!("{path}.scale"),
                WORLD_MIN_MODEL_SCALE,
                WORLD_MAX_MODEL_SCALE,
            )?),
        );
    }
    if let Some(x) = obj.get("offset") {
        out.insert(
            "offset".into(),
            parse_vec3(x, &format!("{path}.offset"), WORLD_BOUNDS_M)?,
        );
    }
    Ok(Value::Object(out))
}

fn parse_sound(v: &Value, path: &str) -> Result<Value, RuleError> {
    let obj = as_object(v, path, Some(&["asset", "volume", "loop", "autoplay", "ref_distance"]))?;
    let asset = parse_asset(
        obj.get("asset").unwrap_or(&Value::Null),
        &format!("{path}.asset"),
    )?;
    let mut out = Map::new();
    out.insert("asset".into(), Value::String(asset));
    if let Some(x) = obj.get("volume") {
        out.insert(
            "volume".into(),
            Value::from(parse_number(x, &format!("{path}.volume"), 0.0, 1.0)?),
        );
    }
    if let Some(x) = obj.get("loop") {
        out.insert("loop".into(), Value::Bool(parse_bool(x, &format!("{path}.loop"))?));
    }
    if let Some(x) = obj.get("autoplay") {
        out.insert(
            "autoplay".into(),
            Value::Bool(parse_bool(x, &format!("{path}.autoplay"))?),
        );
    }
    if let Some(x) = obj.get("ref_distance") {
        out.insert(
            "ref_distance".into(),
            Value::from(parse_number(
                x,
                &format!("{path}.ref_distance"),
                WORLD_MIN_REF_DISTANCE_M,
                WORLD_MAX_REF_DISTANCE_M,
            )?),
        );
    }
    Ok(Value::Object(out))
}

fn parse_world_scalars(v: &Value, path: &str) -> Result<WorldScalars, RuleError> {
    let obj = as_object(v, path, None)?;
    if obj.len() > WORLD_MAX_PARAMS {
        return Err(fail(
            path,
            &format!("has {} entries, at most {WORLD_MAX_PARAMS} are allowed", obj.len()),
        ));
    }
    let mut out = WorldScalars::new();
    for (key, value) in obj {
        if !is_valid_world_param_key(key) {
            return Err(fail(
                path,
                &format!(
                    "{} is not a valid name; use up to 48 letters, digits and \"_\", starting with a letter",
                    show(&Value::String(key.clone()))
                ),
            ));
        }
        let scalar = if let Some(b) = value.as_bool() {
            WorldScalar::Bool(b)
        } else if let Some(n) = value.as_f64() {
            if !n.is_finite() {
                return Err(fail(
                    &format!("{path}.{key}"),
                    &format!("must be a number, true/false or text of at most {WORLD_MAX_PARAM_CHARS} characters"),
                ));
            }
            WorldScalar::Number(n)
        } else if let Some(s) = value.as_str() {
            if s.chars().count() > WORLD_MAX_PARAM_CHARS {
                return Err(fail(
                    &format!("{path}.{key}"),
                    &format!("must be a number, true/false or text of at most {WORLD_MAX_PARAM_CHARS} characters"),
                ));
            }
            WorldScalar::String(s.to_string())
        } else {
            return Err(fail(
                &format!("{path}.{key}"),
                &format!("must be a number, true/false or text of at most {WORLD_MAX_PARAM_CHARS} characters"),
            ));
        };
        out.insert(key.clone(), scalar);
    }
    Ok(out)
}

fn parse_component(key: &str, v: &Value, path: &str) -> Result<Value, RuleError> {
    match key {
        "scale" => Ok(Value::from(parse_number(v, path, WORLD_MIN_SCALE, WORLD_MAX_SCALE)?)),
        "shape" => parse_shape(v, path),
        "material" => parse_material(v, path),
        "body" => parse_body(v, path),
        "grabbable" => Ok(Value::Bool(parse_bool(v, path)?)),
        "label" => parse_label(v, path),
        "tags" => parse_tags(v, path),
        "model" => parse_model(v, path),
        "sound" => parse_sound(v, path),
        _ => Err(fail(path, "unknown component")),
    }
}

/// Validates an entity specification (`EntitySpec`), matching `web/src/world/messages.ts`.
pub fn validate_entity_spec(value: &Value) -> Result<Value, RuleError> {
    let allowed = &[
        "id",
        "pos",
        "rot",
        "scale",
        "shape",
        "material",
        "body",
        "grabbable",
        "label",
        "tags",
        "model",
        "sound",
    ];
    let obj = as_object(value, "entity", Some(allowed))?;
    let mut out = Map::new();
    if let Some(x) = obj.get("id") {
        out.insert("id".into(), Value::String(as_id(x, "entity.id")?));
    }
    if let Some(x) = obj.get("pos") {
        out.insert("pos".into(), parse_vec3(x, "entity.pos", WORLD_BOUNDS_M)?);
    }
    if let Some(x) = obj.get("rot") {
        out.insert("rot".into(), parse_quat(x, "entity.rot")?);
    }
    for key in [
        "scale",
        "shape",
        "material",
        "body",
        "grabbable",
        "label",
        "tags",
        "model",
        "sound",
    ] {
        if let Some(x) = obj.get(key) {
            out.insert(key.into(), parse_component(key, x, &format!("entity.{key}"))?);
        }
    }
    if out.contains_key("body") && !out.contains_key("shape") {
        return Err(fail(
            "entity",
            "has a body but no shape; a body needs a shape to collide with (add \"shape\", or leave out \"body\")",
        ));
    }
    Ok(Value::Object(out))
}

/// Validates an entity patch (`EntityPatch`), matching `web/src/world/messages.ts`.
pub fn validate_patch(value: &Value) -> Result<Value, RuleError> {
    let allowed = &[
        "pos",
        "rot",
        "scale",
        "shape",
        "material",
        "body",
        "grabbable",
        "label",
        "tags",
        "model",
        "sound",
        "linvel",
        "angvel",
    ];
    let obj = as_object(value, "patch", Some(allowed))?;
    let mut out = Map::new();
    if let Some(x) = obj.get("pos") {
        out.insert("pos".into(), parse_vec3(x, "patch.pos", WORLD_BOUNDS_M)?);
    }
    if let Some(x) = obj.get("rot") {
        out.insert("rot".into(), parse_quat(x, "patch.rot")?);
    }
    for key in [
        "scale",
        "shape",
        "material",
        "body",
        "grabbable",
        "label",
        "tags",
        "model",
        "sound",
    ] {
        if let Some(x) = obj.get(key) {
            if x.is_null() {
                out.insert(key.into(), Value::Null);
            } else {
                out.insert(key.into(), parse_component(key, x, &format!("patch.{key}"))?);
            }
        }
    }
    if let Some(x) = obj.get("linvel") {
        out.insert("linvel".into(), parse_vec3(x, "patch.linvel", WORLD_MAX_SPEED)?);
    }
    if let Some(x) = obj.get("angvel") {
        out.insert("angvel".into(), parse_vec3(x, "patch.angvel", WORLD_MAX_SPEED)?);
    }
    Ok(Value::Object(out))
}

/// Validates a physics configuration (`PhysicsConfig`), matching `web/src/world/messages.ts`.
pub fn validate_physics_config(value: &Value) -> Result<Value, RuleError> {
    let obj = as_object(
        value,
        "physics",
        Some(&["engine", "gravity", "time_scale", "floor", "params"]),
    )?;
    let engine = obj
        .get("engine")
        .ok_or_else(|| fail("physics.engine", "is required, for example \"simple\""))
        .and_then(|x| parse_engine(x, "physics.engine"))?;
    let gravity = obj
        .get("gravity")
        .ok_or_else(|| fail("physics.gravity", "is required, for example [0, -9.81, 0]"))
        .and_then(|x| parse_vec3(x, "physics.gravity", WORLD_MAX_GRAVITY))?;
    let mut out = Map::new();
    out.insert("engine".into(), Value::String(engine));
    out.insert("gravity".into(), gravity);
    if let Some(x) = obj.get("time_scale") {
        out.insert(
            "time_scale".into(),
            Value::from(parse_number(x, "physics.time_scale", 0.0, 4.0)?),
        );
    }
    if let Some(x) = obj.get("floor") {
        out.insert("floor".into(), Value::Bool(parse_bool(x, "physics.floor")?));
    }
    if let Some(x) = obj.get("params") {
        let params = parse_world_scalars(x, "physics.params")?;
        let val = serde_json::to_value(params)
            .map_err(|e| RuleError::internal(format!("serializing params: {e}")))?;
        out.insert("params".into(), val);
    }
    Ok(Value::Object(out))
}

/// Validates a `WorldEvent`, matching `web/src/world/messages.ts`.
pub fn validate_event(value: &Value) -> Result<WorldEvent, RuleError> {
    let obj = as_object(value, "event", Some(&["name", "id", "other", "peer_id", "data"]))?;
    let name = as_id(obj.get("name").unwrap_or(&Value::Null), "event.name")?;
    let id = obj
        .get("id")
        .map(|x| as_id(x, "event.id"))
        .transpose()?;
    let other = obj
        .get("other")
        .map(|x| as_id(x, "event.other"))
        .transpose()?;
    let peer_id = obj
        .get("peer_id")
        .map(|x| parse_integer(x, "event.peer_id", 0, 1).map(|n| n as u8))
        .transpose()?;
    let data = obj
        .get("data")
        .map(|x| parse_world_scalars(x, "event.data"))
        .transpose()?;
    Ok(WorldEvent {
        name,
        id,
        other,
        peer_id,
        data,
    })
}

// --- Rule checking ---

pub fn check_set_name(v: &Value) -> Result<String, RuleError> {
    as_id(v, "name")
}

pub fn as_scalar(v: &Value, path: &str) -> Result<RuleScalar, RuleError> {
    if let Some(b) = v.as_bool() {
        return Ok(RuleScalar::Bool(b));
    }
    if let Some(n) = v.as_f64() {
        if n.is_finite() {
            return Ok(RuleScalar::Number(n));
        }
    }
    if let Some(s) = v.as_str() {
        if s.chars().count() <= RULES_MAX_VAR_CHARS {
            return Ok(RuleScalar::String(s.to_string()));
        }
    }
    Err(fail(
        path,
        &format!(
            "must be a number, true/false or text of at most {RULES_MAX_VAR_CHARS} characters, got {}",
            show(v)
        ),
    ))
}

pub fn parse_vars(v: Option<&Value>, path: &str) -> Result<RuleVars, RuleError> {
    let mut vars = RuleVars::new();
    let Some(val) = v else {
        return Ok(vars);
    };
    let obj = as_object(val, path, None)?;
    if obj.len() > RULES_MAX_VARS {
        return Err(fail(
            path,
            &format!(
                "has {} variables, at most {RULES_MAX_VARS} are allowed",
                obj.len()
            ),
        ));
    }
    for (name, raw) in obj {
        if !is_valid_world_param_key(name) {
            return Err(fail(
                path,
                &format!(
                    "{} is not a valid name; use up to 48 letters, digits and \"_\", starting with a letter",
                    show(&Value::String(name.clone()))
                ),
            ));
        }
        if name == "id" || name == "other" {
            return Err(fail(
                path,
                &format!("\"{name}\" is taken: {{{name}}} is the event's entity"),
            ));
        }
        vars.insert(name.clone(), as_scalar(raw, &format!("{path}.{name}"))?);
    }
    Ok(vars)
}

pub fn check_emit(v: &Value) -> Result<WorldEvent, RuleError> {
    let event = validate_event(v)?;
    if BUILT_IN_EVENTS.contains(&event.name.as_str()) {
        return Err(fail(
            "event.name",
            &format!(
                "\"{}\" is a built-in event; choose a name of your own",
                event.name
            ),
        ));
    }
    Ok(event)
}

fn declared(name: Option<&Value>, path: &str, vars: &RuleVars) -> Result<String, RuleError> {
    if let Some(s) = name.and_then(|x| x.as_str()) {
        if vars.contains_key(s) {
            return Ok(s.to_string());
        }
    }
    let known = if vars.is_empty() {
        "there are none".to_string()
    } else {
        format!(
            "there are {}",
            vars.keys().cloned().collect::<Vec<_>>().join(", ")
        )
    };
    let shown = name.map(show).unwrap_or_else(|| "undefined".to_string());
    Err(fail(
        path,
        &format!("no variable {shown}; declare it with its first value in \"vars\" ({known})"),
    ))
}

fn parse_when(v: &Value, path: &str) -> Result<When, RuleError> {
    let obj = as_object(
        v,
        path,
        Some(&["event", "id", "tag", "other", "other_tag", "peer_id", "every_s"]),
    )?;
    let event = as_id(obj.get("event").unwrap_or(&Value::Null), &format!("{path}.event"))?;
    if event == "tick" {
        return Err(fail(
            &format!("{path}.event"),
            "\"tick\" is for scripts; use { \"event\": \"timer\", \"every_s\": 0.1 }, or a script",
        ));
    }
    if event == RULES_EVENT {
        return Err(fail(
            &format!("{path}.event"),
            &format!("\"{RULES_EVENT}\" events are not passed to rule sets"),
        ));
    }
    let every_s = if event == "timer" {
        let raw = obj.get("every_s");
        let n = raw.and_then(|x| x.as_f64());
        match n {
            Some(s) if (RULES_MIN_TIMER_S..=RULES_MAX_TIMER_S).contains(&s) => Some(s),
            _ => {
                let shown = raw.map(show).unwrap_or_else(|| "undefined".to_string());
                return Err(fail(
                    &format!("{path}.every_s"),
                    &format!(
                        "must be a number of seconds from {RULES_MIN_TIMER_S} to {RULES_MAX_TIMER_S}, got {shown}"
                    ),
                ));
            }
        }
    } else {
        if obj.contains_key("every_s") {
            return Err(fail(
                &format!("{path}.every_s"),
                "only goes with { \"event\": \"timer\" }",
            ));
        }
        None
    };

    let mut id = None;
    let mut tag = None;
    let mut other = None;
    let mut other_tag = None;
    for key in ["id", "tag", "other", "other_tag"] {
        let Some(raw) = obj.get(key) else {
            continue;
        };
        if event == "start" || event == "timer" {
            return Err(fail(
                &format!("{path}.{key}"),
                &format!("a \"{event}\" event has no entity"),
            ));
        }
        if key.starts_with("other") && (event == "grab" || event == "release") {
            return Err(fail(
                &format!("{path}.{key}"),
                &format!("a \"{event}\" event has no other entity; use id or tag"),
            ));
        }
        let parsed = as_id(raw, &format!("{path}.{key}"))?;
        match key {
            "id" => id = Some(parsed),
            "tag" => tag = Some(parsed),
            "other" => other = Some(parsed),
            "other_tag" => other_tag = Some(parsed),
            _ => unreachable!(),
        }
    }

    let peer_id = if let Some(raw) = obj.get("peer_id") {
        let n = raw.as_f64();
        let p = match n {
            Some(0.0) => 0u8,
            Some(1.0) => 1u8,
            _ => {
                return Err(fail(
                    &format!("{path}.peer_id"),
                    &format!("must be 0 (the host) or 1 (the guest), got {}", show(raw)),
                ));
            }
        };
        if event != "grab" && event != "release" && BUILT_IN_EVENTS.contains(&event.as_str()) {
            return Err(fail(
                &format!("{path}.peer_id"),
                &format!("a \"{event}\" event has no player; only \"grab\", \"release\" and your own events can"),
            ));
        }
        Some(p)
    } else {
        None
    };

    Ok(When {
        event,
        id,
        tag,
        other,
        other_tag,
        peer_id,
        every_s,
    })
}

fn parse_condition(v: &Value, path: &str, vars: &RuleVars) -> Result<Condition, RuleError> {
    let obj = as_object(v, path, Some(&["var", "op", "value"]))?;
    let name = declared(obj.get("var"), &format!("{path}.var"), vars)?;
    let op_raw = obj.get("op");
    let op = op_raw
        .and_then(|x| x.as_str())
        .and_then(CondOp::parse)
        .ok_or_else(|| {
            let shown = op_raw.map(show).unwrap_or_else(|| "undefined".to_string());
            fail(
                &format!("{path}.op"),
                &format!("must be one of {}, got {shown}", OPS.join(" ")),
            )
        })?;
    let value = as_scalar(obj.get("value").unwrap_or(&Value::Null), &format!("{path}.value"))?;
    if !matches!(op, CondOp::Eq | CondOp::Ne) && !matches!(value, RuleScalar::Number(_)) {
        let op_str = op_raw.and_then(|x| x.as_str()).unwrap_or("");
        return Err(fail(
            &format!("{path}.value"),
            &format!(
                "must be a number for \"{op_str}\", got {}",
                show_rule_scalar(&value)
            ),
        ));
    }
    Ok(Condition {
        var: name,
        op,
        value,
    })
}

// --- Single-pass template scanner matching /\{([A-Za-z][A-Za-z0-9_]*)\}/g ---

/// Iterates over template placeholder names in `text` (matching `/\{([A-Za-z][A-Za-z0-9_]*)\}/g`).
fn template_names(text: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'{' && i + 1 < bytes.len() && bytes[i + 1].is_ascii_alphabetic() {
            let start = i + 1;
            let mut j = start + 1;
            while j < bytes.len() && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_') {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'}' {
                out.push(&text[start..j]);
                i = j + 1;
                continue;
            }
        }
        i += 1;
    }
    out
}

fn has_template(text: &str) -> bool {
    !template_names(text).is_empty()
}

/// Single-pass replacement: substituted text is never scanned again.
fn replace_templates(text: &str, mut resolve: impl FnMut(&str) -> String) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    let mut chunk_start = 0;
    while i < bytes.len() {
        if bytes[i] == b'{' && i + 1 < bytes.len() && bytes[i + 1].is_ascii_alphabetic() {
            let start = i + 1;
            let mut j = start + 1;
            while j < bytes.len() && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_') {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'}' {
                out.push_str(&text[chunk_start..i]);
                out.push_str(&resolve(&text[start..j]));
                i = j + 1;
                chunk_start = i;
                continue;
            }
        }
        i += 1;
    }
    out.push_str(&text[chunk_start..]);
    out
}

fn fill_text(text: &str, vars: &RuleVars, id: &str, other: &str) -> String {
    replace_templates(text, |name| {
        if name == "id" {
            id.to_string()
        } else if name == "other" {
            other.to_string()
        } else {
            vars.get(name).map(format_scalar).unwrap_or_default()
        }
    })
}

fn collect_texts<'a>(value: &'a Value, path: &str, out: &mut Vec<(String, &'a str)>) {
    match value {
        Value::String(s) => out.push((path.to_string(), s.as_str())),
        Value::Array(arr) => {
            for (i, item) in arr.iter().enumerate() {
                collect_texts(item, &format!("{path}[{i}]"), out);
            }
        }
        Value::Object(obj) => {
            for (key, item) in obj {
                collect_texts(item, &format!("{path}.{key}"), out);
            }
        }
        _ => {}
    }
}

fn map_texts(value: &Value, path: &str, f: &mut impl FnMut(&str, &str) -> String) -> Value {
    match value {
        Value::String(s) => Value::String(f(s, path)),
        Value::Array(arr) => Value::Array(
            arr.iter()
                .enumerate()
                .map(|(i, item)| map_texts(item, &format!("{path}[{i}]"), f))
                .collect(),
        ),
        Value::Object(obj) => {
            let mut out = Map::new();
            for (key, item) in obj {
                out.insert(key.clone(), map_texts(item, &format!("{path}.{key}"), f));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

fn check_templates(value: &Value, path: &str, when: &When, vars: &RuleVars) -> Result<bool, RuleError> {
    let mut texts = Vec::new();
    collect_texts(value, path, &mut texts);
    let mut found = false;
    for (at, text) in texts {
        for name in template_names(text) {
            found = true;
            if name == "id" || name == "other" {
                let no_entity = when.event == "start" || when.event == "timer";
                if no_entity || (name == "other" && (when.event == "grab" || when.event == "release")) {
                    return Err(fail(
                        &at,
                        &format!("{{{name}}} is not there in a \"{}\" event", when.event),
                    ));
                }
            } else if !vars.contains_key(name) {
                return Err(declared(Some(&Value::String(name.to_string())), &at, vars).unwrap_err());
            }
        }
    }
    Ok(found)
}

/// Checks a templated value against initial variable values, retrying sample fillers (`"a"`, `"0"`, `"#000000"`)
/// for paths whose text contains templates when initial values do not fit the target field type.
fn check_filled<T>(
    value: &Value,
    root: &str,
    vars: &RuleVars,
    check: impl Fn(&Value) -> Result<T, RuleError>,
) -> Result<(), RuleError> {
    let mut tries: BTreeMap<String, usize> = BTreeMap::new();
    let mut texts = Vec::new();
    collect_texts(value, root, &mut texts);
    let fillers = |text: &str| -> [String; 4] {
        [
            fill_text(text, vars, "x", "x"),
            replace_templates(text, |_| "a".to_string()),
            replace_templates(text, |_| "0".to_string()),
            replace_templates(text, |_| "#000000".to_string()),
        ]
    };
    loop {
        let filled = map_texts(value, root, &mut |text, path| {
            let idx = tries.get(path).copied().unwrap_or(0);
            fillers(text)[idx].clone()
        });
        match check(&filled) {
            Ok(_) => return Ok(()),
            Err(err) => {
                let blamed = texts.iter().find(|(path, text)| {
                    err.message.starts_with(&format!("{path}:")) && has_template(text)
                });
                if let Some((path, text)) = blamed {
                    let next = tries.get(path).copied().unwrap_or(0) + 1;
                    if next < fillers(text).len() {
                        tries.insert(path.clone(), next);
                        continue;
                    }
                }
                return Err(err);
            }
        }
    }
}

fn within<T>(
    at: &str,
    root: &str,
    value: &Value,
    vars: &RuleVars,
    check: impl Fn(&Value) -> Result<T, RuleError>,
) -> Result<(), RuleError> {
    check_filled(value, root, vars, check)
        .map_err(|err| RuleError::new(err.code, format!("{at}: {}", err.message)))
}

fn parse_action(v: &Value, path: &str, when: &When, vars: &RuleVars) -> Result<Action, RuleError> {
    let obj = as_object(v, path, None)?;
    if obj.len() != 1 {
        let got = if obj.is_empty() {
            "none".to_string()
        } else {
            obj.keys()
                .map(|k| show(&Value::String(k.clone())))
                .collect::<Vec<_>>()
                .join(", ")
        };
        return Err(fail(
            path,
            &format!(
                "must have exactly one of {}, as in {{ \"add\": {{ \"score\": 1 }} }}; got {got}",
                ACTIONS.join(", ")
            ),
        ));
    }
    let (kind, args) = obj.iter().next().unwrap();
    if !ACTIONS.contains(&kind.as_str()) {
        return Err(fail(
            path,
            &format!(
                "must have exactly one of {}, as in {{ \"add\": {{ \"score\": 1 }} }}; got {}",
                ACTIONS.join(", "),
                show(&Value::String(kind.clone()))
            ),
        ));
    }
    let at = format!("{path}.{kind}");
    if kind == "set" || kind == "add" {
        let entries = as_object(args, &at, None)?;
        if entries.is_empty() {
            return Err(fail(
                &at,
                &format!("must name a variable, as in {{ \"{kind}\": {{ \"score\": 1 }} }}"),
            ));
        }
        if kind == "set" {
            let mut values = Vec::with_capacity(entries.len());
            for (name, raw) in entries {
                declared(Some(&Value::String(name.clone())), &at, vars)?;
                let scalar = as_scalar(raw, &format!("{at}.{name}"))?;
                check_templates(raw, &format!("{at}.{name}"), when, vars)?;
                values.push((name.clone(), scalar));
            }
            return Ok(Action::Set(values));
        } else {
            let mut values = Vec::with_capacity(entries.len());
            for (name, raw) in entries {
                declared(Some(&Value::String(name.clone())), &at, vars)?;
                let scalar = as_scalar(raw, &format!("{at}.{name}"))?;
                let RuleScalar::Number(delta) = scalar else {
                    return Err(fail(
                        &format!("{at}.{name}"),
                        &format!("must be a number to add, got {}", show(raw)),
                    ));
                };
                if !matches!(vars.get(name), Some(RuleScalar::Number(_))) {
                    let start = vars
                        .get(name)
                        .map(show_rule_scalar)
                        .unwrap_or_else(|| "undefined".to_string());
                    return Err(fail(
                        &format!("{at}.{name}"),
                        &format!("\"{name}\" is not a number: it starts as {start}"),
                    ));
                }
                values.push((name.clone(), delta));
            }
            return Ok(Action::Add(values));
        }
    }

    let op = RuleOp::parse(kind).unwrap();
    let templated = check_templates(args, &at, when, vars)?;
    match op {
        RuleOp::Update => {
            let fields = as_object(args, &at, Some(&["id", "patch"]))?;
            let id = fields.get("id").unwrap_or(&Value::Null);
            let patch = fields.get("patch").unwrap_or(&Value::Null);
            within(&at, "id", id, vars, |filled| as_id(filled, "id"))?;
            within(&at, "patch", patch, vars, validate_patch)?;
        }
        RuleOp::Spawn => {
            within(&at, "entity", args, vars, validate_entity_spec)?;
        }
        RuleOp::Physics => {
            within(&at, "physics", args, vars, validate_physics_config)?;
        }
        RuleOp::Emit => {
            within(&at, "event", args, vars, check_emit)?;
        }
        RuleOp::Say => match args.as_str() {
            Some(s) if !s.trim().is_empty() && s.chars().count() <= SAY_MAX_CHARS => {}
            _ => {
                return Err(fail(
                    &at,
                    &format!("must be text of 1 to {SAY_MAX_CHARS} characters, got {}", show(args)),
                ));
            }
        },
        RuleOp::Remove | RuleOp::Reset | RuleOp::Play | RuleOp::Stop => {
            if !args.is_string() {
                return Err(fail(
                    &at,
                    &format!(
                        "must be the id of an entity, as in {{ \"{kind}\": \"ball\" }}, got {}",
                        show(args)
                    ),
                ));
            }
            within(&at, "id", args, vars, |filled| as_id(filled, "id"))?;
        }
    }
    Ok(Action::Call {
        op,
        args: args.clone(),
        templated,
    })
}

/// Validates and compiles a table rule list against its declared initial variables.
pub fn parse_rules(v: &Value, vars: &RuleVars) -> Result<Vec<Rule>, RuleError> {
    let list = as_list(v, "rules", RULES_MAX_RULES, "rules")?;
    if list.is_empty() {
        return Err(fail(
            "rules",
            "is empty; give at least one { \"when\": …, \"do\": [ … ] }",
        ));
    }
    let bytes = serde_json::to_string(v)
        .map_err(|e| RuleError::internal(format!("serializing rules: {e}")))?
        .len();
    if bytes > RULES_MAX_SOURCE_BYTES {
        return Err(RuleError::limit(format!(
            "rules are {bytes} bytes of JSON; at most {RULES_MAX_SOURCE_BYTES} are allowed"
        )));
    }
    let mut rules = Vec::with_capacity(list.len());
    for (i, entry) in list.iter().enumerate() {
        let path = format!("rules[{i}]");
        let obj = as_object(entry, &path, Some(&["when", "if", "do"]))?;
        let when = parse_when(obj.get("when").unwrap_or(&Value::Null), &format!("{path}.when"))?;
        let conditions = match obj.get("if") {
            None => Vec::new(),
            Some(raw) => {
                let cond_list = as_list(raw, &format!("{path}.if"), RULES_MAX_CONDITIONS, "conditions")?;
                let mut out = Vec::with_capacity(cond_list.len());
                for (k, c) in cond_list.iter().enumerate() {
                    out.push(parse_condition(c, &format!("{path}.if[{k}]"), vars)?);
                }
                out
            }
        };
        let action_list = as_list(
            obj.get("do").unwrap_or(&Value::Null),
            &format!("{path}.do"),
            RULES_MAX_ACTIONS,
            "actions",
        )?;
        if action_list.is_empty() {
            return Err(fail(
                &format!("{path}.do"),
                "is empty; give at least one action",
            ));
        }
        let mut actions = Vec::with_capacity(action_list.len());
        for (k, a) in action_list.iter().enumerate() {
            actions.push(parse_action(a, &format!("{path}.do[{k}]"), &when, vars)?);
        }
        rules.push(Rule {
            when,
            conditions,
            actions,
        });
    }
    Ok(rules)
}

// --- Running ---

fn fits(when: &When, e: &RuleEvent) -> bool {
    (when.id.is_none() || when.id == e.event.id)
        && (when.other.is_none() || when.other == e.event.other)
        && (when
            .tag
            .as_ref()
            .is_none_or(|t| e.tags.iter().any(|x| x == t)))
        && (when
            .other_tag
            .as_ref()
            .is_none_or(|t| e.other_tags.iter().any(|x| x == t)))
        && (when.peer_id.is_none() || when.peer_id == e.event.peer_id)
}

/// Returns the event as the rule sees it, or `None` if it does not match.
/// For `contact`, also checks with `id`/`other` (and their tags) swapped.
pub fn match_event(when: &When, e: &RuleEvent) -> Option<RuleEvent> {
    if when.event != e.event.name {
        return None;
    }
    if fits(when, e) {
        return Some(e.clone());
    }
    if when.event != "contact" {
        return None;
    }
    let turned = RuleEvent {
        event: WorldEvent {
            name: e.event.name.clone(),
            id: e.event.other.clone(),
            other: e.event.id.clone(),
            peer_id: e.event.peer_id,
            data: e.event.data.clone(),
        },
        tags: e.other_tags.clone(),
        other_tags: e.tags.clone(),
    };
    fits(when, &turned).then_some(turned)
}

fn holds(cond: &Condition, vars: &RuleVars) -> bool {
    let Some(have) = vars.get(&cond.var) else {
        return false;
    };
    match cond.op {
        CondOp::Eq => have == &cond.value,
        CondOp::Ne => have != &cond.value,
        CondOp::Lt | CondOp::Le | CondOp::Gt | CondOp::Ge => {
            let (RuleScalar::Number(a), RuleScalar::Number(b)) = (have, &cond.value) else {
                return false;
            };
            match cond.op {
                CondOp::Lt => a < b,
                CondOp::Le => a <= b,
                CondOp::Gt => a > b,
                CondOp::Ge => a >= b,
                _ => unreachable!(),
            }
        }
    }
}

/// Checks a rule's conditions against the current variables and executes its actions in order.
pub fn run_rule(rule: &Rule, index: usize, event: Option<&WorldEvent>, ctx: &mut impl TableContext) {
    if !rule.conditions.iter().all(|c| holds(c, ctx.vars_mut())) {
        return;
    }
    let id = event.and_then(|e| e.id.as_deref()).unwrap_or("");
    let other = event.and_then(|e| e.other.as_deref()).unwrap_or("");
    for (k, action) in rule.actions.iter().enumerate() {
        match action {
            Action::Set(entries) => {
                let where_path = format!("rules[{index}].do[{k}].set");
                for (name, value) in entries {
                    let next = match value {
                        RuleScalar::String(s) => {
                            RuleScalar::String(fill_text(s, ctx.vars_mut(), id, other))
                        }
                        other_scalar => other_scalar.clone(),
                    };
                    if let RuleScalar::String(ref s) = next {
                        if s.chars().count() > RULES_MAX_VAR_CHARS {
                            ctx.log(format!(
                                "{where_path}: \"{name}\" would be longer than {RULES_MAX_VAR_CHARS} characters; left as it was"
                            ));
                            continue;
                        }
                    }
                    ctx.vars_mut().insert(name.clone(), next);
                }
            }
            Action::Add(entries) => {
                let where_path = format!("rules[{index}].do[{k}].add");
                for (name, delta) in entries {
                    let next = match ctx.vars_mut().get(name) {
                        Some(RuleScalar::Number(have)) => {
                            let sum = have + delta;
                            if sum.is_finite() {
                                Some(sum)
                            } else {
                                None
                            }
                        }
                        _ => None,
                    };
                    match next {
                        Some(sum) => {
                            ctx.vars_mut().insert(name.clone(), RuleScalar::Number(sum));
                        }
                        None => {
                            let current = ctx
                                .vars_mut()
                                .get(name)
                                .map(show_rule_scalar)
                                .unwrap_or_else(|| "undefined".to_string());
                            ctx.log(format!(
                                "{where_path}: \"{name}\" is {current}, which cannot be added to"
                            ));
                        }
                    }
                }
            }
            Action::Call {
                op,
                args,
                templated,
            } => {
                let where_path = format!("rules[{index}].do[{k}].{}", op.as_str());
                let resolved = if *templated {
                    let vars_snapshot = ctx.vars_mut().clone();
                    map_texts(args, "", &mut |text, _| {
                        fill_text(text, &vars_snapshot, id, other)
                    })
                } else {
                    args.clone()
                };
                ctx.act(*op, resolved, &where_path);
            }
        }
    }
}
