//! Agent World table rule sets, sandboxed QuickJS runtime, `RulesHost`, and `lobby-bridge` client.

pub mod bridge;
pub mod host;
pub mod sandbox;
pub mod shared_script;
pub mod table;
pub mod types;

pub use tokio::sync::oneshot;

pub use bridge::{
    build_target_url, classify_close, encode_base64, encode_speech_wav_16k_mono_i16,
    is_speech_silent, next_backoff_ms, parse_agent_fragment, parse_agent_pairing,
    parse_bridge_address, spawn_agent_link, strip_agent_fragment, AgentLinkClient,
    AgentLinkCommand, AgentLinkEvent, AgentLinkState, AgentPairing, BridgeMessage, BridgeOp,
    CaptureView, CloseAction, NoticeSource, OpError, PageMessage, PlayerHead, PlayerRequest,
    RoomView, Screenshot, StreamResampler, TranscriptResult, WorldNotice, WorldNoticeKind,
    CAPTURE_DEFAULT_WIDTH, CAPTURE_MAX_WIDTH, CAPTURE_MIN_WIDTH, CLIP_MAX_SEC, CLIP_MIN_SEC,
    CLIP_RATE, CLOSE_BAD_TOKEN, CLOSE_REPLACED, DEFAULT_BRIDGE_URL, MAX_BUFFERED_BYTES,
    MAX_REQUEST_CHARS, MAX_SAY_CHARS, MAX_SPEECH_B64_CHARS, MAX_WAITING_REQUESTS, MAX_WAV_BYTES,
    RETRY_MAX_MS, RETRY_MIN_MS, SCREENSHOT_INTERVAL_MS, SILENCE_RMS, WAV_HEADER_BYTES,
};
pub use host::{LoadOutcome, RulesHost, RulesWorldBridge, WorldChange, WATCH_INTERVAL_MS};
pub use sandbox::{
    build_worker_source, lines_before_script, quickjs_sandbox_factory, QuickJsSandbox,
    MAX_CHARS_PER_SEC, MAX_MESSAGES_PER_SEC, MAX_MESSAGE_CHARS, SANDBOX_MAX_STACK_BYTES,
    SANDBOX_MEMORY_LIMIT_BYTES,
};
pub use shared_script::{pack_script, unpack_script_parts};
pub use table::{
    as_scalar, check_emit, check_set_name, match_event, parse_rules, parse_vars, run_rule,
    validate_entity_spec, validate_event, validate_patch, validate_physics_config, Action, CondOp,
    Condition, Rule, RuleEvent, RuleOp, TableContext, When, BUILT_IN_EVENTS,
};
pub use types::{
    FriendCopyState, RuleError, RuleScalar, RuleSetInfo, RuleSetKind, RuleSetState, RuleVars,
    RulesLoadArgs, RulesSnapshot, Sandbox, SandboxEvents, SandboxFactory, SavedCopy, SavedRuleSet,
    RULES_CALLS_PER_SEC, RULES_COPY_EVENT, RULES_EVENT, RULES_LIST_LOG_LINES, RULES_LOG_LINES,
    RULES_LOG_LINE_CHARS, RULES_MAX_ACTIONS, RULES_MAX_CASCADE, RULES_MAX_CONDITIONS,
    RULES_MAX_ERRORS_IN_A_ROW, RULES_MAX_RULES, RULES_MAX_SETS, RULES_MAX_SOURCE_BYTES,
    RULES_MAX_TIMER_S, RULES_MAX_VARS, RULES_MAX_VAR_CHARS, RULES_MIN_TIMER_S, RULES_TICK_HZ,
    RULES_WATCHDOG_MS, SAY_MAX_CHARS,
};
