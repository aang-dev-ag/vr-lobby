//! An endpoint's secret, put where its `auth` says.

use http::header::{AUTHORIZATION, HeaderMap, HeaderName};
use url::Url;

use super::{authorization, endpoint_secret, secret_header};
use crate::contracts::{BridgeState, EndpointAuth, EndpointConfig, Refusal};

/// Adds the secret of an `http` or `ws` endpoint to the request's headers or address. What the
/// page sent under the same name gives way. `ws-subprotocol` and `preamble` are not done here.
pub(super) async fn present(
    state: &BridgeState,
    endpoint: &EndpointConfig,
    url: &mut Url,
    headers: &mut HeaderMap,
) -> Result<(), Refusal> {
    let Some(secret) = endpoint_secret(state, endpoint).await? else {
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
        auth => {
            if let Some(value) = authorization(auth, &secret)? {
                headers.insert(AUTHORIZATION, value);
            }
        }
    }
    Ok(())
}
