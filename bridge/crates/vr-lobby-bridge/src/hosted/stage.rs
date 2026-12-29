//! The hosted agent that is up, and the personas that stand beside it.

use std::sync::{Arc, Mutex, MutexGuard};

use axum::Router;
use tokio::sync::mpsc;

use super::{Hosted, HostedSetup, as_persona};
use crate::config::ProviderSection;
use crate::hub::Hub;
use crate::persona::Order;

pub struct Stage {
    hub: Arc<Hub>,
    /// This node's `/mcp`, for the agents of endpoints.
    tools: Router,
    base: Mutex<Option<HostedSetup>>,
    up: Mutex<Option<Arc<Hosted>>>,
    /// One change at a time: the one before has to be gone first.
    changing: tokio::sync::Mutex<()>,
}

fn lock<T>(of: &Mutex<T>) -> MutexGuard<'_, T> {
    of.lock().unwrap_or_else(|e| e.into_inner())
}

impl Stage {
    pub fn new(hub: Arc<Hub>, tools: Router) -> Arc<Self> {
        let stage = Arc::new(Self {
            hub,
            tools,
            base: Mutex::new(None),
            up: Mutex::new(None),
            changing: tokio::sync::Mutex::new(()),
        });
        let (send, mut asked) = mpsc::unbounded_channel::<Order>();
        stage.hub.personas.set_stage(send);
        let weak = Arc::downgrade(&stage);
        tokio::spawn(async move {
            while let Some(order) = asked.recv().await {
                let Some(stage) = weak.upgrade() else { break };
                stage.carry_out(order).await;
            }
        });
        stage
    }

    /// The configured agent, which takes the place of whoever is up. `greet`: a page may be there
    /// already.
    pub async fn set_base(&self, setup: Option<HostedSetup>, greet: bool) {
        let _one = self.changing.lock().await;
        *lock(&self.base) = setup.clone();
        self.replace(setup, greet).await;
    }

    async fn carry_out(&self, order: Order) {
        let _one = self.changing.lock().await;
        let (Some(base), Some(up)) = (lock(&self.base).clone(), lock(&self.up).clone()) else {
            return;
        };
        match order {
            Order::Start { running, front } => match as_persona(&base, running) {
                Ok(own) => up.add_persona(own, front),
                Err(error) => tracing::error!(%error, "the persona's folder could not be made"),
            },
            Order::Stop { id } => up.remove_persona(&id),
        }
    }

    async fn replace(&self, setup: Option<HostedSetup>, greet: bool) {
        let old = lock(&self.up).take();
        if let Some(old) = old {
            old.retire().await;
        }
        if let Some(mut setup) = setup {
            setup.tools = Some(self.tools.clone());
            let hosted = Hosted::start(self.hub.clone(), setup);
            if greet {
                hosted.greet_connected();
            }
            *lock(&self.up) = Some(hosted);
        }
    }

    /// A changed list of providers, taken without disturbing the conversations. `false`: the
    /// agent has to be started anew.
    pub fn update_providers(&self, providers: &[ProviderSection]) -> bool {
        if let Some(base) = lock(&self.base).as_mut() {
            base.providers = providers.to_vec();
        }
        lock(&self.up)
            .as_ref()
            .is_some_and(|h| h.update_providers(providers))
    }

    /// Takes `[node] auto_approve` of a configuration that was read again.
    pub fn set_auto_approve(&self, on: bool) {
        if let Some(base) = lock(&self.base).as_mut() {
            base.auto_approve = on;
        }
        if let Some(up) = lock(&self.up).as_ref() {
            up.set_auto_approve(on);
        }
    }

    /// How many conversations work now, and whether one waits for the player.
    pub fn activity(&self) -> (usize, bool) {
        lock(&self.up).as_ref().map_or((0, false), |h| h.activity())
    }

    pub async fn close(&self) {
        let _one = self.changing.lock().await;
        let up = lock(&self.up).take();
        if let Some(up) = up {
            up.close().await;
        }
    }
}
