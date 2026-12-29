//! The JSON-RPC side of ACP, through the official SDK and untyped: what an agent sends is read by
//! hand, so that a variant or a field this bridge does not know never ends a session. Everything
//! arrives through one handler, in the order in which it was sent.
//!
//! The SDK's raw builder is used on purpose: its `v1()` one checks the version the agent names in
//! `initialize` itself, and the player would get its "Invalid request" instead of being told that
//! the agent speaks another version. The host checks it.

use std::sync::Arc;
use std::time::Duration;

use agent_client_protocol::{
    Agent, Builder, ByteStreams, Client, ConnectionTo, Dispatch, Handled, Responder, UntypedMessage,
};
use serde_json::Value;
use tokio::sync::oneshot;
use tokio_util::compat::{TokioAsyncReadCompatExt, TokioAsyncWriteCompatExt};

/// What the agent sends without being asked. Called from the loop that reads the connection, one
/// message after the other: it must not wait.
pub trait Incoming: Send + Sync + 'static {
    fn notification(&self, method: &str, params: &Value);
    /// A request, which is answered through `reply`, now or later.
    fn request(self: Arc<Self>, method: &str, params: Value, reply: Reply);
    /// An answer to a request of ours, before whatever the agent sent after it is read.
    fn answer(self: Arc<Self>, result: &Value);
    /// The connection is over.
    fn closed(self: Arc<Self>);
}

/// How one request of the agent is answered.
pub struct Reply(Responder<Value>);

impl Reply {
    pub fn ok(self, result: Value) {
        let _ = self.0.respond(result);
    }

    pub fn invalid(self, message: &str) {
        let error = agent_client_protocol::Error::invalid_params().data(Value::from(message));
        let _ = self.0.respond_with_error(error);
    }

    pub fn unknown_method(self) {
        let _ = self
            .0
            .respond_with_error(agent_client_protocol::Error::method_not_found());
    }

    /// Resolves when the agent takes its request back (`$/cancel_request`).
    pub fn taken_back(&self) -> impl Future<Output = ()> + Send + 'static {
        let cancellation = self.0.cancellation();
        async move { cancellation.cancelled().await }
    }
}

/// Why a request of ours got no result.
#[derive(Debug, Clone)]
pub enum RpcFailure {
    /// The agent answered with an error.
    Agent {
        code: i32,
        message: String,
        data: Option<Value>,
    },
    /// The connection is gone.
    Closed,
    Timeout,
}

impl std::fmt::Display for RpcFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Agent { message, .. } => f.write_str(message),
            Self::Closed => f.write_str("the connection closed"),
            Self::Timeout => f.write_str("no answer in time"),
        }
    }
}

/// An open connection. Dropping it closes it.
pub struct Connection {
    cx: ConnectionTo<Agent>,
    incoming: Arc<dyn Incoming>,
    _open: oneshot::Sender<()>,
}

impl Connection {
    /// Speaks ACP over the transport's two streams until it is dropped or they end.
    pub async fn open(
        input: Box<dyn tokio::io::AsyncWrite + Send + Unpin>,
        output: Box<dyn tokio::io::AsyncRead + Send + Unpin>,
        incoming: Arc<dyn Incoming>,
    ) -> Result<Self, RpcFailure> {
        let (ready, readied) = oneshot::channel();
        let (open, closed) = oneshot::channel::<()>();
        let handler = incoming.clone();
        let told = incoming.clone();
        tokio::spawn(async move {
            let result = Builder::new(Client)
                .name("vr-lobby-bridge")
                .on_receive_dispatch(
                    async move |dispatch: Dispatch<UntypedMessage, UntypedMessage>,
                                _cx: ConnectionTo<Agent>| {
                        Ok(handle(&handler, dispatch))
                    },
                    agent_client_protocol::on_receive_dispatch!(),
                )
                .connect_with(
                    ByteStreams::new(input.compat_write(), output.compat()),
                    async move |cx: ConnectionTo<Agent>| {
                        let _ = ready.send(cx.clone());
                        tokio::select! {
                            _ = closed => {}
                            () = cx.incoming_closed() => {}
                        }
                        Ok(())
                    },
                )
                .await;
            if let Err(error) = result {
                tracing::debug!(%error, "the ACP connection ended");
            }
            told.closed();
        });
        let cx = readied.await.map_err(|_| RpcFailure::Closed)?;
        Ok(Self {
            cx,
            incoming,
            _open: open,
        })
    }

    /// Sends a request now; the future resolves with its result.
    pub fn request(
        &self,
        method: &str,
        params: Value,
    ) -> impl Future<Output = Result<Value, RpcFailure>> + Send + 'static {
        let (answered, answer) = oneshot::channel();
        let incoming = self.incoming.clone();
        let sent = UntypedMessage::new(method, params).and_then(|message| {
            self.cx
                .prepare_request(message)
                .on_receiving_result(move |result| {
                    if let Ok(result) = &result {
                        incoming.answer(result);
                    }
                    let _ = answered.send(result);
                    std::future::ready(Ok(()))
                })
        });
        async move {
            sent.map_err(|_| RpcFailure::Closed)?;
            match answer.await {
                Ok(Ok(result)) => Ok(result),
                // The two ways the SDK says the agent is gone. An error the agent sent is
                // neither, whatever it says.
                Ok(Err(error))
                    if agent_client_protocol::is_connection_terminated(&error)
                        || agent_client_protocol::is_incoming_transport_closed(&error) =>
                {
                    Err(RpcFailure::Closed)
                }
                Ok(Err(error)) => Err(RpcFailure::Agent {
                    code: error.code.into(),
                    message: error.message,
                    data: error.data,
                }),
                Err(_) => Err(RpcFailure::Closed),
            }
        }
    }

    pub fn request_within(
        &self,
        limit: Duration,
        method: &str,
        params: Value,
    ) -> impl Future<Output = Result<Value, RpcFailure>> + Send + 'static {
        let request = self.request(method, params);
        async move {
            tokio::time::timeout(limit, request)
                .await
                .unwrap_or(Err(RpcFailure::Timeout))
        }
    }

    pub fn notify(&self, method: &str, params: Value) {
        if let Ok(message) = UntypedMessage::new(method, params) {
            let _ = self.cx.send_notification(message);
        }
    }
}

fn handle(
    incoming: &Arc<dyn Incoming>,
    dispatch: Dispatch<UntypedMessage, UntypedMessage>,
) -> Handled<Dispatch<UntypedMessage, UntypedMessage>> {
    match dispatch {
        Dispatch::Notification(message) => {
            incoming.notification(&message.method, &message.params);
            Handled::Yes
        }
        Dispatch::Request(message, responder) => {
            let (method, params) = message.into_parts();
            incoming.clone().request(&method, params, Reply(responder));
            Handled::Yes
        }
        other @ Dispatch::Response(..) => Handled::No {
            message: other,
            retry: false,
        },
    }
}
