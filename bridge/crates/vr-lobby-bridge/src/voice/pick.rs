//! The player's own choice of a puppet's voice, made on the page (`voice.*` frames): the same
//! choice an agent makes with `puppet_voice`, and a short sample of a voice to compare by. The
//! bridge keeps no more than before: which puppet has which voice, while it runs. What a player
//! chose for good is the page's to remember and to say again.

use std::sync::Arc;

use base64::Engine;
use vr_lobby_bridge_proto::v2_page::BridgeMessage;
use vr_lobby_bridge_proto::voice_pick::{VoiceSound, VoiceState};

use super::Voices;
use crate::hub::Hub;

/// What a sample says. Fixed, so that a page cannot have anything else said through this.
pub const SAMPLE_WORDS: &str = "Hello! This is how I sound in this voice.";

/// So many puppets may have a voice of their own: more than there can be puppets.
const MAX_OWN_VOICES: usize = 64;

/// A sample that is being made, and the one that is to be made after it.
#[derive(Default)]
pub(super) struct Sampling {
    busy: bool,
    next: Option<Asked>,
}

struct Asked {
    page: u64,
    id: String,
    voice: Option<String>,
}

impl Voices {
    /// What there is to choose from and what was chosen, for the page.
    pub fn state(&self, problem: Option<String>) -> VoiceState {
        let Some(speaker) = self.choosing() else {
            return VoiceState {
                problem,
                ..VoiceState::default()
            };
        };
        let usual = speaker.usual().map(str::to_owned);
        let mut voices: Vec<String> = usual.iter().cloned().collect();
        for name in speaker.voices().unwrap_or_default() {
            if !voices.contains(name) {
                voices.push(name.clone());
            }
        }
        VoiceState {
            available: true,
            // Only the usual one: nothing is listed.
            voices: if speaker.voices().is_some() {
                voices
            } else {
                Vec::new()
            },
            usual,
            puppets: self.puppets().clone().into_iter().collect(),
            problem,
        }
    }
}

/// Tells a page that knows the frames how the voices stand now.
pub fn tell(hub: &Hub) {
    if hub.page.takes_voices() {
        answer(hub, None);
    }
}

/// `voice.get`, and what follows every `voice.set`.
pub fn answer(hub: &Hub, problem: Option<String>) {
    hub.page.notify(&BridgeMessage::VoiceState {
        state: hub.voices.state(problem),
    });
}

/// `voice.set`: the player gives a puppet a voice, or the usual one again.
pub fn set(hub: &Hub, puppet: &str, voice: Option<&str>) {
    answer(hub, change(hub, puppet, voice).err());
}

fn change(hub: &Hub, puppet: &str, voice: Option<&str>) -> Result<(), String> {
    let voices = &hub.voices;
    let Some(speaker) = voices.speaker() else {
        return Err("Your lobby bridge has no voice set up.".into());
    };
    if puppet.is_empty() || puppet.len() > 64 || puppet.chars().any(char::is_control) {
        return Err("That is no puppet.".into());
    }
    let mut own = voices.puppets();
    let Some(voice) = voice else {
        own.remove(puppet);
        return Ok(());
    };
    if let Some(why) = speaker.refuses(voice) {
        return Err(why);
    }
    if own.len() >= MAX_OWN_VOICES && !own.contains_key(puppet) {
        return Err("Too many puppets have a voice of their own.".into());
    }
    own.insert(puppet.into(), voice.into());
    Ok(())
}

/// `voice.sample`: one is made at a time. A newer one takes the place of one that waits, which
/// is answered as replaced, so presses do not pile up.
pub fn sample(hub: &Arc<Hub>, page: u64, id: String, voice: Option<String>) {
    let asked = Asked { page, id, voice };
    let replaced = {
        let mut sampling = hub.voices.sampling();
        if !sampling.busy {
            sampling.busy = true;
            tokio::spawn(sample_all(hub.clone(), asked));
            return;
        }
        sampling.next.replace(asked)
    };
    if let Some(old) = replaced {
        sound(hub, &old, Err("replaced by a newer sample".into()));
    }
}

async fn sample_all(hub: Arc<Hub>, first: Asked) {
    let mut asked = first;
    loop {
        let made = make(&hub, asked.voice.as_deref()).await;
        sound(&hub, &asked, made);
        let mut sampling = hub.voices.sampling();
        match sampling.next.take() {
            Some(next) => asked = next,
            None => {
                sampling.busy = false;
                return;
            }
        }
    }
}

async fn make(hub: &Hub, voice: Option<&str>) -> Result<(String, String), String> {
    let Some(speaker) = hub.voices.speaker() else {
        return Err("Your lobby bridge has no voice set up.".into());
    };
    if let Some(why) = voice.and_then(|v| speaker.refuses(v)) {
        return Err(why);
    }
    let sound = speaker
        .synthesize(SAMPLE_WORDS, voice.or(speaker.usual()))
        .await?;
    let audio = base64::engine::general_purpose::STANDARD.encode(&sound.audio);
    Ok((audio, sound.mime.to_string()))
}

/// Answers the page that asked, if it is still the page.
fn sound(hub: &Hub, asked: &Asked, made: Result<(String, String), String>) {
    if !hub.page.is_current(asked.page) {
        return;
    }
    let (audio_b64, mime, error) = match made {
        Ok((audio, mime)) => (Some(audio), Some(mime), None),
        Err(error) => (None, None, Some(error)),
    };
    hub.page.notify(&BridgeMessage::VoiceSound {
        sound: VoiceSound {
            id: asked.id.chars().take(64).collect(),
            audio_b64,
            mime,
            error,
        },
    });
}
