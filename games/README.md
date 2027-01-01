# Games that come with the lobby

Each folder here is a game as files ([the games folder](../docs/AGENT-WORLD-GUIDE.md#the-games-folder)): a
`game.json` and its script. The page does not load them from here. A player has them on the menu (**All settings**,
**Assets**) once a folder `games` with them is in one of the folders their bridge may read (`roots` of
`[features.file_read]` in its `config.toml`): copy the folders there, or name a clone of this repository as a root.

| Folder | Game |
|---|---|
| [`bucket-blitz/`](bucket-blitz/main.js) | **Bucket Blitz.** Six buckets go round on a turntable in a glass case, and each slap of the red button lets one ball fall from the chute above them; three quick ones just fit into a bucket as it passes. Sink all 50 within 30 seconds. A ball that misses bounces about in the case, runs down the funnel under the table and comes back up the tube. Either player's hand on the button counts, and so do the buttons of the board above it. Its two sounds are made by `make-sounds.mjs`. `vars`: `balls`, `seconds`, `speed` (turns a second), `best`. |

`web/src/world/shippedGames.test.ts` reads every game here as the page's folder reader does, starts it in an empty
room and plays it, so `pnpm test` in `web/` fails on a game that does not load.
