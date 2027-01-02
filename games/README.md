# Games that come with the lobby

Each folder here is a game as files ([the games folder](../docs/AGENT-WORLD-GUIDE.md#the-games-folder)): a
`game.json` and its script. They come with the page: every player has them on the menu (**All settings**, **Assets**).
To change one, copy its folder into a folder `games` that your bridge may read (`roots` of `[features.file_read]` in
its `config.toml`); yours then takes the place of the page's.

| Folder | Game |
|---|---|
| [`block-pyramid/`](block-pyramid/main.js) | **Block Pyramid.** 10 416 loose blocks, and a red launcher: hold it with the grip and pull the trigger, and a cannonball flies where it points. The board beside it also fires, counts what was knocked down and builds the pyramid again. Best in a room of its own, as it is almost 8 m wide and 6 m high. `vars`: `rows` (blocks along the lowest edge, 2 to 34), `power` (metres a second), `best`, and `x`, `z`, `yaw`, where it stands. |
| [`bucket-blitz/`](bucket-blitz/main.js) | **Bucket Blitz.** Six buckets go round on a turntable in a glass case, and each slap of the red button lets one ball fall from the chute above them; three quick ones just fit into a bucket as it passes. Sink all 50 within 30 seconds. A ball that misses bounces about in the case, runs down the funnel under the table and comes back up the tube. Either player's hand on the button counts, and so do the buttons of the board above it. Its two sounds are made by `make-sounds.mjs`. `vars`: `balls`, `seconds`, `speed` (turns a second), `best`. |

`web/src/world/shippedGames.test.ts` reads every game here as the page's folder reader does, starts it in an empty
room and plays it, so `pnpm test` in `web/` fails on a game that does not load.
