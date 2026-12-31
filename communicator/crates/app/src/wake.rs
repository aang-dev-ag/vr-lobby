//! What ends the main loop's sleep early.

use comm_lobby::LobbyEvent;

#[derive(Debug)]
pub enum Wake {
    /// A Unix signal's number.
    Signal(i32),
    /// From the lobby connection of that generation.
    Lobby(u64, LobbyEvent),
    /// The update check or install finished.
    Update(crate::updates::Done),
    /// An MCP tool call to answer.
    Mcp(crate::mcp::Request),
    /// The speech server answered, or typing ended.
    Dictation(crate::dictate::Done),
}
