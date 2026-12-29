//! Whether a script may run: the gate every script passes before it is read by its runtime.
//!
//! Two things are known about a script, and neither is taken from the script or from any file
//! that came with it:
//!
//! - whether the runtime of its language confines it ([`Confinement`], which every
//!   [`Runtime`](super::script::Runtime) has to state), and
//! - how its file reached this bridge ([`Origin`], which whoever reads the files has to state).
//!
//! | | from this PC | from elsewhere |
//! |---|---|---|
//! | sandboxed | runs | runs |
//! | not sandboxed | runs, and is reported | runs only once the owner approved exactly it |
//!
//! Today every runtime is sandboxed and every file is from this PC, so nothing is ever held
//! back. The gate is here already so that the day a runtime without a sandbox or a source of
//! files from elsewhere is added, the question is asked without anyone having to remember it.
//!
//! An approval ([`Approvals`]) names a script by the hash of its text and its language, so a
//! script that changed is a script that was not approved. The approvals are a file of this
//! computer's configuration directory, beside `config.toml` and outside `extensions/`: nothing
//! that arrives from elsewhere contains it, and one module writes it ([`super::approve`]), for
//! two askers: the question in the lobby that only the owner's own page answers
//! ([`super::ask`]), and the command the owner types at a terminal. A refusal is kept the same
//! way, so that the owner is not asked about the same text again.

use std::fmt;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::script::Confinement;

/// The approvals, in the configuration directory itself.
pub const APPROVALS_FILE: &str = "approved-scripts.toml";

/// How a file reached this bridge. Whoever reads extensions says it; it has no default, and it
/// is never read out of the files themselves.
///
/// It says nothing about who wrote the file. A signature on a shared pack will say that the pack
/// was published from the repository's `main`, which the other player and their agents can push
/// to as well: a pack with a valid signature is still [`Origin::Elsewhere`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Origin {
    /// Found in this computer's configuration directory, where the owner or their agents put
    /// it.
    ThisPc,
    /// Anything that arrived from outside: a fetched pack, a file delivered through the page,
    /// the other player. The text says which, for the owner to read.
    Elsewhere(String),
}

impl fmt::Display for Origin {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ThisPc => f.write_str("this PC"),
            Self::Elsewhere(from) => write!(f, "elsewhere ({from})"),
        }
    }
}

/// The gate's word that a script may run. Only [`clear`] makes one, and a
/// [`Script`](super::script::Script) cannot be made without it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Cleared(Why);

impl Cleared {
    pub fn why(self) -> Why {
        self.0
    }
}

/// Why a script may run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Why {
    /// Its runtime confines it; where it is from does not matter.
    Sandboxed,
    /// Not confined, and the owner put it on this PC.
    OwnUnsandboxed,
    /// Not confined and from elsewhere, and the owner approved exactly this text.
    Approved,
}

/// The gate. `approved`: whether the owner approved this very text for this language
/// ([`Approvals::has`]). `Err`: it does not run, and the owner is asked.
///
/// Every case is written out, so that a new kind of confinement or origin does not compile until
/// it is decided here.
pub fn clear(confinement: Confinement, origin: &Origin, approved: bool) -> Result<Cleared, Held> {
    match (confinement, origin, approved) {
        (Confinement::Sandboxed, Origin::ThisPc | Origin::Elsewhere(_), _) => {
            Ok(Cleared(Why::Sandboxed))
        }
        (Confinement::Unsandboxed, Origin::ThisPc, _) => Ok(Cleared(Why::OwnUnsandboxed)),
        (Confinement::Unsandboxed, Origin::Elsewhere(_), true) => Ok(Cleared(Why::Approved)),
        (Confinement::Unsandboxed, Origin::Elsewhere(_), false) => Err(Held),
    }
}

/// The gate's refusal: not sandboxed, from elsewhere, not approved.
#[derive(Debug, PartialEq, Eq)]
pub struct Held;

/// The hash a script is approved by: SHA-256 of its text, in hex.
pub fn hash_of(source: &str) -> String {
    format!("{:x}", Sha256::digest(source.as_bytes()))
}

/// A script the gate holds back until the owner approves it: what the owner is asked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Blocked {
    /// The file, as the owner knows it: `extensions/shared/tidy.lua`.
    pub name: String,
    pub extension: String,
    pub origin: Origin,
    pub language: String,
    pub hash: String,
    /// The owner said no to exactly this text: it stays blocked and is not asked about again
    /// until the refusal is taken back ([`Approvals::remove`]).
    pub refused: bool,
}

/// What "not sandboxed" means, in the words the owner is asked with.
pub const UNSANDBOXED_MEANS: &str = "It is NOT sandboxed: it runs with everything the bridge itself may do on this \
     computer. It can read and change your files, start programs, use the network and your \
     accounts, and nothing stops it once it runs.";

impl fmt::Display for Blocked {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        writeln!(f, "script     {}", self.name)?;
        writeln!(f, "extension  {}", self.extension)?;
        writeln!(f, "from       {}", self.origin)?;
        writeln!(f, "language   {}", self.language)?;
        writeln!(f, "hash       {}", self.hash)?;
        write!(f, "{UNSANDBOXED_MEANS}")
    }
}

impl Blocked {
    /// One line, for the log and `config check`.
    pub fn line(&self) -> String {
        let state = if self.refused {
            "You refused it; `vr-lobby-bridge scripts revoke` has you asked again"
        } else {
            "It waits for your approval, which the lobby asks you for"
        };
        format!(
            "{}: not run: it is not sandboxed and came from {}. {state}; see \
             `vr-lobby-bridge scripts blocked` (hash {})",
            self.name, self.origin, self.hash
        )
    }

    /// Whether this is the same script, as the owner was asked about it: the same text in the
    /// same language, in the same place, from the same source.
    pub fn same_as(&self, other: &Self) -> bool {
        self.hash == other.hash
            && self.language == other.language
            && self.name == other.name
            && self.extension == other.extension
            && self.origin == other.origin
    }
}

/// One approval: this text, run by this language.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Approval {
    pub hash: String,
    pub runtime: String,
    /// What the file was called when it was approved. For the owner to read; not looked at.
    #[serde(default)]
    pub name: String,
}

/// What the owner approved on this computer, and what they refused.
#[derive(Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Approvals {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub approved: Vec<Approval>,
    /// Said no to: blocked like any script that is not approved, and not asked about again.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub refused: Vec<Approval>,
}

impl Approvals {
    pub fn parse(text: &str) -> Result<Self, String> {
        toml::from_str(text).map_err(|e| e.message().to_owned())
    }

    /// Whether exactly this text was approved for this language.
    pub fn has(&self, hash: &str, runtime: &str) -> bool {
        let same = |a: &&Approval| a.hash == hash && a.runtime == runtime;
        self.approved.iter().any(|a| same(&a))
    }

    /// Whether the owner said no to exactly this text in this language.
    pub fn is_refused(&self, hash: &str, runtime: &str) -> bool {
        let same = |a: &&Approval| a.hash == hash && a.runtime == runtime;
        self.refused.iter().any(|a| same(&a))
    }

    fn entry(blocked: &Blocked) -> Approval {
        Approval {
            hash: blocked.hash.clone(),
            runtime: blocked.language.clone(),
            name: blocked.name.clone(),
        }
    }

    /// Approves it. The last word counts: a refusal of the same text is gone.
    pub fn add(&mut self, blocked: &Blocked) {
        let same = |a: &Approval| a.hash == blocked.hash && a.runtime == blocked.language;
        self.refused.retain(|a| !same(a));
        if !self.has(&blocked.hash, &blocked.language) {
            self.approved.push(Self::entry(blocked));
        }
    }

    /// Refuses it. The last word counts: an approval of the same text is gone.
    pub fn refuse(&mut self, blocked: &Blocked) {
        let same = |a: &Approval| a.hash == blocked.hash && a.runtime == blocked.language;
        self.approved.retain(|a| !same(a));
        if !self.is_refused(&blocked.hash, &blocked.language) {
            self.refused.push(Self::entry(blocked));
        }
    }

    pub fn is_empty(&self) -> bool {
        self.approved.is_empty() && self.refused.is_empty()
    }

    /// Takes back every approval and every refusal of this hash. How many there were.
    pub fn remove(&mut self, hash: &str) -> usize {
        let before = self.approved.len() + self.refused.len();
        self.approved.retain(|a| a.hash != hash);
        self.refused.retain(|a| a.hash != hash);
        before - self.approved.len() - self.refused.len()
    }

    pub fn to_toml(&self) -> Result<String, String> {
        let text = toml::to_string(self).map_err(|e| e.to_string())?;
        Ok(format!(
            "# Scripts that are not sandboxed and did not come from this PC, and what you said\n\
             # when the lobby asked you about each: approved, or refused. Each is one exact\n\
             # text: a changed script is asked about again. `vr-lobby-bridge scripts revoke`\n\
             # takes an answer back.\n{text}"
        ))
    }
}
