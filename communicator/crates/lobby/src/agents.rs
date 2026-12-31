//! Talking to the agents the friend's page runs (`docs/PERSONAS.md` §5, `web/src/persona/`): the pages' persona
//! messages, as far as one who only speaks needs them. The friend's page has its bridge write the recording down and
//! gives the words to the agent; what was heard and what the agent answers come back as text.

use std::collections::BTreeMap;
use std::path::Path;

use anyhow::{anyhow, Result};
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine as _;
use ring::rand::SystemRandom;
use ring::signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING};
use serde_json::{json, Value};

/// The version of the persona messages this speaks.
const PERSONA_PROTOCOL: u64 = 2;
/// The most one piece carries: small, so that little is queued on the channel.
const PIECE: usize = 16 * 1024;
const MAX_MESSAGE: usize = 8 * 1024 * 1024;
/// Messages kept while their pieces arrive.
const MAX_PENDING: usize = 4;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Agent {
    pub id: String,
    pub name: String,
    /// Its puppet, or empty.
    pub body: String,
}

#[derive(Debug, PartialEq)]
pub enum AgentEvent {
    /// Those that will hear us.
    Agents(Vec<Agent>),
    /// What a recording was written down as, or why it was not.
    Heard(Result<String, String>),
    /// What an agent answered.
    Said { name: String, text: String },
}

/// Who this player is to the friend's page: a key kept beside the config.
pub(crate) struct PersonKey {
    pair: EcdsaKeyPair,
    public: String,
}

impl PersonKey {
    pub fn load(path: &Path) -> Result<PersonKey> {
        let random = SystemRandom::new();
        let stored = std::fs::read(path).ok();
        let algorithm = &ECDSA_P256_SHA256_FIXED_SIGNING;
        let pkcs8 = match stored.filter(|bytes| EcdsaKeyPair::from_pkcs8(algorithm, bytes, &random).is_ok()) {
            Some(bytes) => bytes,
            None => {
                let made = EcdsaKeyPair::generate_pkcs8(algorithm, &random).map_err(|_| anyhow!("no person key"))?;
                if let Err(error) = write_private(path, made.as_ref()) {
                    log::warn!("agents: the person key is not kept: {error}");
                }
                made.as_ref().to_vec()
            }
        };
        let pair = EcdsaKeyPair::from_pkcs8(algorithm, &pkcs8, &random).map_err(|_| anyhow!("no person key"))?;
        let public = URL_SAFE_NO_PAD.encode(pair.public_key().as_ref());
        Ok(PersonKey { pair, public })
    }

    fn sign(&self, text: &str) -> Option<String> {
        let signature = self.pair.sign(&SystemRandom::new(), text.as_bytes()).ok()?;
        Some(URL_SAFE_NO_PAD.encode(signature.as_ref()))
    }
}

fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write as _;
    use std::os::unix::fs::OpenOptionsExt as _;
    let mut file = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path)?;
    file.write_all(bytes)
}

fn fingerprints(sdp: &str) -> Vec<String> {
    sdp.lines().filter_map(|l| l.trim_end().strip_prefix("a=fingerprint:")).map(str::to_lowercase).collect()
}

/// The fingerprints of both descriptions as the friend's page will list them, which a proof of who we are is bound
/// to. The page reads its browser's own wording of both: a browser that says the fingerprint once for every media
/// section (Chrome) does that for our description too, however we wrote it, so ours counts as often as theirs does.
pub(crate) fn connection_prints(ours: &str, theirs: &str) -> Vec<String> {
    let mut prints = fingerprints(theirs);
    if let Some(own) = fingerprints(ours).into_iter().next() {
        prints.extend(std::iter::repeat_n(own, prints.len()));
    }
    prints
}

struct Pending {
    parts: usize,
    got: BTreeMap<usize, String>,
    size: usize,
}

/// One connection's talk about agents.
#[derive(Default)]
pub(crate) struct Talk {
    serial: u64,
    requests: u64,
    nonce: String,
    pending: BTreeMap<u64, Pending>,
}

/// What a received piece led to: control messages to send, and news.
#[derive(Default)]
pub(crate) struct Outcome {
    pub send: Vec<String>,
    pub events: Vec<AgentEvent>,
}

fn text_of(value: &Value, key: &str, max: usize) -> Option<String> {
    Some(value.get(key)?.as_str()?.chars().take(max).collect())
}

impl Talk {
    /// A message as the control channel's pieces.
    fn pieces(&mut self, message: &Value) -> Vec<String> {
        self.serial += 1;
        let text = message.to_string();
        let mut slices = Vec::new();
        let mut rest = text.as_str();
        while !rest.is_empty() {
            let mut end = PIECE.min(rest.len());
            while !rest.is_char_boundary(end) {
                end -= 1;
            }
            slices.push(&rest[..end]);
            rest = &rest[end..];
        }
        let parts = slices.len();
        slices
            .into_iter()
            .enumerate()
            .map(|(part, data)| {
                json!({ "type": "persona", "id": self.serial, "part": part, "parts": parts, "data": data }).to_string()
            })
            .collect()
    }

    pub fn hello(&mut self, key: &PersonKey) -> Vec<String> {
        if self.nonce.is_empty() {
            let mut bytes = [0u8; 32];
            rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut bytes);
            self.nonce = URL_SAFE_NO_PAD.encode(bytes);
        }
        let hello = json!({ "t": "hello", "v": PERSONA_PROTOCOL, "key": key.public, "nonce": self.nonce });
        self.pieces(&hello)
    }

    /// `pcm` is 16 kHz mono, 16 bit, low byte first.
    pub fn voice(&mut self, id: &str, body: &str, pcm: &[u8]) -> Vec<String> {
        self.requests += 1;
        let req = format!("v{}", self.requests);
        let message = json!({ "t": "voice", "req": req, "id": id, "body": body, "audio": STANDARD.encode(pcm) });
        self.pieces(&message)
    }

    /// One `persona` control message. `prints` are both descriptions' fingerprints.
    pub fn receive(&mut self, piece: &Value, key: &PersonKey, prints: &[String]) -> Outcome {
        match self.assemble(piece) {
            Some(message) => self.take(&message, key, prints),
            None => Outcome::default(),
        }
    }

    fn assemble(&mut self, piece: &Value) -> Option<Value> {
        let number = |key: &str| piece.get(key).and_then(Value::as_u64);
        let (id, part, parts) = (number("id")?, number("part")? as usize, number("parts")? as usize);
        let data = piece.get("data")?.as_str()?;
        if parts == 0 || parts > MAX_MESSAGE / PIECE || part >= parts {
            return None;
        }
        if !self.pending.contains_key(&id) && self.pending.len() >= MAX_PENDING {
            self.pending.pop_first();
        }
        let pending = self.pending.entry(id).or_insert(Pending { parts, got: BTreeMap::new(), size: 0 });
        pending.size += data.len();
        if pending.parts != parts || pending.size > MAX_MESSAGE {
            self.pending.remove(&id);
            return None;
        }
        pending.got.insert(part, data.to_owned());
        if pending.got.len() < parts {
            return None;
        }
        let whole: String = self.pending.remove(&id)?.got.into_values().collect();
        serde_json::from_str(&whole).ok()
    }

    fn take(&mut self, message: &Value, key: &PersonKey, prints: &[String]) -> Outcome {
        let mut out = Outcome::default();
        match message.get("t").and_then(Value::as_str) {
            // Their challenge: what is signed is bound to this very connection.
            Some("hello") => {
                let Some(nonce) = message.get("nonce").and_then(Value::as_str) else { return out };
                let mut sorted = prints.to_vec();
                sorted.sort();
                let mut lines = vec!["vr-lobby-person-1", nonce];
                lines.extend(sorted.iter().map(String::as_str));
                lines.push(&key.public);
                if let Some(sig) = key.sign(&lines.join("\n")) {
                    out.send = self.pieces(&json!({ "t": "proof", "sig": sig }));
                }
            }
            Some("state") => out.events.push(AgentEvent::Agents(agents(message))),
            Some("heard") => {
                let heard = match text_of(message, "error", 200) {
                    Some(error) => Err(error),
                    None => Ok(text_of(message, "text", 4000).unwrap_or_default()),
                };
                out.events.push(AgentEvent::Heard(heard));
            }
            Some("line") => {
                if let (Some(name), Some(text)) = (text_of(message, "name", 40), text_of(message, "text", 4000)) {
                    out.events.push(AgentEvent::Said { name, text });
                }
            }
            _ => {}
        }
        out
    }
}

/// The running ones that the friend's page says will hear us.
fn agents(state: &Value) -> Vec<Agent> {
    let list = |key: &str| state.get(key).and_then(Value::as_array).cloned().unwrap_or_default();
    let granted: Vec<String> = list("granted").iter().filter_map(|g| text_of(g, "id", 64)).collect();
    list("running")
        .iter()
        .filter_map(|r| {
            let id = text_of(r, "id", 64)?;
            let body = r.get("bodies").and_then(|b| b.get(0)).and_then(Value::as_str).unwrap_or_default();
            granted.contains(&id).then(|| Agent {
                name: text_of(r, "name", 40).unwrap_or_else(|| id.clone()),
                body: body.to_owned(),
                id,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::{UnparsedPublicKey, ECDSA_P256_SHA256_FIXED};

    fn whole(pieces: &[String]) -> Value {
        let data: String = pieces
            .iter()
            .map(|p| serde_json::from_str::<Value>(p).unwrap()["data"].as_str().unwrap().to_owned())
            .collect();
        serde_json::from_str(&data).unwrap()
    }

    fn key() -> PersonKey {
        PersonKey::load(&std::env::temp_dir().join(format!("comm-person-{}", std::process::id()))).unwrap()
    }

    #[test]
    fn lists_both_fingerprints_as_the_browser_does() {
        let ours = "v=0\r\na=fingerprint:sha-256 AA:01\r\nm=audio 9\r\nm=application 9\r\n";
        let chrome = "m=audio 9\r\na=fingerprint:sha-256 BB:02\r\nm=application 9\r\na=fingerprint:sha-256 BB:02\r\n";
        let (a, b) = ("sha-256 aa:01".to_owned(), "sha-256 bb:02".to_owned());
        assert_eq!(connection_prints(ours, chrome), [b.clone(), b.clone(), a.clone(), a.clone()]);
        assert_eq!(connection_prints(ours, "a=fingerprint:sha-256 BB:02\r\n"), [b, a]);
    }

    #[test]
    fn proves_itself_over_this_connection() {
        let key = key();
        let mut talk = Talk::default();
        let hello = whole(&talk.hello(&key));
        assert_eq!((hello["t"].as_str(), hello["v"].as_u64()), (Some("hello"), Some(2)));
        let prints = fingerprints("a=fingerprint:sha-256 BB:01\r\na=fingerprint:sha-256 AA:02\r\n");
        let theirs = json!({ "t": "hello", "v": 2, "key": "x", "nonce": "n1" });
        let piece = json!({ "type": "persona", "id": 1, "part": 0, "parts": 1, "data": theirs.to_string() });
        let proof = whole(&talk.receive(&piece, &key, &prints).send);
        let signed = format!("vr-lobby-person-1\nn1\nsha-256 aa:02\nsha-256 bb:01\n{}", key.public);
        let public = URL_SAFE_NO_PAD.decode(&key.public).unwrap();
        let sig = URL_SAFE_NO_PAD.decode(proof["sig"].as_str().unwrap()).unwrap();
        UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, public).verify(signed.as_bytes(), &sig).unwrap();
    }

    #[test]
    fn a_long_recording_goes_in_pieces_and_only_those_who_hear_are_listed() {
        let mut talk = Talk::default();
        let pieces = talk.voice("coach", "p1", &[7u8; 60_000]);
        assert!(pieces.len() > 4);
        assert_eq!(whole(&pieces)["audio"].as_str().map(str::len), Some(80_000));

        let state = json!({ "t": "state", "running": [
            { "id": "coach", "name": "Coach", "bodies": ["p1"] }, { "id": "deaf", "name": "Deaf" }
        ], "granted": [{ "id": "coach", "rev": 1 }] });
        assert_eq!(agents(&state), [Agent { id: "coach".into(), name: "Coach".into(), body: "p1".into() }]);
    }
}
