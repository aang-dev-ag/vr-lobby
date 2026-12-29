//! What the player can say to the lobby itself rather than to their agent. Only what was spoken is
//! looked at: typed text never is, as there is a switch to press. Which words mean which command
//! is data ([`crate::ext::commands`], `assets/commands.toml`); what a command does is here and in
//! [`crate::hosted`].

use crate::ext::phrases::Taken;

/// A command of the player's.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostCommand {
    AutoApprove(bool),
    SessionNew,
    SessionList,
    /// The place in the list that `SessionList` reads out, from 1.
    SessionOpen(usize),
    /// Hand the conversation in front to the Claude desktop app.
    SessionDesktop,
}

/// The actions that the bridge carries out itself, by the names commands give them.
pub const ACTIONS: [&str; 6] = [
    "auto_approve.on",
    "auto_approve.off",
    "conversation.new",
    "conversation.list",
    "conversation.open",
    "conversation.desktop",
];

/// Turning auto-approve on is said in the words that come with the bridge and in no others: a
/// file does not add a way to it.
pub const NOT_FOR_FILES: &str = "auto_approve.on";

/// Whether an agent's tools are approved unasked is not for a script to say, either way.
pub const OWN_ONLY: [&str; 2] = ["auto_approve.on", "auto_approve.off"];

/// Whether the action is nothing without the number that was said.
pub fn needs_number(action: &str) -> bool {
    action == "conversation.open"
}

/// The built-in command an action's name means, with what was said along with it.
pub fn builtin(action: &str, taken: &Taken) -> Option<HostCommand> {
    Some(match action {
        "auto_approve.on" => HostCommand::AutoApprove(true),
        "auto_approve.off" => HostCommand::AutoApprove(false),
        "conversation.new" => HostCommand::SessionNew,
        "conversation.list" => HostCommand::SessionList,
        "conversation.open" => HostCommand::SessionOpen(taken.number?),
        "conversation.desktop" => HostCommand::SessionDesktop,
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::HostCommand;
    use super::HostCommand::{AutoApprove, SessionDesktop, SessionList, SessionNew, SessionOpen};
    use crate::ext::commands::Commands;

    /// As the commands that come with the bridge read it.
    fn read(said: &str) -> Option<HostCommand> {
        let heard = Commands::built_in().read(said)?;
        super::builtin(&heard.action, &heard.taken)
    }

    #[test]
    fn the_few_forms_of_each_command_are_taken() {
        for (said, command) in [
            ("Auto-approve on.", AutoApprove(true)),
            ("turn on auto approval", AutoApprove(true)),
            ("Enable autoapprove", AutoApprove(true)),
            ("auto approve off", AutoApprove(false)),
            ("Disable auto approve!", AutoApprove(false)),
            ("New conversation.", SessionNew),
            ("start a new chat", SessionNew),
            ("list conversations", SessionList),
            ("Show me my sessions", SessionList),
            ("which conversation?", SessionList),
            ("what chats do I have", SessionList),
            ("conversations", SessionList),
            ("conversation two", SessionOpen(2)),
            ("Switch to conversation number 3.", SessionOpen(3)),
            ("open this on the desktop", SessionDesktop),
            ("send it over to my Claude desktop app", SessionDesktop),
            ("put the conversation in the desktop app", SessionDesktop),
            ("autoapproval off", AutoApprove(false)),
            ("make new session", SessionNew),
            ("which chats", SessionList),
            ("what conversation are there", SessionList),
            ("list the sessions", SessionList),
            ("use chat 9", SessionOpen(9)),
            ("go to session number one", SessionOpen(1)),
            ("hand this chat to the desktop", SessionDesktop),
        ] {
            assert_eq!(read(said), Some(command), "{said}");
        }
    }

    #[test]
    fn a_sentence_that_only_mentions_one_is_for_the_agent() {
        for said in [
            "should I turn on auto approve",
            "auto approve",
            "new conversation about boats",
            "conversation ten",
            "conversation 12",
            "what did we say in this conversation",
            "open the desktop",
            "turn on auto approve on",
            "autoapprove approve on",
            "this chat chat on the desktop",
            "new new chat",
            "",
        ] {
            assert_eq!(read(said), None, "{said}");
        }
        assert_eq!(read(&format!("new chat{}", " ".repeat(200))), None);
    }
}
