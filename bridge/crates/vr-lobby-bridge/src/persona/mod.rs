//! Personas (`docs/PERSONAS.md`). This bridge's owner declares what may be lent (`[offers]`); the
//! players share the recipes; and nothing of the owner's is used for a persona the owner has not
//! allowed. This module enforces that, whatever the page's shared panel says: the page is the
//! owner's own, but the other player reaches the bridge only through it, as `say` and `lend`.

mod approvals;
mod def;
mod mcp;
mod section;

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use base64::Engine;
use rmcp::model::{CallToolResult, ContentBlock, Tool};
use serde_json::{Map, Value};
use tokio::sync::{mpsc, oneshot};
use vr_lobby_bridge_proto::persona::{
    AgentOffer, Grant, LendCall, Lent, McpOffer, Offers, Person, Persona, Prompt, PromptKind,
    RunningPersona, ToolOffer, VoiceOffer,
};
use vr_lobby_bridge_proto::v2_page::{BridgeMessage, PageMessage, PageRequest, RequestSource};

use self::approvals::{Approvals, SELF};
pub use self::def::{digest, has_room_tool};
use self::mcp::McpServer;
pub use self::section::OffersSection;
use crate::config::{Config, ProviderSection};
use crate::hub::{Hub, now_ms};
use crate::paths::Paths;
use crate::secrets::OsKeyStore;
use crate::text::{clean_line, clip};
use crate::voice::{Sound, Speaker};

/// How long the other player's bridge has for a sentence or a tool call, which may wait for them
/// to press a button.
const BORROW_TIMEOUT: Duration = Duration::from_secs(90);
const PROMPT_TIMEOUT: Duration = Duration::from_secs(80);
const MAX_PROMPTS: usize = 4;
const MAX_SAY_TEXT: usize = 4000;
const MAX_LENT_TEXT: usize = 64 * 1024;
/// So many personas stand in the room at once, each with an agent process of its own.
pub const MAX_RUNNING: usize = 4;
/// Between the name of an offer and the name of its tool.
const SEPARATOR: &str = "__";

/// What the stage is told to do.
#[derive(Debug)]
pub enum Order {
    /// With `front`, the player started it and is taken to it.
    Start {
        running: Arc<Running>,
        front: bool,
    },
    Stop {
        id: String,
    },
}

/// A persona that runs here now.
#[derive(Debug)]
pub struct Running {
    pub persona: Persona,
    pub digest: String,
    /// The `[[providers]]` entry of the offered agent.
    pub provider: ProviderSection,
}

struct OfferedVoice {
    offer: VoiceOffer,
    speaker: Arc<Speaker>,
}

struct OfferedMcp {
    offer: McpOffer,
    server: Arc<McpServer>,
}

#[derive(Default)]
struct Offered {
    agents: Vec<(AgentOffer, ProviderSection)>,
    voices: Vec<OfferedVoice>,
    mcp: Vec<OfferedMcp>,
}

enum Waits {
    /// Allow this persona for this person, and start it where it runs here.
    Persona {
        persona: Box<Persona>,
        peer: Person,
    },
    Call {
        answer: oneshot::Sender<bool>,
    },
}

struct Pending {
    prompt: Prompt,
    waits: Waits,
}

#[derive(Default)]
struct State {
    offered: Offered,
    approvals: Approvals,
    own: String,
    friend: Option<Person>,
    prompts: VecDeque<Pending>,
    serial: u64,
    running: Vec<Arc<Running>>,
    /// The hosted conversation of each, by the persona's id.
    convos: HashMap<String, String>,
    /// What was asked of the friend's bridge and is not answered yet.
    borrows: HashMap<String, oneshot::Sender<Lent>>,
    /// Who starts and stops the hosted agent.
    stage: Option<mpsc::UnboundedSender<Order>>,
}

impl State {
    fn of_convo(&self, convo: &str) -> Option<&Arc<Running>> {
        let id = self.convos.iter().find(|(_, c)| *c == convo)?.0;
        self.running.iter().find(|r| &r.persona.id == id)
    }

    fn take_off(&mut self, id: &str) {
        let before = self.running.len();
        self.running.retain(|r| r.persona.id != id);
        self.convos.remove(id);
        if self.running.len() < before
            && let Some(stage) = &self.stage
        {
            let _ = stage.send(Order::Stop { id: id.to_owned() });
        }
    }
}

#[derive(Default)]
pub struct Personas {
    state: Mutex<State>,
}

fn name_of(owner: &str, own: &str) -> bool {
    owner == own || owner == SELF
}

fn friend_name(friend: &Person) -> String {
    let name = clean_line(&friend.name, 40);
    let short: String = friend.key.chars().take(6).collect();
    format!("{name} (key {short})")
}

/// The name a tool of an offer has among the bridge's own.
fn tool_name(borrowed: bool, offer: &str, tool: &str) -> Option<String> {
    let lead = if borrowed { "f_" } else { "" };
    let name = format!("{lead}{offer}{SEPARATOR}{tool}");
    (name.len() <= 64).then_some(name)
}

fn as_tool(name: String, offer: &ToolOffer, whose: &str) -> Option<Tool> {
    serde_json::from_value(serde_json::json!({
        "name": name,
        "description": format!("{whose} {}", offer.description),
        "inputSchema": offer.input_schema,
    }))
    .ok()
}

fn failed(why: impl Into<String>) -> CallToolResult {
    CallToolResult::error(vec![ContentBlock::text(why.into())])
}

impl Personas {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// It has not been stopped since its agent was started.
    pub fn is_up(&self, running: &Arc<Running>) -> bool {
        self.lock().running.iter().any(|r| Arc::ptr_eq(r, running))
    }

    pub fn set_stage(&self, stage: mpsc::UnboundedSender<Order>) {
        self.lock().stage = Some(stage);
    }

    /// The stage has opened the conversation `convo` for the persona `id`.
    pub fn placed(&self, hub: &Hub, id: &str, convo: &str) {
        self.lock().convos.insert(id.to_owned(), convo.to_owned());
        self.tell_state(hub);
    }

    /// Takes over what `[offers]` says now. The servers' tools are listed beside this; the page is
    /// told when they are there.
    pub fn configure(hub: &Arc<Hub>, config: &Config, paths: &Paths) {
        let section = &config.offers;
        let strip_env = config.secret_env_names();
        let mut offered = Offered::default();
        for agent in &section.agents {
            let Some(provider) = config.providers.iter().find(|p| p.id == agent.provider) else {
                continue;
            };
            let models = agent
                .models
                .clone()
                .or_else(|| provider.models.clone())
                .unwrap_or_default();
            offered.agents.push((
                AgentOffer {
                    id: agent.id.clone(),
                    name: clean_line(&agent.name, 80),
                    models,
                },
                provider.clone(),
            ));
        }
        for voice in &section.voices {
            let Some(tts) = voice.tts.as_ref().or(config.tts.as_ref()) else {
                continue;
            };
            match Speaker::new(tts, strip_env.clone(), paths, &OsKeyStore) {
                Ok(speaker) => offered.voices.push(OfferedVoice {
                    offer: VoiceOffer {
                        id: voice.id.clone(),
                        name: clean_line(&voice.name, 80),
                        voices: voice
                            .voices
                            .clone()
                            .or_else(|| tts.voices.clone())
                            .unwrap_or_default(),
                    },
                    speaker,
                }),
                Err(why) => tracing::warn!("offers.voices.{}: {why}", voice.id),
            }
        }
        for mcp in &section.mcp {
            offered.mcp.push(OfferedMcp {
                offer: McpOffer {
                    id: mcp.id.clone(),
                    name: clean_line(&mcp.name, 80),
                    tools: Vec::new(),
                    error: None,
                },
                server: Arc::new(McpServer::new(
                    mcp.clone(),
                    paths.clone(),
                    strip_env.clone(),
                )),
            });
        }
        let servers: Vec<Arc<McpServer>> = offered.mcp.iter().map(|m| m.server.clone()).collect();
        {
            let mut state = hub.personas.lock();
            state.offered = offered;
            state.approvals = Approvals::open(paths.dir.join("approvals.json"));
            let up: Vec<String> = state.running.iter().map(|r| r.persona.id.clone()).collect();
            for id in up {
                state.take_off(&id);
            }
            state.prompts.clear();
        }
        hub.personas.tell(hub);
        for server in servers {
            let hub = hub.clone();
            tokio::spawn(async move {
                let listed = server.tools().await;
                if let Err(why) = &listed {
                    tracing::warn!("offers.mcp.{}: {why}", server.section.id);
                }
                {
                    let mut state = hub.personas.lock();
                    let found = state
                        .offered
                        .mcp
                        .iter_mut()
                        .find(|m| Arc::ptr_eq(&m.server, &server));
                    let Some(found) = found else { return };
                    match listed {
                        Ok(tools) => found.offer.tools = tools,
                        Err(why) => found.offer.error = Some(why),
                    }
                }
                hub.personas.tell_offers(&hub);
            });
        }
    }

    fn offers(&self) -> Offers {
        let state = self.lock();
        Offers {
            agents: state.offered.agents.iter().map(|a| a.0.clone()).collect(),
            voices: state
                .offered
                .voices
                .iter()
                .map(|v| v.offer.clone())
                .collect(),
            mcp: state.offered.mcp.iter().map(|m| m.offer.clone()).collect(),
            room_tools: def::groups(),
        }
    }

    fn tell_offers(&self, hub: &Hub) {
        if hub.page.takes_personas() {
            hub.page.notify(&BridgeMessage::PersonaOffers {
                offers: self.offers(),
            });
        }
    }

    fn tell_state(&self, hub: &Hub) {
        if !hub.page.takes_personas() {
            return;
        }
        let (running, approvals) = {
            let state = self.lock();
            let running = state
                .running
                .iter()
                .map(|r| RunningPersona {
                    id: r.persona.id.clone(),
                    name: r.persona.name.clone(),
                    rev: r.persona.rev,
                    convo: state.convos.get(&r.persona.id).cloned(),
                })
                .collect();
            (running, state.approvals.all().to_vec())
        };
        hub.page
            .notify(&BridgeMessage::PersonaState { running, approvals });
    }

    fn tell_prompt(&self, hub: &Hub) {
        let prompt = self.lock().prompts.front().map(|p| p.prompt.clone());
        hub.page.notify(&BridgeMessage::PersonaPrompt { prompt });
    }

    /// Everything a page that has just connected is told.
    pub fn tell(&self, hub: &Hub) {
        self.tell_offers(hub);
        self.tell_state(hub);
    }

    /// The page is gone, and with it the session: what was allowed for it only is over.
    pub fn page_gone(&self) {
        let mut state = self.lock();
        state.friend = None;
        state.prompts.clear();
        state.borrows.clear();
        state.approvals.end_session();
    }

    fn notice(hub: &Hub, text: impl Into<String>) {
        hub.page
            .notify(&BridgeMessage::PersonaNotice { text: text.into() });
    }

    /// A `persona.*` frame of the page.
    pub fn frame(hub: &Arc<Hub>, message: PageMessage) {
        let personas = &hub.personas;
        match message {
            PageMessage::PersonaPeople { own, peer } => personas.people(hub, own, peer),
            PageMessage::PersonaAsk {
                persona,
                for_friend,
            } => personas.ask(hub, persona, for_friend),
            PageMessage::PersonaAnswer { id, allow, session } => {
                personas.answer(hub, id, allow, session);
            }
            PageMessage::PersonaRevoke {
                persona_id,
                digest,
                peer,
            } => {
                personas
                    .lock()
                    .approvals
                    .revoke(&persona_id, &digest, &peer);
                personas.stop_if_unallowed(hub);
                personas.tell_state(hub);
            }
            PageMessage::PersonaStart { persona } => personas.start(hub, persona, true),
            PageMessage::PersonaStop { persona_id } => personas.stop(hub, &persona_id),
            PageMessage::PersonaSay { persona_id, text } => personas.say(hub, &persona_id, &text),
            PageMessage::PersonaLend { req, persona, call } => {
                let hub = hub.clone();
                tokio::spawn(async move {
                    let lent = hub.personas.lend(&hub, req, persona, call).await;
                    hub.page.notify(&BridgeMessage::PersonaLent { lent });
                });
            }
            PageMessage::PersonaBorrowed { lent } => {
                if let Some(answer) = personas.lock().borrows.remove(&lent.req) {
                    let _ = answer.send(lent);
                }
            }
            _ => {}
        }
    }

    fn people(&self, hub: &Hub, own: String, peer: Option<Person>) {
        {
            let mut state = self.lock();
            let left = state
                .friend
                .as_ref()
                .is_some_and(|f| peer.as_ref().is_none_or(|p| p.key != f.key));
            state.own = own;
            state.friend = peer.filter(|p| p.key != state.own);
            if left {
                state.approvals.end_session();
                // Dropping what waits for a button answers it with no.
                state.prompts.clear();
                state.borrows.clear();
            }
        }
        self.stop_if_unallowed(hub);
        self.tell_state(hub);
        self.tell_prompt(hub);
    }

    /// Whether the persona uses anything this bridge offers.
    fn uses_ours(persona: &Persona, own: &str) -> bool {
        name_of(&persona.agent.owner, own)
            || persona
                .voice
                .as_ref()
                .is_some_and(|v| name_of(&v.owner, own))
            || persona.mcp.iter().any(|m| name_of(&m.owner, own))
    }

    /// What the owner reads before they allow it. Made here, from the persona and the offers, so
    /// that nothing the other player wrote about it gets in.
    fn describe(state: &State, persona: &Persona, peer: &Person) -> Result<Prompt, String> {
        let own = &state.own;
        let offered = &state.offered;
        let mut lines = Vec::new();
        let mut warnings = Vec::new();
        lines.push(if peer.key == SELF {
            "For: you.".to_owned()
        } else {
            format!("For: {}, who may then talk to it.", friend_name(peer))
        });
        if name_of(&persona.agent.owner, own) {
            let (offer, _) = offered
                .agents
                .iter()
                .find(|a| a.0.id == persona.agent.offer)
                .ok_or("this bridge does not offer that agent")?;
            let model = persona.agent.model.as_deref().unwrap_or("its usual model");
            if let Some(model) = &persona.agent.model
                && !offer.models.contains(model)
            {
                return Err("the agent is not offered with that model".into());
            }
            lines.push(format!("Runs: {} with {model}.", offer.name));
            let groups: Vec<String> = def::groups()
                .into_iter()
                .filter(|g| persona.room_tools.contains(&g.id))
                .map(|g| g.label.to_lowercase())
                .collect();
            lines.push(if groups.is_empty() {
                "Room tools: none but talking.".to_owned()
            } else {
                format!("Room tools: {}.", groups.join(", "))
            });
            if persona.auto_approve {
                let also = if peer.key == SELF {
                    String::new()
                } else {
                    format!(" Also when {} asks it.", friend_name(peer))
                };
                warnings.push(format!(
                    "It approves by itself: whatever its agent asks to do, commands and file changes on this computer too, is allowed without asking you.{also}"
                ));
            } else {
                warnings.push(
                    "Its own shell and file tools are held back only as far as it asks permission."
                        .to_owned(),
                );
            }
        }
        if let Some(voice) = &persona.voice
            && name_of(&voice.owner, own)
        {
            let found = offered
                .voices
                .iter()
                .find(|v| v.offer.id == voice.offer)
                .ok_or("this bridge does not offer that voice")?;
            if let Some(name) = &voice.voice
                && !found.offer.voices.contains(name)
            {
                return Err("that voice is not offered".into());
            }
            lines.push(format!("Speaks with: {}.", found.offer.name));
        }
        for pick in persona.mcp.iter().filter(|m| name_of(&m.owner, own)) {
            let found = offered
                .mcp
                .iter()
                .find(|m| m.offer.id == pick.offer)
                .ok_or("this bridge does not offer those tools")?;
            if let Some(tool) = pick
                .tools
                .iter()
                .find(|t| !found.offer.tools.iter().any(|o| &o.name == *t))
            {
                return Err(format!("{tool} is not on offer from {}", found.offer.name));
            }
            lines.push(format!(
                "Tools of {}: {}.",
                found.offer.name,
                pick.tools.join(", ")
            ));
        }
        Ok(Prompt {
            id: 0,
            kind: PromptKind::Persona,
            title: format!("Allow the persona \"{}\"?", persona.name),
            lines,
            detail: persona.instructions.clone(),
            warnings,
        })
    }

    fn push_prompt(state: &mut State, mut prompt: Prompt, waits: Waits) -> Result<u64, String> {
        if state.prompts.len() >= MAX_PROMPTS {
            return Err("there are too many questions waiting already".into());
        }
        state.serial += 1;
        prompt.id = state.serial;
        let id = prompt.id;
        state.prompts.push_back(Pending { prompt, waits });
        Ok(id)
    }

    fn peer_of(state: &State, for_friend: bool) -> Result<Person, String> {
        if for_friend {
            state
                .friend
                .clone()
                .ok_or_else(|| "the other player is not here".into())
        } else {
            Ok(Person {
                key: SELF.into(),
                name: "you".into(),
            })
        }
    }

    fn ask(&self, hub: &Arc<Hub>, persona: Persona, for_friend: bool) {
        let asked = def::check(&persona).and_then(|()| {
            let mut state = self.lock();
            let peer = Self::peer_of(&state, for_friend)?;
            if !Self::uses_ours(&persona, &state.own) {
                return Err("it uses nothing of yours".into());
            }
            let digest = def::digest(&persona);
            if state.approvals.allows(&persona.id, &digest, &peer.key) {
                return Ok(Some(persona.clone()));
            }
            // Asked once, however often the button is pressed.
            let waits = state.prompts.iter().any(|p| {
                matches!(&p.waits, Waits::Persona { persona: other, peer: who }
                    if who.key == peer.key && def::digest(other) == digest)
            });
            if !waits {
                let prompt = Self::describe(&state, &persona, &peer)?;
                let persona = persona.clone();
                let persona = Box::new(persona);
                Self::push_prompt(&mut state, prompt, Waits::Persona { persona, peer })?;
            }
            Ok(None)
        });
        match asked {
            Ok(Some(persona)) => self.run_if_ours(hub, persona, !for_friend),
            Ok(None) => {}
            Err(why) => Self::notice(hub, format!("Not asked: {why}.")),
        }
        self.tell_state(hub);
        self.tell_prompt(hub);
    }

    fn answer(&self, hub: &Arc<Hub>, id: u64, allow: bool, session: bool) {
        let answered = {
            let mut state = self.lock();
            // Only the one that is shown: a press that was meant for another does nothing.
            if state.prompts.front().is_none_or(|p| p.prompt.id != id) {
                None
            } else {
                state.prompts.pop_front()
            }
        };
        match answered.map(|p| p.waits) {
            Some(Waits::Persona { persona, peer }) if allow => {
                let own = peer.key == SELF;
                let grant = Grant {
                    persona_id: persona.id.clone(),
                    persona_name: persona.name.clone(),
                    rev: persona.rev,
                    digest: def::digest(&persona),
                    peer_name: clean_line(&peer.name, 40),
                    peer: peer.key,
                    session,
                };
                self.lock().approvals.grant(grant);
                self.run_if_ours(hub, *persona, own);
            }
            Some(Waits::Call { answer }) => {
                let _ = answer.send(allow);
            }
            _ => {}
        }
        self.tell_state(hub);
        self.tell_prompt(hub);
    }

    /// A persona that was just allowed, and whose agent is this bridge's, takes the stage.
    fn run_if_ours(&self, hub: &Arc<Hub>, persona: Persona, front: bool) {
        if name_of(&persona.agent.owner, &self.lock().own) {
            self.start(hub, persona, front);
        }
    }

    /// Allowed for the owner, or for the friend who is here.
    fn allowed_here(state: &State, persona: &Persona, digest: &str) -> bool {
        state.approvals.allows(&persona.id, digest, SELF)
            || state
                .friend
                .as_ref()
                .is_some_and(|f| state.approvals.allows(&persona.id, digest, &f.key))
    }

    fn start(&self, hub: &Arc<Hub>, persona: Persona, front: bool) {
        if let Err(why) = def::check(&persona) {
            return Self::notice(hub, format!("Not started: {why}."));
        }
        let digest = def::digest(&persona);
        let ask = {
            let mut state = self.lock();
            if !name_of(&persona.agent.owner, &state.own) {
                drop(state);
                return Self::notice(
                    hub,
                    "Its agent is the other player's: their lobby starts it.",
                );
            }
            let id = &persona.id;
            if state
                .running
                .iter()
                .any(|r| &r.persona.id == id && r.digest == digest)
            {
                return;
            }
            if !Self::allowed_here(&state, &persona, &digest) {
                true
            } else {
                let provider = state
                    .offered
                    .agents
                    .iter()
                    .find(|a| a.0.id == persona.agent.offer)
                    .filter(|a| {
                        persona
                            .agent
                            .model
                            .as_ref()
                            .is_none_or(|m| a.0.models.contains(m))
                    })
                    .map(|a| a.1.clone());
                let Some(provider) = provider else {
                    drop(state);
                    return Self::notice(hub, "Not started: that agent or model is not offered.");
                };
                if state.stage.is_none() {
                    drop(state);
                    return Self::notice(hub, "Not started: this bridge hosts no agent.");
                }
                // An earlier version of it makes way.
                let others = state.running.iter().filter(|r| r.persona.id != persona.id);
                if others.count() >= MAX_RUNNING {
                    drop(state);
                    return Self::notice(
                        hub,
                        format!(
                            "Not started: {MAX_RUNNING} personas stand in the room already. Stop one first."
                        ),
                    );
                }
                let running = Arc::new(Running {
                    persona: persona.clone(),
                    digest,
                    provider,
                });
                state.take_off(&persona.id);
                state.running.push(running.clone());
                if let Some(stage) = &state.stage {
                    let _ = stage.send(Order::Start { running, front });
                }
                false
            }
        };
        if ask {
            return self.ask(hub, persona, false);
        }
        self.tell_state(hub);
    }

    fn stop(&self, hub: &Hub, id: &str) {
        self.lock().take_off(id);
        self.tell_state(hub);
    }

    /// A revoked or ended approval takes its persona off the stage.
    fn stop_if_unallowed(&self, hub: &Hub) {
        let unallowed: Vec<String> = {
            let state = self.lock();
            state
                .running
                .iter()
                .filter(|r| !Self::allowed_here(&state, &r.persona, &r.digest))
                .map(|r| r.persona.id.clone())
                .collect()
        };
        for id in unallowed {
            self.stop(hub, &id);
        }
    }

    /// The friend's words, as the page has them from the friend's page.
    fn say(&self, hub: &Hub, persona_id: &str, text: &str) {
        let text = clip(text.trim(), MAX_SAY_TEXT);
        if text.is_empty() {
            return;
        }
        let who = {
            let state = self.lock();
            let found = state.running.iter().find(|r| r.persona.id == persona_id);
            found.and_then(|r| {
                let friend = state.friend.as_ref()?;
                state
                    .approvals
                    .allows(&r.persona.id, &r.digest, &friend.key)
                    .then(|| clean_line(&friend.name, 40))
            })
        };
        let Some(name) = who else {
            return Self::notice(
                hub,
                "What the other player said to the persona was not passed on: you have not allowed them.",
            );
        };
        let Some(control) = hub.control() else { return };
        // Typed, never spoken: their words are not commands to this lobby.
        control.ask_friend(
            PageRequest {
                text,
                peer_id: 1,
                at_ms: now_ms(),
                pointing_at: None,
                head: None,
                to: None,
                source: Some(RequestSource::Typed),
                picture: None,
                more_pictures: Vec::new(),
            },
            name,
            persona_id,
        );
    }

    // --- What the friend's persona borrows from here. ---

    async fn lend(&self, hub: &Arc<Hub>, req: String, persona: Persona, call: LendCall) -> Lent {
        let done = self.lend_checked(hub, persona, call).await;
        match done {
            Ok(mut lent) => {
                lent.req = req;
                lent.ok = true;
                lent
            }
            Err(why) => Lent {
                req,
                error: Some(why),
                ..Lent::default()
            },
        }
    }

    async fn lend_checked(
        &self,
        hub: &Arc<Hub>,
        persona: Persona,
        call: LendCall,
    ) -> Result<Lent, String> {
        def::check(&persona)?;
        let digest = def::digest(&persona);
        let (own, friend) = {
            let state = self.lock();
            let friend = state.friend.clone().ok_or("they do not know you there")?;
            if !state.approvals.allows(&persona.id, &digest, &friend.key) {
                return Err("its owner has not allowed this persona to use that".into());
            }
            (state.own.clone(), friend)
        };
        match call {
            LendCall::Speak { offer, voice, text } => {
                let picked = persona.voice.as_ref().is_some_and(|v| {
                    name_of(&v.owner, &own) && v.offer == offer && v.voice == voice
                });
                if !picked {
                    return Err("the persona does not speak with that".into());
                }
                let sound = self
                    .synthesize(&offer, voice.as_deref(), &clip(&text, 600))
                    .await?;
                Ok(Lent {
                    audio_b64: Some(base64::engine::general_purpose::STANDARD.encode(&sound.audio)),
                    mime: Some(sound.mime.to_owned()),
                    ..Lent::default()
                })
            }
            LendCall::Tool { offer, tool, args } => {
                let picked = persona.mcp.iter().any(|m| {
                    name_of(&m.owner, &own) && m.offer == offer && m.tools.contains(&tool)
                });
                if !picked {
                    return Err("the persona does not have that tool".into());
                }
                let Value::Object(args) = args else {
                    return Err("the arguments are not an object".into());
                };
                let (server, name) = self.server(&offer, &tool)?;
                if !server.section.unasked.contains(&tool) {
                    let answer = {
                        let mut state = self.lock();
                        let shown = serde_json::to_string_pretty(&args).unwrap_or_default();
                        let prompt = Prompt {
                            id: 0,
                            kind: PromptKind::Call,
                            title: format!("Let \"{}\" use {tool}?", persona.name),
                            lines: vec![format!(
                                "Of {name}, asked for by the persona of {}.",
                                friend_name(&friend)
                            )],
                            detail: clip(&shown, 2000),
                            warnings: Vec::new(),
                        };
                        let (send, answer) = oneshot::channel();
                        Self::push_prompt(&mut state, prompt, Waits::Call { answer: send })
                            .map(|id| (id, answer))?
                    };
                    let (id, answer) = answer;
                    self.tell_prompt(hub);
                    let allowed = tokio::time::timeout(PROMPT_TIMEOUT, answer).await;
                    self.lock().prompts.retain(|p| p.prompt.id != id);
                    self.tell_prompt(hub);
                    if !matches!(allowed, Ok(Ok(true))) {
                        return Err("the owner of the tool did not allow it".into());
                    }
                    // Revoked while the question stood.
                    if !self
                        .lock()
                        .approvals
                        .allows(&persona.id, &digest, &friend.key)
                    {
                        return Err("the approval was revoked".into());
                    }
                }
                let result = server.call(&tool, args).await?;
                let text: Vec<&str> = result
                    .content
                    .iter()
                    .filter_map(|c| c.as_text().map(|t| t.text.as_str()))
                    .collect();
                let text = clip(&text.join("\n"), MAX_LENT_TEXT);
                if result.is_error == Some(true) {
                    return Err(text);
                }
                Ok(Lent {
                    text: Some(text),
                    ..Lent::default()
                })
            }
        }
    }

    /// The server of an offer, if the tool is on offer from it, and the offer's name.
    fn server(&self, offer: &str, tool: &str) -> Result<(Arc<McpServer>, String), String> {
        self.lock()
            .offered
            .mcp
            .iter()
            .find(|m| m.offer.id == offer && m.offer.tools.iter().any(|t| t.name == tool))
            .map(|m| (m.server.clone(), m.offer.name.clone()))
            .ok_or_else(|| "that tool is not on offer".into())
    }

    async fn synthesize(
        &self,
        offer: &str,
        voice: Option<&str>,
        words: &str,
    ) -> Result<Sound, String> {
        let speaker = self
            .lock()
            .offered
            .voices
            .iter()
            .find(|v| v.offer.id == offer)
            .map(|v| v.speaker.clone())
            .ok_or("that voice is not offered")?;
        let voice = voice.filter(|v| speaker.refuses(v).is_none());
        speaker.synthesize(words, voice.or(speaker.usual())).await
    }

    /// Asks the friend's bridge, through both pages.
    async fn borrow(&self, hub: &Hub, persona: &Persona, call: LendCall) -> Result<Lent, String> {
        let (send, answer) = oneshot::channel();
        let req = {
            let mut state = self.lock();
            if state.friend.is_none() {
                return Err("the player who offers it is not here".into());
            }
            state.serial += 1;
            let req = format!("b{}", state.serial);
            state.borrows.insert(req.clone(), send);
            req
        };
        hub.page.notify(&BridgeMessage::PersonaBorrow {
            req: req.clone(),
            persona: persona.clone(),
            call,
        });
        let answer = tokio::time::timeout(BORROW_TIMEOUT, answer).await;
        self.lock().borrows.remove(&req);
        match answer {
            Ok(Ok(lent)) if lent.ok => Ok(lent),
            Ok(Ok(lent)) => Err(clip(lent.error.as_deref().unwrap_or("it was refused"), 500)),
            _ => Err("the other player's bridge did not answer".into()),
        }
    }

    // --- What the personas that run here have. ---

    /// Whether the persona of the conversation `convo` has a voice of its own.
    pub fn has_voice(&self, convo: &str) -> bool {
        self.lock()
            .of_convo(convo)
            .is_some_and(|r| r.persona.voice.is_some())
    }

    /// What the persona says, in its own voice; `None` when it has none, and the usual one is
    /// meant.
    pub async fn speak(
        &self,
        hub: &Hub,
        words: &str,
        convo: &str,
    ) -> Option<Result<Sound, String>> {
        let (running, own) = {
            let state = self.lock();
            (state.of_convo(convo)?.clone(), state.own.clone())
        };
        let pick = running.persona.voice.clone()?;
        if name_of(&pick.owner, &own) {
            return Some(
                self.synthesize(&pick.offer, pick.voice.as_deref(), words)
                    .await,
            );
        }
        let call = LendCall::Speak {
            offer: pick.offer,
            voice: pick.voice,
            text: words.to_owned(),
        };
        Some(
            self.borrow(hub, &running.persona, call)
                .await
                .and_then(|lent| {
                    let audio = lent
                        .audio_b64
                        .and_then(|a| base64::engine::general_purpose::STANDARD.decode(a).ok())
                        .ok_or("no sound came back")?;
                    let mime = match lent.mime.as_deref() {
                        Some("audio/mpeg") => "audio/mpeg",
                        Some("audio/ogg") => "audio/ogg",
                        _ => "audio/wav",
                    };
                    Ok(Sound { audio, mime })
                }),
        )
    }

    /// The tools of the persona's MCP picks, as the hosted agent is listed them. Those of the
    /// friend's offers are in `friends`, as their page told them.
    pub fn tools(&self, running: &Running) -> Vec<Tool> {
        let state = self.lock();
        let mut tools = Vec::new();
        for pick in running
            .persona
            .mcp
            .iter()
            .filter(|m| name_of(&m.owner, &state.own))
        {
            let Some(found) = state.offered.mcp.iter().find(|m| m.offer.id == pick.offer) else {
                continue;
            };
            let whose = format!("({})", found.offer.name);
            tools.extend(
                found
                    .offer
                    .tools
                    .iter()
                    .filter(|t| pick.tools.contains(&t.name))
                    .filter_map(|t| as_tool(tool_name(false, &pick.offer, &t.name)?, t, &whose)),
            );
        }
        // A borrowed tool's arguments are checked by the server it belongs to.
        let mut seen = HashSet::new();
        for pick in running
            .persona
            .mcp
            .iter()
            .filter(|m| !name_of(&m.owner, &state.own))
        {
            for tool in pick.tools.iter().filter(|t| seen.insert((&pick.offer, *t))) {
                let offer = ToolOffer {
                    name: tool.clone(),
                    description:
                        "A tool of the other player's. Its owner may be asked before it runs."
                            .into(),
                    input_schema: serde_json::json!({ "type": "object" }),
                };
                tools.extend(
                    tool_name(true, &pick.offer, tool).and_then(|name| as_tool(name, &offer, "")),
                );
            }
        }
        tools
    }

    /// Carries out a tool of an offer for the persona; `None` when `name` is not one of those.
    pub async fn call(
        &self,
        hub: &Hub,
        running: &Running,
        name: &str,
        args: Map<String, Value>,
    ) -> Option<CallToolResult> {
        if !name.contains(SEPARATOR) {
            return None;
        }
        let own = self.lock().own.clone();
        let found = running.persona.mcp.iter().find_map(|pick| {
            let borrowed = !name_of(&pick.owner, &own);
            let tool = pick
                .tools
                .iter()
                .find(|t| tool_name(borrowed, &pick.offer, t).as_deref() == Some(name))?;
            Some((borrowed, pick.offer.clone(), tool.clone()))
        });
        let Some((borrowed, offer, tool)) = found else {
            return Some(failed("this persona does not have that tool"));
        };
        if borrowed {
            let call = LendCall::Tool {
                offer,
                tool,
                args: Value::Object(args),
            };
            return Some(match self.borrow(hub, &running.persona, call).await {
                Ok(lent) => {
                    CallToolResult::success(vec![ContentBlock::text(lent.text.unwrap_or_default())])
                }
                Err(why) => failed(why),
            });
        }
        Some(match self.server(&offer, &tool) {
            Ok((server, _)) => server.call(&tool, args).await.unwrap_or_else(failed),
            Err(why) => failed(why),
        })
    }
}

#[cfg(test)]
#[path = "enforcement_test.rs"]
mod tests;
