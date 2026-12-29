//! Fetches the shared pack from the site, on a task of its own.
//!
//! Nothing waits for it: the bridge starts, and a page connects, with the pack that is kept on
//! this computer (or none), and this task looks at the site when the bridge starts, when a page
//! connects, every minute while a page is connected and every hour otherwise. A look is two small
//! requests; the files are fetched only when the index has changed.
//!
//! Where it fetches from is the address compiled into the bridge, or `[pack] url` of the
//! configuration: never an address the page gives. Only that site is talked to (a redirect
//! elsewhere is refused), over HTTPS, with a limit on every answer's size and time.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;
use url::Url;

use super::{
    DIR, FILES_DIR, Fetched, INDEX, MAX_FILE_BYTES, MAX_INDEX_BYTES, MAX_SIGNATURE_BYTES,
    MAX_TOTAL_BYTES, SIGNATURE, Setting, Status, short, signed_index,
};
use crate::hub::Hub;
use crate::paths::Paths;

/// How often the site is asked while a page is connected: a change to a shared script is in use
/// about a minute after it is published.
const WHILE_PLAYED: Duration = Duration::from_secs(60);
const OTHERWISE: Duration = Duration::from_secs(3600);
/// Never asked more often than this, however often pages connect.
const AT_LEAST_APART: Duration = Duration::from_secs(15);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// For a whole pack, files and all.
const WHOLE_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_REDIRECTS: usize = 3;
/// A look that found nothing new is written down this often, for `config check`.
const NOTE_EVERY: u64 = 300;

/// The one who fetches, of one bridge.
#[derive(Default)]
pub struct Fetcher {
    nudge: Notify,
    /// What was last wrong, to say it once and not every minute.
    problem: Mutex<Option<String>>,
}

impl Fetcher {
    /// Has the site asked soon: a page connected, or the setting changed. Returns at once.
    pub fn nudge(&self) {
        self.nudge.notify_one();
    }
}

/// The address has to be the site's own, over HTTPS. Plain HTTP only to this computer, for
/// tests.
pub fn base_of(url: &str) -> Result<Url, String> {
    let base = Url::parse(url).map_err(|_| "[pack] url is not an address".to_owned())?;
    let local = matches!(base.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    if base.scheme() != "https" && !(base.scheme() == "http" && local) {
        return Err("[pack] url has to begin with https://".into());
    }
    if !base.username().is_empty() || base.password().is_some() {
        return Err("[pack] url may not name a user".into());
    }
    if !base.path().ends_with('/') || base.query().is_some() || base.fragment().is_some() {
        return Err("[pack] url has to end with /".into());
    }
    Ok(base)
}

fn client(base: &Url) -> Result<reqwest::Client, String> {
    let origin = base.origin();
    let scheme = base.scheme().to_owned();
    let same_site = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= MAX_REDIRECTS {
            attempt.error("too many redirects")
        } else if attempt.url().origin() == origin && attempt.url().scheme() == scheme {
            attempt.follow()
        } else {
            attempt.error("the site sent the bridge elsewhere, which it does not follow")
        }
    });
    crate::http_client()
        .redirect(same_site)
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(REQUEST_TIMEOUT)
        .user_agent("vr-lobby-bridge")
        .build()
        .map_err(|e| e.to_string())
}

/// The body of `url`, if the site has it and it is at most `cap` bytes.
async fn get(
    client: &reqwest::Client,
    url: Url,
    cap: usize,
    what: &str,
) -> Result<Vec<u8>, String> {
    let failed = |e: reqwest::Error| format!("{what}: {}", e.without_url());
    let mut answer = client.get(url).send().await.map_err(failed)?;
    if answer.status() != reqwest::StatusCode::OK {
        return Err(format!("{what}: the site answered {}", answer.status()));
    }
    let too_large = || format!("{what} is larger than {cap} bytes");
    if answer.content_length().is_some_and(|len| len > cap as u64) {
        return Err(too_large());
    }
    let mut data = Vec::new();
    while let Some(chunk) = answer.chunk().await.map_err(failed)? {
        if data.len() + chunk.len() > cap {
            return Err(too_large());
        }
        data.extend_from_slice(&chunk);
    }
    Ok(data)
}

/// Downloads the pack the site has now. `Ok(None)`: it is the one named by `have`, and nothing
/// but its index was fetched. The index is proved to be the signer's before any file it names is
/// asked for; the files are proved again by whoever takes the pack into use ([`super::store`]).
pub async fn download(setting: &Setting, have: Option<&str>) -> Result<Option<Fetched>, String> {
    let key = setting.key.ok_or("this build has no key for packs")?;
    let base = base_of(&setting.url)?;
    let client = client(&base)?;
    let at = |path: &str| base.join(path).map_err(|e| e.to_string());
    let index = get(&client, at(INDEX)?, MAX_INDEX_BYTES, INDEX).await?;
    let signature = get(&client, at(SIGNATURE)?, MAX_SIGNATURE_BYTES, SIGNATURE).await?;
    let signature = String::from_utf8(signature).map_err(|_| format!("{SIGNATURE} is not text"))?;
    let listed = signed_index(&key, &index, &signature)?;
    if have == Some(listed.fingerprint.as_str()) {
        return Ok(None);
    }
    setting.allows(&listed.fingerprint)?;
    let mut files = Vec::with_capacity(listed.files.len());
    let mut left = MAX_TOTAL_BYTES;
    for (path, hash) in &listed.files {
        if left == 0 {
            return Err(format!("the pack is larger than {MAX_TOTAL_BYTES} bytes"));
        }
        let url = at(&format!("{FILES_DIR}/{path}"))?;
        let data = get(&client, url, MAX_FILE_BYTES.min(left), path).await?;
        if super::sha256(&data) != *hash {
            return Err(format!(
                "{path} is not the file that was signed: its checksum differs"
            ));
        }
        left -= data.len();
        files.push((path.clone(), data));
    }
    Ok(Some(Fetched {
        index,
        signature,
        files,
    }))
}

/// One look at the site. `Ok(Some)`: another pack is in use now, with this fingerprint.
pub(super) async fn look(
    hub: &Arc<Hub>,
    paths: &Paths,
    setting: &Setting,
) -> Result<Option<String>, String> {
    let have = hub
        .ext
        .current()
        .pack
        .as_ref()
        .map(|p| p.fingerprint.clone());
    let fetched = tokio::time::timeout(WHOLE_TIMEOUT, download(setting, have.as_deref()))
        .await
        .map_err(|_| "the site took too long".to_owned())??;
    let Some(fetched) = fetched else {
        return Ok(None);
    };
    // Checking it reads scripts, and writing it waits for the disk: not on a thread that
    // serves the page.
    let (hub, paths, setting) = (hub.clone(), paths.clone(), setting.clone());
    let stored = tokio::task::spawn_blocking(move || {
        let fingerprint = super::store(&paths, &fetched, &setting)?;
        // All that the files say is made anew and takes the place of the set before, whole.
        hub.ext.reload();
        Ok(fingerprint)
    });
    stored.await.map_err(|e| e.to_string())?.map(Some)
}

impl Fetcher {
    /// Says what a look came to, in the log and for `config check`.
    pub(super) fn note(&self, paths: &Paths, outcome: Result<Option<String>, String>) {
        let mut status = Status::read(paths);
        let before = status.clone();
        let now = super::now();
        let mut last = self.problem.lock().unwrap_or_else(|e| e.into_inner());
        match outcome {
            Ok(new) => {
                if let Some(fingerprint) = new {
                    tracing::info!("the shared pack {} is in use now", short(&fingerprint));
                } else if last.is_some() {
                    tracing::info!("the shared pack is the one the site has again");
                }
                *last = None;
                status.problem = None;
                status.problem_at = None;
                let stale = status
                    .checked
                    .is_none_or(|at| now.saturating_sub(at) >= NOTE_EVERY);
                if stale || before.problem.is_some() {
                    status.checked = Some(now);
                }
            }
            Err(why) => {
                let why = crate::text::clip(&why, 400);
                if last.as_deref() == Some(why.as_str()) {
                    tracing::debug!("the shared pack was not updated: {why}");
                } else {
                    tracing::warn!(
                        "the shared pack was not updated: {why}; what was in use stays in use"
                    );
                }
                if status.problem.as_deref() != Some(why.as_str()) {
                    status.problem_at = Some(now);
                }
                status.problem = Some(why.clone());
                *last = Some(why);
            }
        }
        if status != before {
            status.write(paths);
        }
    }
}

/// Looks at the site until `stop`. Does nothing for a bridge whose setting allows no pack.
pub async fn run(hub: Arc<Hub>, stop: CancellationToken) {
    let mut last: Option<Instant> = None;
    loop {
        let setting = hub.ext.pack_setting();
        if let (None, Some(paths)) = (setting.why_not(), hub.ext.paths()) {
            if let Some(wait) = last.and_then(|at| AT_LEAST_APART.checked_sub(at.elapsed())) {
                tokio::select! {
                    () = stop.cancelled() => return,
                    () = tokio::time::sleep(wait) => {}
                }
            }
            last = Some(Instant::now());
            let outcome = tokio::select! {
                () = stop.cancelled() => return,
                outcome = look(&hub, paths, &setting) => outcome,
            };
            hub.pack.note(paths, outcome);
        }
        let wait = if hub.page.connected() {
            WHILE_PLAYED
        } else {
            OTHERWISE
        };
        tokio::select! {
            () = stop.cancelled() => return,
            () = hub.pack.nudge.notified() => {}
            () = tokio::time::sleep(wait) => {}
        }
    }
}

/// For the log at start: what of a pack there is before the site was asked.
pub fn say_at_start(hub: &Hub) {
    let setting = hub.ext.pack_setting();
    match (setting.why_not(), &hub.ext.current().pack) {
        (Some(why), _) => tracing::info!("no shared pack: {why}"),
        (None, Some(pack)) => tracing::info!(
            "the shared pack {} is in use, as kept in {DIR}/; the site is asked for a newer one",
            short(&pack.fingerprint)
        ),
        (None, None) => tracing::info!("no shared pack is kept yet; the site is asked for one"),
    }
}
