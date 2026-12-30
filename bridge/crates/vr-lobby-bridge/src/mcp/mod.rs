//! The MCP server agents connect to. One [`McpSession`] per MCP session: it is a player-addressable
//! agent of the room, or, when its address carries the `?acp=` nonce of a hosted agent, that
//! agent's own connection with the `ui_*` tools of its panel.

mod defs;
pub use defs::{FileTool, FileToolSpec, Run, ToolSet};
mod room;
pub mod sessions;
pub mod stdio_proxy;
mod ui_tools;

use std::borrow::Cow;
use std::sync::{Arc, OnceLock};

use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, Extensions,
    Implementation, InitializeRequestParams, InitializeResult, ListToolsResult,
    PaginatedRequestParams, ProtocolVersion, ServerCapabilities, ServerConfig,
};
use rmcp::service::{NotificationContext, RequestContext};
use rmcp::{ErrorData, RoleServer, ServerHandler};
use serde_json::{Map, Value};
use tokio_util::sync::CancellationToken;
use vr_lobby_bridge_proto::HOSTED_AGENT_ID;

use crate::hub::{Hub, Reach};
use crate::page_link::PageError;
use crate::persona::has_room_tool;
use crate::ui::Panel;

/// Cancelled when the HTTP client of the current request has hung up.
#[derive(Debug, Clone)]
pub struct CallerGone(pub CancellationToken);

/// Marks a request that came from another computer: it may not name files of this one.
#[derive(Debug, Clone, Copy)]
pub struct RemoteCaller;

pub const SESSION_HEADER: &str = "mcp-session-id";

/// Added to what a tool answers a task whose player has spoken to it.
pub const SPOKEN_TO: &str = "Your player faced your puppet and spoke to you. Call lobby_next_request with timeout_s 0 now to hear what they said, and answer with lobby_say: you may speak for 5 minutes from then. What you do not take within a minute of their saying it goes to the agent that started you instead.";

enum Identity {
    /// An agent the player can talk to, by its id.
    Agent(String),
    /// The hosted agent, writing the panel of one of its conversations.
    Hosted(Arc<Panel>),
}

pub struct McpSession {
    hub: Arc<Hub>,
    reach: Reach,
    identity: OnceLock<Identity>,
}

impl Drop for McpSession {
    fn drop(&mut self) {
        if let Some(Identity::Agent(id)) = self.identity.get() {
            self.hub.dismiss(id);
        }
    }
}

/// What a tool answers with.
pub(crate) type ToolOutcome = Result<CallToolResult, PageError>;

pub(crate) fn text_result(text: impl Into<String>) -> CallToolResult {
    CallToolResult::success(vec![ContentBlock::text(text.into())])
}

pub(crate) fn json_result(value: &Value) -> CallToolResult {
    text_result(value.to_string())
}

/// What one call knows.
pub(crate) struct Call<'a> {
    pub hub: &'a Arc<Hub>,
    /// The id the room knows the caller by.
    pub agent: &'a str,
    pub panel: Option<&'a Arc<Panel>>,
    pub context: &'a RequestContext<RoleServer>,
    pub args: Map<String, Value>,
}

impl Call<'_> {
    pub fn parts(&self) -> Option<&http::request::Parts> {
        self.context.extensions.get::<http::request::Parts>()
    }

    pub fn is_remote(&self) -> bool {
        self.parts()
            .is_some_and(|p| p.extensions.get::<RemoteCaller>().is_some())
    }

    /// Which conversation this is, for the ops that mean the caller's own body where they name no
    /// puppet: each open conversation of the hosted agent has one. Every other agent has one by
    /// its id, which goes along as `by`.
    pub fn who(&self) -> Option<&str> {
        self.panel.map(|p| p.convo.as_str())
    }

    pub fn str(&self, name: &str) -> Option<&str> {
        self.args.get(name).and_then(Value::as_str)
    }

    pub(crate) fn picture_owner(&self) -> crate::pictures::PictureOwner {
        match self.panel {
            Some(panel) => crate::pictures::PictureOwner::Convo(panel.convo.clone()),
            None => crate::pictures::PictureOwner::Agent(self.agent.to_owned()),
        }
    }

    pub(crate) fn loopback_host(&self) -> Option<String> {
        self.parts()
            .and_then(|p| p.headers.get(http::header::HOST))
            .and_then(|h| h.to_str().ok())
            .filter(|h| crate::security::is_loopback_host(h))
            .map(str::to_owned)
            .or_else(|| self.hub.pictures.local_host())
    }
}

fn header<'a>(extensions: &'a Extensions, name: &str) -> Option<&'a str> {
    extensions
        .get::<http::request::Parts>()?
        .headers
        .get(name)?
        .to_str()
        .ok()
}

/// The `acp` parameter of the address the client connected to.
fn nonce(extensions: &Extensions) -> Option<String> {
    let query = extensions.get::<http::request::Parts>()?.uri.query()?;
    url::form_urlencoded::parse(query.as_bytes())
        .find(|(k, _)| k == "acp")
        .map(|(_, v)| v.into_owned())
}

impl McpSession {
    pub fn new(hub: Arc<Hub>, reach: Reach) -> Self {
        Self {
            hub,
            reach,
            identity: OnceLock::new(),
        }
    }

    fn hosted(&self) -> Option<&Arc<Panel>> {
        match self.identity.get() {
            Some(Identity::Hosted(panel)) => Some(panel),
            _ => None,
        }
    }

    fn identify(&self, client: &InitializeRequestParams, extensions: &Extensions) {
        self.identity.get_or_init(|| {
            match nonce(extensions).and_then(|n| self.hub.panels.by_nonce(&n)) {
                Some(panel) => Identity::Hosted(panel),
                None => Identity::Agent(
                    self.hub
                        .admit(self.reach, Some(client.client_info.name.clone())),
                ),
            }
        });
    }

    fn bind(&self, extensions: &Extensions) {
        if let Some(Identity::Agent(id)) = self.identity.get()
            && let Some(session) = header(extensions, SESSION_HEADER)
        {
            self.hub.bind_session(id, session);
        }
    }
}

impl ServerHandler for McpSession {
    fn get_info(&self) -> ServerConfig {
        let hosted = self.hosted().is_some();
        let instructions = self.hub.ext.fresh().tools.instructions(hosted).to_owned();
        InitializeResult::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new("vr-lobby", crate::VERSION))
            .with_instructions(instructions)
    }

    /// Only the versions with sessions: a session is an agent of the room.
    fn supported_protocol_versions(&self) -> Cow<'static, [ProtocolVersion]> {
        Cow::Borrowed(ProtocolVersion::known_up_to(&ProtocolVersion::V_2025_11_25))
    }

    async fn initialize(
        &self,
        request: InitializeRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<InitializeResult, ErrorData> {
        self.identify(&request, &context.extensions);
        context.peer.set_peer_info(request.clone());
        self.negotiate_initialize(&request)
    }

    async fn on_initialized(&self, context: NotificationContext<RoleServer>) {
        self.bind(&context.extensions);
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        self.bind(&context.extensions);
        // Read again if the owner changed a file since: an agent lists the tools once, at the
        // start of a conversation.
        let set = self.hub.ext.fresh().tools.clone();
        let mut tools = set.tools(self.hosted().is_some(), self.hub.voices.choice().as_deref());
        if let Some(running) = self.hosted().and_then(|panel| panel.persona()) {
            tools.retain(|t| has_room_tool(&running.persona.room_tools, &t.name));
            tools.extend(self.hub.personas.tools(running));
        }
        Ok(ListToolsResult::with_all_items(tools))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        self.bind(&context.extensions);
        let (agent, panel) = match self.identity.get() {
            Some(Identity::Agent(id)) => (id.as_str(), None),
            Some(Identity::Hosted(panel)) => (HOSTED_AGENT_ID, Some(panel)),
            None => {
                return Err(ErrorData::invalid_request(
                    "initialize the session first",
                    None,
                ));
            }
        };
        // Until its first call it is a connection, and nobody to the player.
        self.hub.appear(agent);
        let name = request.name.as_ref();
        let args = request.arguments.unwrap_or_default();
        if let Some(running) = panel.and_then(|panel| panel.persona()) {
            if !self.hub.personas.is_up(running) {
                return Err(ErrorData::invalid_params("this persona was stopped", None));
            }
            if let Some(result) = self
                .hub
                .personas
                .call(&self.hub, running, name, args.clone())
                .await
            {
                return Ok(result.into());
            }
            if !has_room_tool(&running.persona.room_tools, name) {
                return Err(ErrorData::invalid_params(
                    format!("this persona does not have the tool \"{name}\""),
                    None,
                ));
            }
        }
        let voices = self.hub.voices.choice().is_some();
        let set = self.hub.ext.current().tools.clone();
        let Some(run) = set
            .run(name)
            .filter(|_| set.has(name, panel.is_some(), voices))
        else {
            return Err(ErrorData::invalid_params(
                format!("unknown tool \"{name}\""),
                None,
            ));
        };
        if let Err(why) = set.validate(name, &args) {
            let message =
                format!("Input validation error: Invalid arguments for tool {name}: {why}");
            return Ok(CallToolResult::error(vec![ContentBlock::text(message)]).into());
        }
        let call = Call {
            hub: &self.hub,
            agent,
            panel,
            context: &context,
            args,
        };
        let outcome = match (run, panel) {
            (defs::Run::Builtin(defs::Builtin::Ui), Some(panel)) => {
                ui_tools::call(name, panel, &call).await
            }
            _ => room::call(name, run, &call).await,
        };
        let mut result = outcome
            .unwrap_or_else(|e| CallToolResult::error(vec![ContentBlock::text(e.to_string())]));
        // A task does not wait for its player: it is told with whatever it called.
        if panel.is_none() && name != "lobby_next_request" && self.hub.spoken_to(agent) {
            result.content.push(ContentBlock::text(SPOKEN_TO));
        }
        Ok(result.into())
    }
}
