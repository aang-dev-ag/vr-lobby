#!/usr/bin/env node
import { appendFileSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { splitCommandLine } from '../src/acp/argv.js';
import { loadCatalog, resolveAgent } from '../src/acp/catalog.js';
import { checkLaunch } from '../src/acp/launch.js';
import { isAutoMode } from '../src/acp/modes.js';
import { cleanLine } from '../src/acp/text.js';
import { startBridge } from '../src/bridge.js';
import { MAX_PROJECTS, loadBridgeConfig } from '../src/config.js';
import { HELPER_VERSION, bridgeArgs, checkDirectory, installedHelperVersion, removeLink, writeLink } from '../src/helperLink.js';
import { DEFAULT_PORT, MAX_AGENT_NAME_CHARS, MCP_PATH, pairingFragment } from '../src/protocol.js';
import { DEFAULT_PAGES, defaultConfigDir, loadToken, parsePage, tokenFile } from '../src/security.js';
import { createSpeaker } from '../src/speak.js';
import { createTranscriber, loadSpeechModule } from '../src/transcribe.js';

const agentNames = loadCatalog().map((a) => a.name).join(', ');

const HELP = `Lets an AI agent on this computer build things in your VR lobby.

  node bin/lobby-bridge.js [options]

  --config <file>     Load bridge, STT, MCP, and ACP providers from a JSON file
                      (default: config.json in the config directory, if present).
                      CLI options override values from the config file.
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
  --acp-name <name>      What you call it, at most ${MAX_AGENT_NAME_CHARS} characters. Otherwise the catalog's name for it, or its own
  --acp-workspace <dir>  Its working directory, with the panel's files (default: "agent" in the config directory)
  --acp-project <dir>    A folder of yours that the agent may work in beside its workspace, in every conversation: it
                         reads there without asking, and asks you about each change. Up to 4, each with its own
                         --acp-project. Also "projects" in config.json
  --acp-ask-edits        Ask you about its edits of the panel, too. They can be undone, so usually it does not
  --acp-ask-tools        Ask you about its use of the room's tools, too (world_*, rules_*, lobby_*, ui_*)
  --acp-mode <id>        The agent's own permission mode to keep it in, for an agent the bridge does not know. The bridge
                         always keeps an agent in a mode in which it asks; if it finds none, the agent is not used
  --acp-allow-auto-mode  Leave the agent in whatever mode it starts in. In some it decides for itself what it may do,
                         and you are not asked. This is not the lobby's auto-approve switch: see the README

Windows, with the lobby's helper installed: let the lobby page start the bridge by itself.

  --link-helper       Remember this command, with all the other options given, in the helper's folder, and
                      exit. From then on, turning the agent on in the page starts the bridge, and it
                      stops with the helper. Run it again to change the options
  --unlink-helper     Forget it again
  --helper-dir <dir>  The helper's folder, if it is not where its setup puts it
  --from-helper <log> Used by the helper: stop when standard input closes; messages go to this file

Speech, for talking to your agent. Without one of these three, the page says that it is not set up:

  --stt-cmd "<command>"  Program on this computer that prints what is said in a recording. {file}
                         stands for the recording, a 16 kHz mono WAV that is deleted afterwards. For
                         whisper.cpp: "whisper-cli -m /path/to/ggml-base.en.bin -nt -np -f {file}"
                         It is run directly, not by a shell; put quotes around names with spaces.
  --stt-url <address>    Server that takes the recording as the multipart field "file" and answers
                         {"text": "..."}: whisper.cpp's server (http://127.0.0.1:8080/inference), or
                         any OpenAI-compatible /v1/audio/transcriptions. Your voice goes there.
  --stt-module <file>    For anything else, such as a recogniser on another machine that speaks its own
                         protocol: a JavaScript file of yours whose default export gets the recording and
                         answers with the text: export default async (wav, { signal, key, model }) => "..."
                         It runs inside the bridge, so use only a file you trust. See the README.
  --stt-model <name>     Sent along to --stt-url as the field "model", for servers that need it, and
                         given to --stt-module

  A recogniser on another machine: REMOTE-SPEECH.md, next to the README.

  A key for --stt-url goes in the environment variable LOBBY_STT_KEY (sent as a bearer token); a
  --stt-module is given it too.

  A voice for agents: what one says is also spoken, from where its body is in the room.
  --tts-cmd "<command>"  Program on this computer that reads the words from its standard input and
                         writes the sound to {file}, as WAV, MP3 or Ogg. For Piper:
                         "piper --model /path/to/voice.onnx --output_file {file}"
                         It is run directly, not by a shell; put quotes around names with spaces.
  --tts-url <address>    Server that takes {"input": "...", "response_format": "wav"} and answers with
                         the sound: any OpenAI-compatible /v1/audio/speech. The words go there.
  --tts-model <name>     Sent along to --tts-url as "model"
  --tts-voice <name>     The voice: sent along to --tts-url as "voice", or put where --tts-cmd has {voice}
  --tts-voices <a,b,c>   Voices a puppet can be given in place of that one (an agent chooses with
                         puppet_voice). Without the list, any name an agent gives is tried. With
                         --tts-cmd the name goes where the command has {voice}, for Piper:
                         "piper --model /path/to/voices/{voice}.onnx --output_file {file}"

  A key for --tts-url goes in the environment variable LOBBY_TTS_KEY (sent as a bearer token).
`;

// Standard output belongs to MCP in --stdio mode, so everything for people goes to stderr.
/** @param {string} line */
let log = (line) => void process.stderr.write(`${line}\n`);

/** A page that keeps being refused must not fill the disk. */
const MAX_LOG_BYTES = 256 * 1024;

/** The helper runs the bridge without a window, so what the window would show goes to a file. @param {string} file */
function logTo(file) {
  writeFileSync(file, '', { mode: 0o600 });
  let left = MAX_LOG_BYTES;
  /** @param {string} line */
  log = (line) => {
    const text = `${new Date().toISOString()} ${line}\n`;
    left -= Buffer.byteLength(text);
    if (left < 0) return;
    try {
      appendFileSync(file, text);
    } catch {
      // The folder went away with the helper, or the disk is full: no reason to stop.
    }
  };
  process.on('uncaughtExceptionMonitor', (err) => log(`The bridge failed: ${err.stack ?? err}`));
}

async function main() {
  const { values, tokens } = parseArgs({
    tokens: true,
    options: {
      config: { type: 'string' },
      port: { type: 'string' },
      origin: { type: 'string', multiple: true },
      stdio: { type: 'boolean', default: false },
      pair: { type: 'boolean', default: false },
      'new-token': { type: 'boolean', default: false },
      'config-dir': { type: 'string' },
      'link-helper': { type: 'boolean', default: false },
      'unlink-helper': { type: 'boolean', default: false },
      'helper-dir': { type: 'string' },
      'from-helper': { type: 'string' },
      'stt-cmd': { type: 'string' },
      'stt-url': { type: 'string' },
      'stt-module': { type: 'string' },
      'stt-model': { type: 'string' },
      'tts-cmd': { type: 'string' },
      'tts-url': { type: 'string' },
      'tts-model': { type: 'string' },
      'tts-voice': { type: 'string' },
      'tts-voices': { type: 'string' },
      'acp-agent': { type: 'string' },
      'acp-name': { type: 'string' },
      'acp-workspace': { type: 'string' },
      'acp-project': { type: 'string', multiple: true },
      'acp-ask-edits': { type: 'boolean', default: false },
      'acp-ask-tools': { type: 'boolean', default: false },
      'acp-mode': { type: 'string' },
      'acp-allow-auto-mode': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) return log(HELP);

  const linking = values['link-helper'] || values['unlink-helper'];
  if (linking || values['from-helper'] !== undefined) {
    const own = values['link-helper'] ? '--link-helper' : values['unlink-helper'] ? '--unlink-helper' : '--from-helper';
    for (const other of /** @type {const} */ (['stdio', 'pair', 'new-token', 'unlink-helper'])) {
      if (values[other] && `--${other}` !== own) throw new Error(`${own} cannot be used together with --${other}`);
    }
    if (linking && values['from-helper'] !== undefined) throw new Error(`${own} cannot be used together with --from-helper`);
  }
  if (values['helper-dir'] !== undefined && !linking) throw new Error('--helper-dir goes with --link-helper or --unlink-helper');
  if (values['unlink-helper']) {
    const file = removeLink(values['helper-dir']);
    return log(file ? `Unlinked: removed ${file}. The lobby page no longer starts the bridge.` : 'No bridge was linked to the helper.');
  }
  if (values['from-helper'] !== undefined) logTo(values['from-helper']);

  const configDir = values['config-dir'] ?? defaultConfigDir();
  const fileConfig = loadBridgeConfig({ explicitPath: values.config, configDir });
  const port = values.port !== undefined ? Number(values.port) : (fileConfig.port ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`--port needs a number from 1 to 65535, got "${values.port}"`);
  const pages = values.origin ? values.origin.map(parsePage) : (fileConfig.pages ?? DEFAULT_PAGES.map(parsePage));
  if (values['acp-agent'] === undefined) {
    const needy = /** @type {const} */ (['acp-name', 'acp-workspace', 'acp-project', 'acp-ask-edits', 'acp-ask-tools', 'acp-mode', 'acp-allow-auto-mode']);
    const given = needy.find((o) => values[o] !== undefined && values[o] !== false);
    if (given && !((given === 'acp-workspace' || given === 'acp-project') && fileConfig.providers.length > 0)) {
      throw new Error(`--${given} needs --acp-agent. So do ${needy.filter((o) => o !== given).map((o) => `--${o}`).join(', ')}.`);
    }
  }
  if (values['acp-workspace'] === '') throw new Error('--acp-workspace needs the name of a directory.');
  const givenName = values['acp-name'] === undefined ? undefined : cleanLine(values['acp-name'], 500);
  if (givenName !== undefined && (!givenName || givenName.length > MAX_AGENT_NAME_CHARS)) {
    throw new Error(`--acp-name needs a name of 1 to ${MAX_AGENT_NAME_CHARS} characters.`);
  }
  const hosted = values['acp-agent'] === undefined ? undefined : resolveAgent(values['acp-agent']);
  const mode = values['acp-mode']?.trim();
  if (mode !== undefined) {
    if (!mode || mode.length > 200) throw new Error('--acp-mode needs the id of one of the agent\'s modes.');
    if (values['acp-allow-auto-mode']) throw new Error('--acp-mode and --acp-allow-auto-mode cannot be used together: one keeps the agent in a mode that asks you, the other leaves it in any.');
    if (isAutoMode(mode, hosted?.autoModes)) throw new Error(`--acp-mode is for a mode in which the agent asks you; in "${cleanLine(mode, 40)}" it decides for itself. If you want that, use --acp-allow-auto-mode.`);
  }
  const workspaceDir = resolve(values['acp-workspace'] ?? fileConfig.workspace ?? join(configDir, 'agent'));
  const isolationRoot = join(configDir, 'opencode-isolated');
  // Named on the command line, they stand in place of those of the config file.
  const projectDirs = [...new Set((values['acp-project']?.length ? values['acp-project'] : fileConfig.projects ?? []).map((dir) => resolve(dir)))];
  if (projectDirs.length > MAX_PROJECTS) throw new Error(`At most ${MAX_PROJECTS} folders can be given with --acp-project.`);
  for (const dir of projectDirs) {
    if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`--acp-project: ${dir} is not a folder on this computer.`);
  }
  const sttCmd = values['stt-cmd'] ?? fileConfig.stt?.cmd;
  const sttUrl = values['stt-url'] ?? fileConfig.stt?.url;
  const sttModule = values['stt-module'] ?? fileConfig.stt?.module;
  const sttModel = values['stt-model'] ?? fileConfig.stt?.model;
  const sttKey = process.env.LOBBY_STT_KEY || fileConfig.stt?.key || undefined;
  const tts = {
    cmd: values['tts-cmd'] ?? fileConfig.tts?.cmd,
    url: values['tts-url'] ?? fileConfig.tts?.url,
    model: values['tts-model'] ?? fileConfig.tts?.model,
    voice: values['tts-voice'] ?? fileConfig.tts?.voice,
    voices: values['tts-voices'] ?? fileConfig.tts?.voices,
  };
  if (values['link-helper']) return link();
  const token = loadToken(configDir, values['new-token']);

  /** Everything is checked as if the bridge were started now: later nobody sees what it says. */
  async function link() {
    const module = sttModule === undefined ? undefined : await loadSpeechModule(sttModule);
    await createTranscriber({ cmd: sttCmd, url: sttUrl, module, model: sttModel }).close();
    await createSpeaker(tts).close();
    if (hosted) {
      checkDirectory(workspaceDir, '--acp-workspace');
      try {
        checkLaunch(splitCommandLine(hosted.command), { cwd: workspaceDir });
      } catch (err) {
        throw new Error(`--acp-agent: ${err instanceof Error ? err.message : String(err)}${hosted.installHint ? ` ${hosted.installHint}` : ''}`);
      }
    }
    const args = bridgeArgs(process.argv.slice(2), tokens);
    const script = fileURLToPath(import.meta.url);
    const file = writeLink({ helperDir: values['helper-dir'], script, args, port, tokenFile: tokenFile(configDir) });
    loadToken(configDir);
    log(`Linked to the lobby helper: wrote ${file}`);
    log('The helper will start the bridge with these options:');
    for (const arg of args) log(`  ${arg}`);
    log(`Pages that may connect: ${pages.map((p) => p.origin).join(', ')}`);
    if (!values.origin && !fileConfig.pages) log('If your lobby is somewhere else, run this again with --origin and its address.');
    if ((sttUrl || sttModule) && process.env.LOBBY_STT_KEY) {
      log('LOBBY_STT_KEY is not written down. The helper passes it on only if it is set for your Windows user, for example with setx.');
    }
    const helper = installedHelperVersion(file);
    if (helper !== null && helper < HELPER_VERSION) {
      log(`The installed helper is version ${helper} and cannot do this yet: it needs version ${HELPER_VERSION}. Update it from the lobby page.`);
    }
    log('Turning the agent on in the lobby page now starts the bridge and pairs the page. No pairing link is needed.');
  }

  const pairing = () => {
    log(`Pairing token: ${token}`);
    log('Open the lobby with this link to pair it (it contains the token, so do not share it):');
    for (const { page } of values.origin || fileConfig.pages ? pages : pages.slice(0, 1)) log(`  ${page}${pairingFragment(port, token)}`);
  };
  if (values.pair) return pairing();

  const transcriber = createTranscriber({
    cmd: sttCmd,
    url: sttUrl,
    module: sttModule === undefined ? undefined : await loadSpeechModule(sttModule),
    model: sttModel,
    key: sttKey,
    log,
  });

  const speaker = createSpeaker({ ...tts, key: process.env.LOBBY_TTS_KEY || fileConfig.tts?.key || undefined, log });

  /** @type {import('../src/hosted.js').AcpOptions | undefined} */
  let acp;
  if (fileConfig.providers.length > 0) {
    /** @type {import('../src/config.js').NormalizedProvider[]} */
    const providers = [...fileConfig.providers];
    let defaultProvider = fileConfig.defaultProvider;
    if (hosted) {
      const cliId = providers.some((p) => p.id === 'cli') ? `cli-${Date.now().toString(36)}` : 'cli';
      providers.unshift({
        id: cliId,
        name: givenName ?? (hosted.catalog ? hosted.label : hosted.name),
        transport: 'stdio',
        command: hosted.command,
        catalog: hosted.catalog,
        installHint: hosted.installHint,
        autoAllowEdits: !values['acp-ask-edits'],
        askRoomTools: values['acp-ask-tools'],
        mode,
        askMode: hosted.askMode,
        autoModes: hosted.autoModes,
        allowAutoMode: values['acp-allow-auto-mode'],
        env: values['acp-allow-auto-mode'] ? undefined : hosted.askEnv,
        isolate: hosted.isolate,
      });
      defaultProvider = cliId;
    }
    acp = { workspaceDir, providers, defaultProvider, mcp: fileConfig.mcp, isolationRoot, projectDirs };
  } else if (hosted) {
    acp = {
      command: hosted.command,
      // Of a command, the agent itself knows better what it is called.
      name: givenName ?? (hosted.catalog ? hosted.label : undefined),
      installHint: hosted.installHint,
      workspaceDir,
      projectDirs,
      autoAllowEdits: !values['acp-ask-edits'],
      askRoomTools: values['acp-ask-tools'],
      mode,
      askMode: hosted.askMode,
      autoModes: hosted.autoModes,
      allowAutoMode: values['acp-allow-auto-mode'],
      // Some agents have to be told to ask in that mode.
      env: values['acp-allow-auto-mode'] ? undefined : hosted.askEnv,
      isolate: hosted.isolate,
      isolationRoot,
    };
  }
  const bridge = await startBridge({ port, origins: pages.map((p) => p.origin), token, log, transcriber, speaker, acp, behaviorsDir: join(configDir, 'behaviors') }).catch((err) => {
    if (err.code !== 'EADDRINUSE') throw err;
    throw new Error(
      `Port ${port} is taken, probably by a bridge that is already running. Agents can share that one at ` +
        `http://127.0.0.1:${port}${MCP_PATH}, or choose another with --port.`,
    );
  });
  log(`Lobby bridge for agents: http://127.0.0.1:${port}${MCP_PATH}`);
  if (fileConfig.file) log(`Loaded config: ${fileConfig.file}`);
  if (fileConfig.providers.length > 0 && !hosted) {
    const active = fileConfig.defaultProvider ?? 'none';
    log(`Configured ACP providers: ${fileConfig.providers.map((p) => `${p.id} (${p.transport})`).join(', ')} [default: ${active}]`);
    log(`Workspace: ${workspaceDir}`);
  } else if (hosted) {
    log(`Hosting ${givenName ?? hosted.label}: ${hosted.command}`);
    // A misspelt name is taken for a command.
    if (!hosted.catalog && !/\s/.test(hosted.command)) log(`(Not a name from the catalog: ${agentNames}.)`);
    log(`Its workspace: ${workspaceDir}`);
    if (values['acp-allow-auto-mode']) log('--acp-allow-auto-mode: the agent stays in whatever permission mode it starts in. It may decide for itself what it does on this computer, without asking you.');
  }
  if (transcriber.about) log(transcriber.about);
  if (speaker.about) log(speaker.about);
  // Not into a file: the token is in it, and the helper gives it to the page itself.
  if (values['from-helper'] === undefined) pairing();

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void bridge.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  if (values['from-helper'] !== undefined) {
    // However the helper ends, killed included, Windows closes its end of the pipe. A signal would not do:
    // on Windows it ends the bridge at once, with a recording or a running transcriber left behind.
    process.stdin.on('end', stop);
    process.stdin.on('close', stop);
    process.stdin.on('error', stop);
    process.stdin.resume();
  }
  if (values.stdio) {
    // The agent that started us is gone when its end of the pipe closes.
    process.stdin.on('end', stop);
    process.stdin.on('close', stop);
    await bridge.connectAgent(new StdioServerTransport());
  }
}

main().catch((err) => {
  // An option that could not be read fails before the log is set up; the helper's player has no window to see it in.
  const at = process.argv.indexOf('--from-helper');
  const linking = process.argv.includes('--link-helper') || process.argv.includes('--unlink-helper');
  if (at !== -1 && process.argv[at + 1] && !linking) logTo(process.argv[at + 1]);
  log(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
