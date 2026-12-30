//! An endpoint's secret: resolved off the async threads with a time limit and at most one read in
//! flight per secret, then put where its `auth` says.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use http::header::{AUTHORIZATION, HeaderMap, HeaderName, HeaderValue};
use tokio::sync::watch;
use url::Url;

use crate::contracts::{
    EndpointAuth, EndpointConfig, Refusal, Secret, SecretRef, SecretResolver, locked,
};

/// How long a request waits for a secret read before giving up (before the page's own timeout).
const SECRET_TIMEOUT: Duration = Duration::from_secs(5);

type Outcome = Option<Result<Secret, ()>>;
type Inflight = Arc<Mutex<HashMap<SecretRef, watch::Receiver<Outcome>>>>;

struct InflightGuard {
    inflight: Inflight,
    reference: SecretRef,
}

impl Drop for InflightGuard {
    fn drop(&mut self) {
        locked(&self.inflight).remove(&self.reference);
    }
}

/// Resolves endpoint secrets without blocking the async runtime or piling up keyring prompts.
#[derive(Clone)]
pub(super) struct SecretLookup {
    resolver: Arc<dyn SecretResolver>,
    inflight: Inflight,
    timeout: Duration,
}

impl SecretLookup {
    pub(super) fn new(resolver: Arc<dyn SecretResolver>) -> Self {
        Self {
            resolver,
            inflight: Arc::default(),
            timeout: SECRET_TIMEOUT,
        }
    }

    pub(super) fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    fn read(&self, reference: &SecretRef) -> watch::Receiver<Outcome> {
        let mut map = locked(&self.inflight);
        if let Some(rx) = map.get(reference) {
            return rx.clone();
        }
        let (tx, rx) = watch::channel(None);
        map.insert(reference.clone(), rx.clone());
        drop(map);
        let resolver = self.resolver.clone();
        let guard = InflightGuard {
            inflight: self.inflight.clone(),
            reference: reference.clone(),
        };
        tokio::task::spawn_blocking(move || {
            let tx = tx;
            let outcome = {
                // Drop the guard before notifying so an immediate retry starts a fresh read.
                let guard = guard;
                resolver.resolve(&guard.reference).map_err(|_| ())
            };
            let _ = tx.send(Some(outcome));
        });
        rx
    }

    pub(super) async fn get(&self, endpoint: &EndpointConfig) -> Result<Option<Secret>, Refusal> {
        if endpoint.auth == EndpointAuth::None {
            return Ok(None);
        }
        let unavailable = || Refusal::new("failed", "the endpoint's secret is not available");
        let reference = endpoint.secret_ref.as_ref().ok_or_else(unavailable)?;
        let mut rx = self.read(reference);
        match tokio::time::timeout(self.timeout, rx.wait_for(Option::is_some)).await {
            Ok(Ok(done)) => match done.as_ref() {
                Some(Ok(secret)) => Ok(Some(secret.clone())),
                _ => Err(unavailable()),
            },
            Ok(Err(_)) => Err(unavailable()),
            Err(_) => Err(timed_out(&endpoint.id, reference)),
        }
    }
}

fn timed_out(endpoint_id: &str, reference: &SecretRef) -> Refusal {
    match reference {
        SecretRef::Keyring(name) => {
            tracing::warn!(
                endpoint = %endpoint_id,
                keyring = %name,
                "timed out reading endpoint secret; the keyring may be waiting for an answer on this computer"
            );
            Refusal::new(
                "failed",
                "the keyring did not answer in time: it may be waiting for an answer on that computer",
            )
        }
        _ => {
            tracing::warn!(endpoint = %endpoint_id, "timed out reading endpoint secret");
            Refusal::new("failed", "reading the endpoint's secret timed out")
        }
    }
}

/// A header that holds the secret, marked so that it is never printed.
pub(super) fn secret_header(value: &str) -> Result<HeaderValue, Refusal> {
    let mut value = HeaderValue::from_str(value)
        .map_err(|_| Refusal::new("failed", "the endpoint's secret cannot be sent"))?;
    value.set_sensitive(true);
    Ok(value)
}

/// Adds the secret of an `http` or `ws` endpoint to the request's headers or address. What the
/// page sent under the same name gives way. `ws-subprotocol` and `preamble` are not done here.
pub(super) async fn present(
    secrets: &SecretLookup,
    endpoint: &EndpointConfig,
    url: &mut Url,
    headers: &mut HeaderMap,
) -> Result<(), Refusal> {
    let Some(secret) = secrets.get(endpoint).await? else {
        return Ok(());
    };
    let name = endpoint.auth_name.as_deref().unwrap_or_default();
    match endpoint.auth {
        EndpointAuth::Header => {
            let name = HeaderName::try_from(name)
                .map_err(|_| Refusal::new("failed", "the endpoint's header is not valid"))?;
            headers.insert(name, secret_header(secret.expose())?);
        }
        EndpointAuth::Query => {
            let kept: Vec<(String, String)> = url
                .query_pairs()
                .filter(|(key, _)| key != name)
                .map(|(key, value)| (key.into_owned(), value.into_owned()))
                .collect();
            url.query_pairs_mut()
                .clear()
                .extend_pairs(kept)
                .append_pair(name, secret.expose());
        }
        EndpointAuth::Bearer => {
            let value = secret_header(&format!("Bearer {}", secret.expose()))?;
            headers.insert(AUTHORIZATION, value);
        }
        EndpointAuth::Token => {
            let value = secret_header(&format!("Token {}", secret.expose()))?;
            headers.insert(AUTHORIZATION, value);
        }
        _ => {}
    }
    Ok(())
}
