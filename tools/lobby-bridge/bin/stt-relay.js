#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { startRelay } from '../src/relay.js';
import { createTranscriber } from '../src/transcribe.js';

const DEFAULT_PORT = 8090;

const HELP = `Lets a lobby bridge on another machine have speech written down by a program on this one.

  node bin/stt-relay.js --stt-cmd "<command>" [options]

  --stt-cmd "<command>"  Program on this machine that prints what is said in a recording. {file} stands
                         for the recording, a 16 kHz mono WAV that is deleted afterwards. It is run
                         directly, not by a shell; put quotes around names with spaces.
  --host <address>       Address of this machine to listen on (default 127.0.0.1, which only this
                         machine can reach). Give its address on your home network or tailnet.
  --port <n>             Port (default ${DEFAULT_PORT})
  --help

Any --host but this machine itself needs a key of your choice in the environment variable LOBBY_STT_KEY.
Start the bridge on the other machine with the same LOBBY_STT_KEY and
  --stt-url http://<this machine>:${DEFAULT_PORT}/inference
The recording and the key travel as they are, not encrypted: use a network you trust, or a tailnet.
`;

/** @param {string} line */
const log = (line) => void process.stderr.write(`${line}\n`);

async function main() {
  const { values } = parseArgs({
    options: {
      'stt-cmd': { type: 'string' },
      host: { type: 'string', default: '127.0.0.1' },
      port: { type: 'string' },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) return log(HELP);
  const port = values.port === undefined ? DEFAULT_PORT : Number(values.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`--port needs a number from 1 to 65535, got "${values.port}"`);
  const key = process.env.LOBBY_STT_KEY || undefined;
  const host = /** @type {string} */ (values.host);

  const transcriber = createTranscriber({ cmd: values['stt-cmd'], log });
  const relay = await startRelay({ host, port, transcriber, key, log }).catch((err) => {
    if (err.code === 'EADDRINUSE') throw new Error(`Port ${port} is taken. Choose another with --port.`);
    if (err.code === 'EADDRNOTAVAIL') throw new Error(`${host} is not an address of this machine.`);
    throw err;
  });
  log(`${transcriber.about}`);
  log(`Bridges reach it with --stt-url http://${host.includes(':') ? `[${host}]` : host}:${relay.port}/inference${key ? ' and the same LOBBY_STT_KEY' : ''}`);

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void relay.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((err) => {
  log(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
