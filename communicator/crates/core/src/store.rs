//! The latest value of every metric, each there or not there with a reason.

use crate::metric::{id, MetricDef, WireType, SHORT_STRING_MAX};
use crate::reason::Reason;
use crate::registry;

/// Values of [`id::LOBBY_STATE`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum LobbyState {
    /// No friend's link and no lobby of our own.
    #[default]
    Off = 0,
    Reaching = 1,
    Waiting = 2,
    Connecting = 3,
    Connected = 4,
}

impl LobbyState {
    pub fn from_code(code: i64) -> Self {
        match code {
            1 => Self::Reaching,
            2 => Self::Waiting,
            3 => Self::Connecting,
            4 => Self::Connected,
            _ => Self::Off,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    F32(f32),
    I32(i32),
    Enum(u32),
    Text(String),
}

#[derive(Clone, Debug)]
pub struct MetricValue {
    /// `Err` says why there is none.
    pub value: Result<Value, Reason>,
    /// Seconds on the monotonic clock of the last write; negative when never.
    pub sampled_at: f64,
}

impl MetricValue {
    pub fn ok(&self) -> bool {
        self.value.is_ok()
    }

    pub fn reason(&self) -> Reason {
        self.value.as_ref().err().copied().unwrap_or(Reason::None)
    }
}

/// One value per registry entry. Setters check the wire type, so a source cannot store the wrong one by mistake.
pub struct MetricStore {
    defs: &'static [MetricDef],
    values: Vec<MetricValue>,
    index: std::collections::HashMap<u16, usize>,
}

impl Default for MetricStore {
    fn default() -> Self {
        Self::new()
    }
}

impl MetricStore {
    pub fn new() -> Self {
        let defs = registry::registry();
        Self {
            defs,
            values: vec![MetricValue { value: Err(Reason::NotSampledYet), sampled_at: -1.0 }; defs.len()],
            index: defs.iter().enumerate().map(|(i, d)| (d.id, i)).collect(),
        }
    }

    pub fn defs(&self) -> &'static [MetricDef] {
        self.defs
    }

    fn write(&mut self, id: u16, kind: Option<WireType>, value: Result<Value, Reason>, now: f64) -> bool {
        let Some(&i) = self.index.get(&id) else {
            return false;
        };
        if kind.is_some_and(|k| k != self.defs[i].kind) {
            return false;
        }
        self.values[i] = MetricValue { value, sampled_at: now };
        true
    }

    /// NaN is stored as not there, with `nan_reason`.
    pub fn set_f32_or(&mut self, id: u16, value: f64, now: f64, nan_reason: Reason) -> bool {
        let value = if value.is_nan() { Err(nan_reason) } else { Ok(Value::F32(value as f32)) };
        self.write(id, Some(WireType::F32), value, now)
    }

    pub fn set_f32(&mut self, id: u16, value: f64, now: f64) -> bool {
        self.set_f32_or(id, value, now, Reason::ReadFailed)
    }

    pub fn set_i32(&mut self, id: u16, value: i32, now: f64) -> bool {
        self.write(id, Some(WireType::I32), Ok(Value::I32(value)), now)
    }

    pub fn set_enum(&mut self, id: u16, value: u32, now: f64) -> bool {
        self.write(id, Some(WireType::Enum), Ok(Value::Enum(value)), now)
    }

    /// Cut to [`SHORT_STRING_MAX`] bytes, at a character's edge.
    pub fn set_text(&mut self, id: u16, value: &str, now: f64) -> bool {
        let mut end = value.len().min(SHORT_STRING_MAX);
        while !value.is_char_boundary(end) {
            end -= 1;
        }
        self.write(id, Some(WireType::ShortString), Ok(Value::Text(value[..end].to_string())), now)
    }

    pub fn set_na(&mut self, id: u16, reason: Reason, now: f64) -> bool {
        let reason = if reason == Reason::None { Reason::ReadFailed } else { reason };
        self.write(id, None, Err(reason), now)
    }

    pub fn get(&self, id: u16) -> Option<&MetricValue> {
        self.index.get(&id).map(|&i| &self.values[i])
    }

    pub fn f32_or(&self, id: u16, fallback: f64) -> f64 {
        match self.get(id).map(|v| &v.value) {
            Some(Ok(Value::F32(v))) => f64::from(*v),
            _ => fallback,
        }
    }

    pub fn f32(&self, id: u16) -> f64 {
        self.f32_or(id, f64::NAN)
    }

    /// An i32 or enum value.
    pub fn int(&self, id: u16) -> Option<i64> {
        match self.get(id).map(|v| &v.value) {
            Some(Ok(Value::I32(v))) => Some(i64::from(*v)),
            Some(Ok(Value::Enum(v))) => Some(i64::from(*v)),
            _ => None,
        }
    }

    pub fn int_or(&self, id: u16, fallback: i64) -> i64 {
        self.int(id).unwrap_or(fallback)
    }

    pub fn text(&self, id: u16) -> Option<&str> {
        match self.get(id).map(|v| &v.value) {
            Some(Ok(Value::Text(text))) => Some(text),
            _ => None,
        }
    }

    pub fn lobby_state(&self) -> LobbyState {
        LobbyState::from_code(self.int_or(id::LOBBY_STATE, 0))
    }

    /// One line per metric, for `--debug-dump`.
    pub fn dump(&self, now: f64) -> String {
        let mut out = String::new();
        for (def, v) in self.defs.iter().zip(&self.values) {
            let value = match &v.value {
                Err(reason) => format!("N/A ({})", reason.text()),
                Ok(Value::F32(x)) => format!("{x:.3} {}", def.unit),
                Ok(Value::I32(x)) => format!("{x} {}", def.unit),
                Ok(Value::Enum(x)) => format!("enum {x}"),
                Ok(Value::Text(x)) => format!("\"{x}\""),
            };
            let age = if v.sampled_at < 0.0 { "never".into() } else { format!("{:.1}s ago", now - v.sampled_at) };
            out.push_str(&format!(
                "{:>5} {:<34} {:<28} {:<10} {:<12} {}\n",
                def.id,
                def.name,
                value,
                def.owner.name(),
                def.source.name(),
                age
            ));
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn setters_check_the_type_and_nan_is_not_a_value() {
        let mut store = MetricStore::new();
        assert!(!store.set_i32(id::FRAME_APP_FPS, 72, 1.0));
        assert!(store.set_f32(id::FRAME_APP_FPS, 72.0, 1.0));
        assert_eq!(store.f32(id::FRAME_APP_FPS), 72.0);
        assert!(store.set_f32(id::FRAME_APP_FPS, f64::NAN, 2.0));
        assert_eq!(store.get(id::FRAME_APP_FPS).unwrap().reason(), Reason::ReadFailed);
        assert!(store.set_text(id::SCENE_APP_NAME, &"é".repeat(40), 2.0));
        assert_eq!(store.text(id::SCENE_APP_NAME).unwrap().len(), 30);
    }
}
