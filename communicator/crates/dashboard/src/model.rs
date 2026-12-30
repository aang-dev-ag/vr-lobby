//! What the tab shows, handed in by the app for each drawing.

use comm_core::store::LobbyState;
use comm_panel::config::Config;
use comm_render::{GridRenderer, WidgetContext};
use comm_system::logs::service::LogsState;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Autostart {
    /// There is no unit to switch.
    #[default]
    NotInstalled,
    Enabled,
    Disabled,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct AutostartStatus {
    pub state: Autostart,
    pub busy: bool,
    pub failed: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum UpdateState {
    /// Not checked yet.
    #[default]
    Unknown,
    UpToDate,
    Available {
        latest: String,
        /// False where it can't be installed from here (no key built in).
        installable: bool,
    },
    Installing,
    Installed {
        version: String,
    },
    CheckFailed(String),
    InstallFailed(String),
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct UpdateStatus {
    pub state: UpdateState,
    pub checking: bool,
    /// This program's version.
    pub current: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ProfileItem {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ProfilesView {
    pub items: Vec<ProfileItem>,
    pub active_id: String,
    /// The live layout differs from the active profile, or is saved nowhere.
    pub unsaved: bool,
    /// The key of the built-in layout the live one is, else empty.
    pub built_in: String,
    /// The last thing that happened, already in the tab's language.
    pub status: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LobbyView {
    pub state: LobbyState,
    /// The friend's name, empty while unknown.
    pub friend: String,
    pub friend_muted: bool,
    pub friend_talking: bool,
    pub talking: bool,
    pub connected_s: u64,
    /// Our own invite link while we host, else empty.
    pub own_invite: String,
    /// What the connection or the audio last complained about, else empty.
    pub problem: String,
}

pub struct View<'a> {
    pub config: &'a Config,
    pub autostart: AutostartStatus,
    pub update: &'a UpdateStatus,
    pub profiles: &'a ProfilesView,
    pub logs: &'a LogsState,
    pub lobby: &'a LobbyView,
    /// For the Add card's preview: what the panel reads now, and its graphs' past.
    pub preview: Option<(&'a WidgetContext<'a>, Option<&'a GridRenderer>)>,
}
