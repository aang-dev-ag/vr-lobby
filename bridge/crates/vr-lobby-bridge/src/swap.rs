//! A router that can be replaced while it serves: a reloaded configuration takes effect for the
//! next request, and a connection that is already open stays as it was.

use std::convert::Infallible;
use std::sync::{Arc, RwLock};

use axum::Router;
use axum::extract::Request;
use axum::response::IntoResponse;
use tower::ServiceExt;

#[derive(Clone)]
pub struct Swappable(Arc<RwLock<Router>>);

impl Swappable {
    pub fn new(router: Router) -> Self {
        Self(Arc::new(RwLock::new(router)))
    }

    pub fn set(&self, router: Router) {
        *self.0.write().unwrap_or_else(|e| e.into_inner()) = router;
    }

    /// The router to serve: it asks for the current one on every request.
    pub fn serving(&self) -> Router {
        let current = self.0.clone();
        Router::new().fallback_service(tower::service_fn(move |request: Request| {
            let router = current.read().unwrap_or_else(|e| e.into_inner()).clone();
            async move { Ok::<_, Infallible>(router.oneshot(request).await.into_response()) }
        }))
    }
}
