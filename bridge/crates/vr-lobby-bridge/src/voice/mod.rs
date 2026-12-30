//! The agents' voices. What an agent says is shown in writing first, then turned into sound by the
//! backend of `[tts]` and sent to the page, which plays it from where the agent's body has its
//! head. A voice that fails undoes nothing: it is only logged.

mod pick;
pub(crate) mod section;
mod sentences;
mod serve;
mod speaker;
mod text;
mod wav;
mod wyoming;

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, RwLock};
use std::time::Duration;

use base64::Engine;
use serde_json::{Value, json};
use tokio::time::Instant;
use vr_lobby_bridge_proto::HOSTED_AGENT_ID;
use vr_lobby_bridge_proto::v2_page::AgentRef;

pub use self::pick::{SAMPLE_WORDS, answer, sample, set, tell};
pub use self::section::{TtsProtocol, TtsSection};
pub use self::sentences::Sentences;
pub use self::serve::speech;
pub use self::speaker::{MAX_VOICE_BYTES, Sound, Speaker};
pub use self::text::{MAX_SPOKEN_CHARS, contains_link, spoken_text};
use crate::hub::Hub;
use crate::mcp::{Call, ToolOutcome, json_result};
use crate::page_link::{OP_TIMEOUT, PageError};

/// So many answers may wait for their turn. One more, and the oldest that waits is left unsaid.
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

/// How fast a voice reads, where the page does not say how long a sound is.
const CHARS_PER_SECOND: f64 = 15.0;

struct Said {
    /// The answer these words are of.
    answer: u64,
    words: String,
    agent: AgentRef,
    convo: Option<String>,
}

#[derive(Default)]
struct Queue {
    waiting: VecDeque<Said>,
    /// Whether somebody is saying them, one after another.
    busy: bool,
    /// Outlasts whoever says them: the next of an answer is often written only after the queue
    /// has run empty, and is paced all the same.
    playing: Option<Playing>,
}

impl Queue {
    /// Words of an answer that waits go with it, as one sound. An answer too many pushes out the
    /// oldest, all of it.
    fn add(&mut self, said: Said) {
        if let Some(last) = self.waiting.back_mut()
            && last.answer == said.answer
        {
            last.words.push(' ');
            last.words.push_str(&said.words);
            return;
        }
        self.waiting.push_back(said);
        while self.answers() > MAX_WAITING
            && let Some(oldest) = self.waiting.front().map(|s| s.answer)
        {
            self.waiting.retain(|s| s.answer != oldest);
        }
    }

    /// When the first that waits may be made; `None` for at once.
    fn due(&self, now: Instant) -> Option<Instant> {
        let said = self.waiting.front()?;
        let playing = self.playing.as_ref().filter(|p| p.answer == said.answer)?;
        let due = playing.until.checked_sub(playing.lead)?;
        (due > now).then_some(due)
    }

    /// The page was just given `seconds` of an answer to play, `took` after they were asked for.
    fn played(&mut self, answer: u64, seconds: f64, took: Duration, now: Instant) {
        let from = self
            .playing
            .as_ref()
            .filter(|p| p.answer == answer)
            .map_or(now, |p| p.until.max(now));
        self.playing = Some(Playing {
            answer,
            until: from + Duration::from_secs_f64(seconds),
            lead: took.mul_f64(1.5) + Duration::from_millis(500),
        });
    }

    /// How many answers wait; what is of one stands together.
    fn answers(&self) -> usize {
        let mut last = None;
        self.waiting
            .iter()
            .filter(|s| last.replace(s.answer) != Some(s.answer))
            .count()
    }
}

/// The sound the page has last of an answer: the next of it is made shortly before this one ends.
/// Until then what is written is gathered, and the page, which keeps only a few sounds, is not
/// given more than it can hold.
struct Playing {
    answer: u64,
    until: Instant,
    /// How long before the end the next one has to be begun: what the last one took to make.
    lead: Duration,
}

#[derive(Default)]
pub struct Voices {
    speaker: RwLock<Option<Arc<Speaker>>>,
    queue: Mutex<Queue>,
    /// The voice of a puppet that has one of its own, by the puppet's id. Kept here, not by the
    /// page, and only while the bridge runs.
    puppets: Mutex<HashMap<String, String>>,
    /// The samples the player asked for on the page (`pick.rs`).
    sampling: Mutex<pick::Sampling>,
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

    fn sampling(&self) -> MutexGuard<'_, pick::Sampling> {
        self.sampling.lock().unwrap_or_else(|e| e.into_inner())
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
/// One thing at a time, in the order it was said; the first sentence by itself, to be heard sooner.
pub fn aloud(hub: &Arc<Hub>, words: &str, agent: AgentRef, convo: Option<String>) {
    let (answer, parts) = Sentences::split(words);
    let mut parts = parts.into_iter();
    let (Some(first), rest) = (parts.next(), parts.next()) else {
        return;
    };
    if !can_speak(hub, &agent, convo.as_deref()) {
        return;
    }
    let mut queue = hub.voices.queue();
    queue.add(Said {
        answer,
        words: first,
        agent: agent.clone(),
        convo: convo.clone(),
    });
    start(hub, &mut queue);
    // Kept apart from the first even while that one still waits.
    if let Some(words) = rest {
        queue.waiting.push_back(Said {
            answer,
            words,
            agent,
            convo,
        });
    }
}

/// The bridge has a voice, or the persona that is heard has one of its own.
fn can_speak(hub: &Hub, agent: &AgentRef, convo: Option<&str>) -> bool {
    hub.voices.speaker().is_some()
        || (agent.id == HOSTED_AGENT_ID && convo.is_some_and(|c| hub.personas.has_voice(c)))
}

/// The next sentences of an answer that is still being written.
pub fn aloud_part(
    hub: &Arc<Hub>,
    answer: u64,
    words: String,
    agent: AgentRef,
    convo: Option<String>,
) {
    if !can_speak(hub, &agent, convo.as_deref()) {
        return;
    }
    let mut queue = hub.voices.queue();
    queue.add(Said {
        answer,
        words,
        agent,
        convo,
    });
    start(hub, &mut queue);
}

/// What still waits of an answer is not said: it was stopped, or the agent says its own.
pub fn hush(hub: &Hub, answer: u64) {
    hub.voices.queue().waiting.retain(|s| s.answer != answer);
}

fn start(hub: &Arc<Hub>, queue: &mut Queue) {
    if !queue.busy {
        queue.busy = true;
        tokio::spawn(say_all(hub.clone()));
    }
}

async fn say_all(hub: Arc<Hub>) {
    loop {
        let (next, wait) = {
            let mut queue = hub.voices.queue();
            match queue.due(Instant::now()) {
                Some(due) => (None, Some(due)),
                None => {
                    let next = queue.waiting.pop_front();
                    queue.busy = next.is_some();
                    (next, None)
                }
            }
        };
        // It stays in the queue meanwhile, where more of its answer joins it.
        if let Some(due) = wait {
            tokio::time::sleep_until(due).await;
            continue;
        }
        let Some(said) = next else { return };
        let answer = said.answer;
        let asked = Instant::now();
        if let Some(seconds) = say(&hub, said).await {
            let now = Instant::now();
            hub.voices.queue().played(answer, seconds, now - asked, now);
        }
    }
}

/// The words in the bridge's usual voice, or in that of the speaker's body. `None`: there is none.
async fn usual_sound(
    hub: &Hub,
    words: &str,
    agent: &AgentRef,
    convo: Option<&str>,
) -> Option<Result<Sound, String>> {
    let speaker = hub.voices.speaker()?;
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
        return None;
    }
    // One that cannot be spoken in, after a changed configuration, is as good as none.
    let voice = own.as_deref().filter(|v| speaker.refuses(v).is_none());
    Some(speaker.synthesize(words, voice.or(speaker.usual())).await)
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

/// How many seconds the page was given to play; `None` when nothing came of it.
async fn say(hub: &Hub, said: Said) -> Option<f64> {
    let Said {
        words,
        agent,
        convo,
        ..
    } = said;
    let convo = convo.as_deref();
    let persona = match convo.filter(|_| agent.id == HOSTED_AGENT_ID) {
        Some(convo) => hub.personas.speak(hub, &words, convo).await,
        None => None,
    };
    let made = match persona {
        Some(made) => made,
        None => usual_sound(hub, &words, &agent, convo).await?,
    };
    if !hub.page.connected() {
        return None;
    }
    let sound = match made {
        Ok(sound) => sound,
        Err(error) => {
            tracing::warn!("it could not be spoken: {error}");
            return None;
        }
    };
    let args = json!({
        "audio_b64": base64::engine::general_purpose::STANDARD.encode(&sound.audio),
        "mime": sound.mime,
        "agent": agent,
    });
    let args = of_caller(args, &agent.id, convo);
    match hub.page.request("speak", args, OP_TIMEOUT).await {
        // A player who does not listen is not told how long it is; the friend may be listening.
        Ok(result) => Some(
            result["seconds"]
                .as_f64()
                .filter(|s| (0.0..600.0).contains(s))
                .unwrap_or(words.chars().count() as f64 / CHARS_PER_SECOND),
        ),
        Err(error) => {
            tracing::info!("the page could not play what was said: {}", error.message);
            None
        }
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
    // The page's picker shows what the agent chose.
    pick::tell(call.hub);
    let voice = voice.or(speaker.usual());
    Ok(json_result(&json!({ "puppet": puppet, "voice": voice })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn said(answer: u64) -> Said {
        Said {
            answer,
            words: "Words.".into(),
            agent: AgentRef {
                id: "a".into(),
                name: "A".into(),
            },
            convo: None,
        }
    }

    #[test]
    fn what_is_written_after_the_queue_ran_empty_is_still_paced() {
        let now = Instant::now();
        let mut queue = Queue::default();
        queue.played(1, 8.0, Duration::from_secs(1), now);
        queue.add(said(1));
        assert_eq!(queue.due(now), Some(now + Duration::from_secs(6)));
        assert_eq!(queue.due(now + Duration::from_secs(7)), None);
        queue.waiting.clear();
        queue.add(said(2));
        assert_eq!(queue.due(now), None);
    }
}
