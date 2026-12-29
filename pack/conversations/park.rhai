// "Park the others": ends the processes of the conversations that are open, idle and not in
// front. Each starts again when it is chosen, so nothing is lost.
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
