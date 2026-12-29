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
//! that arrives from elsewhere contains it, and nothing in the bridge writes it but the command
//! the owner types at a terminal ([`super::approve`]).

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
        format!(
            "{}: not run: it is not sandboxed and came from {}. It waits for your approval; \
             see `vr-lobby-bridge scripts blocked` (hash {})",
            self.name, self.origin, self.hash
        )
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

/// What the owner approved on this computer.
#[derive(Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Approvals {
    #[serde(default)]
    pub approved: Vec<Approval>,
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

    pub fn add(&mut self, blocked: &Blocked) {
        if !self.has(&blocked.hash, &blocked.language) {
            self.approved.push(Approval {
                hash: blocked.hash.clone(),
                runtime: blocked.language.clone(),
                name: blocked.name.clone(),
            });
        }
    }

    /// Takes back every approval of this hash. How many there were.
    pub fn remove(&mut self, hash: &str) -> usize {
        let before = self.approved.len();
        self.approved.retain(|a| a.hash != hash);
        before - self.approved.len()
    }

    pub fn to_toml(&self) -> Result<String, String> {
        let text = toml::to_string(self).map_err(|e| e.to_string())?;
        Ok(format!(
            "# Scripts that are not sandboxed and did not come from this PC, which you approved\n\
             # with `vr-lobby-bridge scripts approve`. Each is one exact text: a changed script\n\
             # is asked about again.\n{text}"
        ))
    }
}
