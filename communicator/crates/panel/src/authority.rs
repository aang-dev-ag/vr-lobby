//! The one place the running app changes its layout: a compare-and-set on the layout's version, so an edit made on a
//! stale layout (the file was reloaded meanwhile) is rejected instead of overwriting a newer one.

use crate::config::Config;
use comm_core::layout::Layout;
use std::io;

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    /// Saved; the new version. The caller applies it to the renderer and the scheduler.
    Applied(u32),
    /// Someone else edited first.
    Stale,
    /// Nothing changed.
    SaveFailed(String),
}

/// Applies `layout` to `config` if `base_version` is current. Saves first, from a copy.
pub fn try_set_layout(
    config: &mut Config,
    base_version: u32,
    layout: &Layout,
    save: impl FnOnce(&Config) -> io::Result<()>,
) -> Outcome {
    let current = config.layout.version;
    if base_version != current {
        return Outcome::Stale;
    }
    let mut next = config.clone();
    next.layout = layout.clone();
    next.layout.version = current + 1;
    if let Err(e) = save(&next) {
        log::error!("layout: an edit on version {current} was not saved: {e}");
        return Outcome::SaveFailed(e.to_string());
    }
    config.layout = next.layout;
    log::info!("layout: applied an edit, version {current} -> {}", config.layout.version);
    Outcome::Applied(config.layout.version)
}

#[cfg(test)]
mod tests {
    use super::*;
    use comm_core::layout::redux_layout;

    #[test]
    fn only_edits_of_the_current_version_apply() {
        let mut config = Config::default();
        let version = config.layout.version;
        let edit = redux_layout();
        assert!(matches!(
            try_set_layout(&mut config, version, &edit, |_| Err(io::Error::other("full"))),
            Outcome::SaveFailed(_)
        ));
        assert_eq!(config.layout.version, version);
        assert_eq!(try_set_layout(&mut config, version, &edit, |_| Ok(())), Outcome::Applied(version + 1));
        assert!(config.layout.same_widgets(&edit));
        assert_eq!(try_set_layout(&mut config, version, &edit, |_| Ok(())), Outcome::Stale);
    }
}
