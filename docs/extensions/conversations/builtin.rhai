// The bridge's own spoken commands for conversations, as scripts.
//
// A function takes the action of its name: conversation_new(ctx) is called for
// "conversation.new". ctx is what the bridge knows: ctx.front, ctx.conversations, ctx.numbered,
// ctx.number, ctx.text. What a function returns is the lobby's answer to what was said.
// Nothing happens while the script runs: new_conversation(), open(), note() and the others are
// wishes, which the bridge carries out afterwards, each only if it is allowed.

fn title_of(c) {
    if c.title == "" { text("title.untitled") } else { c.title }
}

fn conversation_new(ctx) {
    new_conversation();
    then_note(text("note.new_started"), text("note.new_failed"));
    text("ack.new")
}

fn conversation_desktop(ctx) {
    if ctx.front != () {
        desktop(ctx.front.key);
    }
    text("ack.desktop")
}

fn conversation_list(ctx) {
    let ids = [];
    let list = "";
    for (c, i) in ctx.conversations {
        let marks = "";
        if c.front {
            marks = text("mark.open_now");
        }
        let doing = switch c.state {
            "working" => text("mark.working"),
            "asking" => text("mark.asking"),
            "starting" => text("mark.starting"),
            "error" => text("mark.stopped"),
            "desktop" => text("mark.desktop"),
            _ => "",
        };
        if doing != "" {
            marks += (if marks == "" { "" } else { ", " }) + doing;
        }
        if list != "" {
            list += " · ";
        }
        list += `${i + 1}. ${clip(title_of(c), 40)}`;
        if marks != "" {
            list += ` (${marks})`;
        }
        ids.push(c.id);
    }
    // The numbers the player says next count in this list.
    numbered(ids);
    if ids.is_empty() {
        note(text("note.none_earlier"));
    } else {
        note(text("note.list", #{ list: list }));
    }
    text("ack.list")
}

fn conversation_open(ctx) {
    let list = if ctx.numbered.is_empty() { ctx.conversations } else { ctx.numbered };
    if ctx.number > list.len() {
        note(text("note.no_such", #{ number: ctx.number }));
    } else {
        let c = list[ctx.number - 1];
        open(c.id);
        then_note(
            text("note.now_in", #{ title: clip(title_of(c), 60) }),
            text("note.open_failed")
        );
    }
    text("ack.open", #{ number: ctx.number })
}
