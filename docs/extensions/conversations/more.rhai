// Three commands the bridge does not have. commands.toml says how each is said.

// "Archive this": puts the conversation in front away. The bridge opens a new one in its place,
// and refuses, with a word to the player, while the conversation is still at work.
fn conversation_archive_this(ctx) {
    let c = ctx.front;
    if c == () || c.persona || c.id == () || c.title == "" {
        return "there is nothing here to archive yet";
    }
    archive(c.id);
    `archiving ${clip(c.title, 40)}`
}

// "Park the others": ends the processes of the conversations that are open, idle and not in
// front. Each starts again when it is chosen.
fn conversation_park_others(ctx) {
    let parked = 0;
    for c in ctx.conversations {
        if c.open && !c.front && c.state == "ready" {
            park(c.key);
            parked += 1;
        }
    }
    if parked == 0 { "no other conversation is idle" } else { `parking ${parked}` }
}

// "Call this boats": names the conversation in front.
fn conversation_rename(ctx) {
    let c = ctx.front;
    if c == () || c.persona || c.id == () {
        return "there is nothing here to name yet";
    }
    rename(c.id, ctx.text);
    `this conversation is now called ${ctx.text}`
}
