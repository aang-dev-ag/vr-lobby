# The Node bridge's example scripts

The example files themselves are in [`protocol/examples/`](../../../protocol/examples/README.md),
shared with the other bridge. These scripts run them against this one. With it running and a lobby
page that speaks its protocol connected, in `tools/lobby-bridge/`:

```sh
node examples/run-example.js ../../protocol/examples/01-ball.json
node examples/keep-score.js     # counts goals for 02-goal.json
```

[`client.js`](client.js) holds the two scripts' calls to the bridge: `api`, `upload` and `wait`.
They read the pairing token from the bridge's configuration folder. If the bridge runs with another
`--port` or `--config-dir`, set `LOBBY_BRIDGE_PORT` or `LOBBY_BRIDGE_TOKEN`.
