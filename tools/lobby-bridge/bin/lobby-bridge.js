#!/usr/bin/env node
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadCatalog, resolveAgent } from '../src/acp/catalog.js';
import { startBridge } from '../src/bridge.js';
import { DEFAULT_PORT, MCP_PATH, pairingFragment } from '../src/protocol.js';
import { DEFAULT_PAGES, defaultConfigDir, loadToken, parsePage } from '../src/security.js';
import { createTranscriber } from '../src/transcribe.js';

const agentNames = loadCatalog().map((a) => a.name).join(', ');

const HELP = `Lets an AI agent on this computer build things in your VR lobby.

  node bin/lobby-bridge.js [options]

  --port <n>          Port on 127.0.0.1 (default ${DEFAULT_PORT})
  --origin <address>  Lobby page that may connect; repeat for several. Replaces the defaults,
                      which are the local dev and preview servers.
  --stdio             Speak MCP on stdin/stdout, for agents that start the bridge themselves
  --pair              Print the pairing link and exit
  --new-token         Make a new pairing token; pages paired before have to be paired again
  --config-dir <dir>  Where the token is kept (default ${defaultConfigDir()})
  --help

Hosting an agent (ACP), which can then build you a panel as well. What you ask in the lobby starts a turn of it:

  --acp-agent <agent>    A name from the catalog (${agentNames}),
                         or the command that starts an agent speaking the Agent Client Protocol on stdin and
                         stdout: "my-agent --acp". It is run directly, not by a shell. It has your rights on
                         this computer; the lobby asks you about what it asks permission for, no more.
  --acp-workspace <dir>  Its working directory, with the panel's files (default: "agent" in the config directory)
  --acp-ask-edits        Ask you about its edits of the panel, too. They can be undone, so usually it does not

Speech, for talking to your agent. Without one of these two, the page says that it is not set up:

  --stt-cmd "<command>"  Program on this computer that prints what is said in a recording. {file}
                         stands for the recording, a 16 kHz mono WAV that is deleted afterwards. For
                         whisper.cpp: "whisper-cli -m /path/to/ggml-base.en.bin -nt -np -f {file}"
                         It is run directly, not by a shell; put quotes around names with spaces.
  --stt-url <address>    Server that takes the recording as the multipart field "file" and answers
                         {"text": "..."}: whisper.cpp's server (http://127.0.0.1:8080/inference), or
                         any OpenAI-compatible /v1/audio/transcriptions. Your voice goes there.
  --stt-model <name>     Sent along to --stt-url as the field "model", for servers that need it

  A key for --stt-url goes in the environment variable LOBBY_STT_KEY (sent as a bearer token).
`;

// Standard output belongs to MCP in --stdio mode, so everything for people goes to stderr.
/** @param {string} line */
const log = (line) => void process.stderr.write(`${line}\n`);

async function main() {
  const { values } = parseArgs({
    options: {
      port: { type: 'string' },
      origin: { type: 'string', multiple: true },
      stdio: { type: 'boolean', default: false },
      pair: { type: 'boolean', default: false },
      'new-token': { type: 'boolean', default: false },
      'config-dir': { type: 'string' },
      'stt-cmd': { type: 'string' },
      'stt-url': { type: 'string' },
      'stt-model': { type: 'string' },
      'acp-agent': { type: 'string' },
      'acp-workspace': { type: 'string' },
      'acp-ask-edits': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) return log(HELP);

  const port = values.port === undefined ? DEFAULT_PORT : Number(values.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`--port needs a number from 1 to 65535, got "${values.port}"`);
  const pages = (values.origin ?? DEFAULT_PAGES).map(parsePage);
  if (values['acp-agent'] === undefined && (values['acp-workspace'] !== undefined || values['acp-ask-edits'])) {
    throw new Error('--acp-workspace and --acp-ask-edits need --acp-agent.');
  }
  const hosted = values['acp-agent'] === undefined ? undefined : resolveAgent(values['acp-agent']);
  const configDir = values['config-dir'] ?? defaultConfigDir();
  const token = loadToken(configDir, values['new-token']);

  const pairing = () => {
    log(`Pairing token: ${token}`);
    log('Open the lobby with this link to pair it (it contains the token, so do not share it):');
    for (const { page } of values.origin ? pages : pages.slice(0, 1)) log(`  ${page}${pairingFragment(port, token)}`);
  };
  if (values.pair) return pairing();

  const transcriber = createTranscriber({
    cmd: values['stt-cmd'],
    url: values['stt-url'],
    model: values['stt-model'],
    key: process.env.LOBBY_STT_KEY || undefined,
    log,
  });
  const workspaceDir = resolve(values['acp-workspace'] ?? join(configDir, 'agent'));
  const acp = hosted && {
    command: hosted.command,
    name: hosted.label,
    installHint: hosted.installHint,
    workspaceDir,
    autoAllowEdits: !values['acp-ask-edits'],
  };
  const bridge = await startBridge({ port, origins: pages.map((p) => p.origin), token, log, transcriber, acp }).catch((err) => {
    if (err.code !== 'EADDRINUSE') throw err;
    throw new Error(
      `Port ${port} is taken, probably by a bridge that is already running. Agents can share that one at ` +
        `http://127.0.0.1:${port}${MCP_PATH}, or choose another with --port.`,
    );
  });
  log(`Lobby bridge for agents: http://127.0.0.1:${port}${MCP_PATH}`);
  if (hosted) {
    log(`Hosting ${hosted.label}: ${hosted.command}`);
    // A misspelt name is taken for a command.
    if (!hosted.catalog && !/\s/.test(hosted.command)) log(`(Not a name from the catalog: ${agentNames}.)`);
    log(`Its workspace: ${workspaceDir}`);
  }
  if (transcriber.about) log(transcriber.about);
  pairing();

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void bridge.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  if (values.stdio) {
    // The agent that started us is gone when its end of the pipe closes.
    process.stdin.on('end', stop);
    process.stdin.on('close', stop);
    await bridge.connectAgent(new StdioServerTransport());
  }
}

main().catch((err) => {
  log(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
