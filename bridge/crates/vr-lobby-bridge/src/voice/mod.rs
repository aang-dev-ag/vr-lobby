//! The agents' voices. What an agent says is shown in writing first, then turned into sound by the
//! backend of `[tts]` and sent to the page, which plays it from where the agent's body has its
//! head. A voice that fails undoes nothing: it is only logged.

pub(crate) mod section;
mod serve;
mod speaker;
mod text;
mod wav;
mod wyoming;

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, RwLock};

use base64::Engine;
use serde_json::{Value, json};
use vr_lobby_bridge_proto::v2_page::AgentRef;

pub use self::section::{TtsProtocol, TtsSection};
pub use self::serve::speech;
pub use self::speaker::{MAX_VOICE_BYTES, Sound, Speaker};
pub use self::text::{MAX_SPOKEN_CHARS, spoken_text};
use crate::hub::Hub;
use crate::mcp::{Call, ToolOutcome, json_result};
use crate::page_link::{OP_TIMEOUT, PageError};

/// So many things said may wait for their turn. One more, and the oldest that waits is left unsaid.
const MAX_WAITING: usize = 3;

/// A voice's name, as an agent may give it: it becomes part of a command or a request, so nothing
/// that could be a path.
pub fn is_voice_name(name: &str) -> bool {
    name.len() <= 64
        && name.starts_with(|c: char| c.is_ascii_alphanumeric())
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

struct Said {
    words: String,
    agent: AgentRef,
    convo: Option<String>,
}

#[derive(Default)]
struct Queue {
    waiting: VecDeque<Said>,
    /// Whether somebody is saying them, one after another.
    busy: bool,
}

#[derive(Default)]
pub struct Voices {
    speaker: RwLock<Option<Arc<Speaker>>>,
    queue: Mutex<Queue>,
    /// The voice of a puppet that has one of its own, by the puppet's id. Kept here, not by the
    /// page, and only while the bridge runs.
    puppets: Mutex<HashMap<String, String>>,
}

impl Voices {
    pub fn set_speaker(&self, speaker: Option<Arc<Speaker>>) {
        let old = std::mem::replace(
            &mut *self.speaker.write().unwrap_or_else(|e| e.into_inner()),
            speaker,
        );
        if let Some(old) = old {
            old.close();
        }
    }

    fn speaker(&self) -> Option<Arc<Speaker>> {
        let speaker = self.speaker.read().unwrap_or_else(|e| e.into_inner());
        speaker.clone()
    }

    /// The speaker whose voices puppets can be given, if there is one.
    fn choosing(&self) -> Option<Arc<Speaker>> {
        self.speaker().filter(|s| s.per_puppet())
    }

    /// What `puppet_voice`'s description says of the voices there are; `None` where no puppet
    /// can have one of its own, and then the tool is not offered.
    pub(crate) fn choice(&self) -> Option<String> {
        self.choosing().map(|speaker| match speaker.voices() {
            Some(names) => format!(" The voices: {}.", names.join(", ")),
            None => " The player has not listed the voices: ask them for a name, which is tried as it is.".into(),
        })
    }

    fn puppets(&self) -> MutexGuard<'_, HashMap<String, String>> {
        self.puppets.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn queue(&self) -> MutexGuard<'_, Queue> {
        self.queue.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Forgets the voices of all puppets but those of `list`, an answer of `puppet_list`: a
    /// puppet that is gone takes its voice with it, as another may get its id.
    fn keep(&self, list: &Value) {
        if let Some(puppets) = list["puppets"].as_array() {
            self.puppets()
                .retain(|id, _| puppets.iter().any(|p| p["id"] == id.as_str()));
        }
    }
}

/// Says it aloud as well, if there is a voice. Not waited for: the words are on the page already.
/// One thing at a time, in the order it was said.
pub fn aloud(hub: &Arc<Hub>, words: &str, agent: AgentRef, convo: Option<String>) {
    if hub.voices.speaker().is_none() {
        return;
    }
    let words = spoken_text(words);
    if words.is_empty() {
        return;
    }
    let mut queue = hub.voices.queue();
    queue.waiting.push_back(Said {
        words,
        agent,
        convo,
    });
    if queue.waiting.len() > MAX_WAITING {
        queue.waiting.pop_front();
    }
    if !queue.busy {
        queue.busy = true;
        tokio::spawn(say_all(hub.clone()));
    }
}

async fn say_all(hub: Arc<Hub>) {
    loop {
        let next = {
            let mut queue = hub.voices.queue();
            let next = queue.waiting.pop_front();
            queue.busy = next.is_some();
            next
        };
        let Some(said) = next else { return };
        say(&hub, said).await;
    }
}

/// The arguments of an op, with the agent whose body it means: its id as `by`, and for the hosted
/// agent its conversation.
fn of_caller(mut args: Value, agent: &str, convo: Option<&str>) -> Value {
    args["by"] = json!(agent);
    if let Some(convo) = convo {
        args["convo"] = json!(convo);
    }
    args
}

async fn say(hub: &Hub, said: Said) {
    let Some(speaker) = hub.voices.speaker() else {
        return;
    };
    let Said {
        words,
        agent,
        convo,
    } = said;
    let convo = convo.as_deref();
    // The speaker's body may have a voice of its own. Which puppet that is, only the page knows.
    let mut own = None;
    if speaker.per_puppet() && !hub.voices.puppets().is_empty() {
        let args = of_caller(json!({}), &agent.id, convo);
        if let Ok(list) = hub.page.request("puppet_list", args, OP_TIMEOUT).await {
            hub.voices.keep(&list);
            own = list["yours"]
                .as_str()
                .and_then(|id| hub.voices.puppets().get(id).cloned());
        }
    }
    if !hub.page.connected() {
        return;
    }
    // One that cannot be spoken in, after a changed configuration, is as good as none.
    let voice = own.as_deref().filter(|v| speaker.refuses(v).is_none());
    let sound = match speaker.synthesize(&words, voice.or(speaker.usual())).await {
        Ok(sound) => sound,
        Err(error) => {
            tracing::warn!("it could not be spoken: {error}");
            return;
        }
    };
    let args = json!({
        "audio_b64": base64::engine::general_purpose::STANDARD.encode(&sound.audio),
        "mime": sound.mime,
        "agent": agent,
    });
    let args = of_caller(args, &agent.id, convo);
    if let Err(error) = hub.page.request("speak", args, OP_TIMEOUT).await {
        tracing::info!("the page could not play what was said: {}", error.message);
    }
}

async fn puppets_of(call: &Call<'_>) -> Result<Value, PageError> {
    let convo = call.panel.map(|p| p.convo.as_str());
    let args = of_caller(json!({}), call.agent, convo);
    call.hub.page.request("puppet_list", args, OP_TIMEOUT).await
}

/// The `puppet_list` tool: the page's answer, with each puppet's voice where it has one.
pub(crate) async fn puppet_list(call: &Call<'_>) -> ToolOutcome {
    let mut list = puppets_of(call).await?;
    let voices = &call.hub.voices;
    if voices.choosing().is_some() {
        voices.keep(&list);
        let own = voices.puppets();
        for puppet in list["puppets"].as_array_mut().into_iter().flatten() {
            if let Some(voice) = puppet["id"].as_str().and_then(|id| own.get(id)) {
                puppet["voice"] = json!(voice);
            }
        }
    }
    Ok(json_result(&list))
}

/// The `puppet_voice` tool.
pub(crate) async fn puppet_voice(call: &Call<'_>) -> ToolOutcome {
    let voices = &call.hub.voices;
    let Some(speaker) = voices.speaker() else {
        return Err(PageError::new("unavailable", "the bridge has no voice"));
    };
    let voice = call.str("voice");
    if let Some(why) = voice.and_then(|v| speaker.refuses(v)) {
        return Err(PageError::invalid(why));
    }
    let list = puppets_of(call).await?;
    let Some(puppet) = call.str("id").or_else(|| list["yours"].as_str()) else {
        return Err(PageError::new(
            "unavailable",
            "you have no body in the room, and named no puppet: give the id of one (puppet_list)",
        ));
    };
    let there = list["puppets"].as_array().into_iter().flatten();
    if !there.into_iter().any(|p| p["id"] == puppet) {
        return Err(PageError::new(
            "not_found",
            format!("your player has no puppet \"{puppet}\": see puppet_list"),
        ));
    }
    voices.keep(&list);
    match voice {
        Some(voice) => voices.puppets().insert(puppet.into(), voice.into()),
        None => voices.puppets().remove(puppet),
    };
    let voice = voice.or(speaker.usual());
    Ok(json_result(&json!({ "puppet": puppet, "voice": voice })))
}
