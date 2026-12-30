//! Which game is running, and a session id that changes only when the game does. Fed by the OpenVR scene app.

/// A detour to another app shorter than this (SteamVR Home between two runs of a game) does not split the session, and
/// a session with no app for this long is over.
pub const DETOUR_SEC: i64 = 60;

/// While PC streaming the headset's scene app is vrlink itself, not the game.
pub const PC_STREAM_APP_KEY: &str = "vrlink.client";
/// That session's name as stored (file names, summaries); the panel shows it in its own language.
pub const PC_STREAM_NAME: &str = "PC stream";

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SessionInfo {
    /// 0 is no session.
    pub id: i32,
    pub app_key: String,
    /// May be empty when SteamVR does not know it.
    pub app_name: String,
    pub start_unix: i64,
    /// When its app went away; 0 while it runs.
    pub left_unix: i64,
}

pub struct SessionTracker {
    ids: Box<dyn FnMut() -> i32 + Send>,
    current: SessionInfo,
    /// Resumable while `current` is a short detour.
    previous: SessionInfo,
}

impl Default for SessionTracker {
    fn default() -> Self {
        Self::new(|| rand::Rng::gen_range(&mut rand::thread_rng(), 1..=i32::MAX))
    }
}

impl SessionTracker {
    pub fn new(ids: impl FnMut() -> i32 + Send + 'static) -> Self {
        Self { ids: Box::new(ids), current: SessionInfo::default(), previous: SessionInfo::default() }
    }

    pub fn current(&self) -> &SessionInfo {
        &self.current
    }

    /// Feeds the current scene app (an empty key when there is none). Returns true when a session started.
    pub fn update(&mut self, app_key: &str, app_name: &str, now_unix: i64) -> bool {
        if app_key.is_empty() {
            // Parked from the moment the app left; it ends if nothing comes back in time.
            if self.current.id != 0 && self.current.left_unix == 0 {
                self.current.left_unix = now_unix;
            }
            self.expire(now_unix);
            return false;
        }
        if self.current.id != 0 && app_key == self.current.app_key {
            self.current.left_unix = 0;
            if !app_name.is_empty() {
                self.current.app_name = app_name.into();
            }
            return false;
        }
        if self.previous.id != 0 && app_key == self.previous.app_key && now_unix - self.current.start_unix < DETOUR_SEC
        {
            // Back after a short detour. Any app counts as the detour, not only Home.
            self.current = std::mem::take(&mut self.previous);
            self.current.left_unix = 0;
            if !app_name.is_empty() {
                self.current.app_name = app_name.into();
            }
            return true;
        }
        let mut id = (self.ids)();
        while id == 0 || id == self.current.id {
            id = (self.ids)();
        }
        let next =
            SessionInfo { id, app_key: app_key.into(), app_name: app_name.into(), start_unix: now_unix, left_unix: 0 };
        self.previous = std::mem::replace(&mut self.current, next);
        true
    }

    /// Ends the session once its app has been gone [`DETOUR_SEC`]. Returns true when it ended.
    pub fn expire(&mut self, now_unix: i64) -> bool {
        let left = self.current.left_unix;
        if self.current.id == 0 || left == 0 || now_unix - left < DETOUR_SEC {
            return false;
        }
        self.current = SessionInfo::default();
        self.previous = SessionInfo::default();
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tracker() -> SessionTracker {
        let mut next = 0;
        SessionTracker::new(move || {
            next += 1;
            next
        })
    }

    #[test]
    fn a_short_detour_keeps_the_session() {
        let mut t = tracker();
        assert!(t.update("game", "Game", 100));
        assert!(t.update("home", "Home", 200));
        assert!(t.update("game", "", 230));
        assert_eq!((t.current().id, t.current().start_unix, t.current().app_name.as_str()), (1, 100, "Game"));
        assert!(t.update("home", "Home", 300));
        assert!(t.update("game", "Game", 400));
        assert_eq!(t.current().id, 4);
    }

    #[test]
    fn a_session_without_an_app_ends_after_a_minute() {
        let mut t = tracker();
        t.update("game", "Game", 0);
        t.update("", "", 10);
        assert!(!t.update("game", "Game", 40));
        t.update("", "", 50);
        assert!(!t.expire(109));
        assert!(t.expire(110));
        assert_eq!(t.current().id, 0);
    }
}
