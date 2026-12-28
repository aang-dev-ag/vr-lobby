import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { splitCommandLine } from './acp/argv.js';
import { loadCatalog, resolveAgent } from './acp/catalog.js';
import { isAutoMode } from './acp/modes.js';
import { cleanLine } from './acp/text.js';
import { MAX_AGENT_NAME_CHARS, isObject } from './protocol.js';
import { parsePage } from './security.js';

/**
 * Unified config loader for `lobby-bridge` (`--config <file>`, or `<config-dir>/config.json`).
 * CLI flags always override values read from the config file.
 *
 * @typedef {'stdio' | 'relay' | 'ws' | 'http'} ProviderTransport
 *
 * @typedef {object} NormalizedProvider
 * @property {string} id
 * @property {string} name
 * @property {ProviderTransport} transport
 * @property {string} [command]        For `stdio`.
 * @property {boolean} [catalog]       Whether `command` came from `agents.json`.
 * @property {string} [installHint]    For `stdio`.
 * @property {string} [url]            For `relay`, `ws`, `http`.
 * @property {string} [agent]          For `relay`: agent profile id on the relay.
 * @property {string} [token]          Resolved bearer token (never sent to the page).
 * @property {Record<string, string>} [headers]  Extra headers for `ws`/`http`.
 * @property {string} [remoteCwd]      Remote workspace path for `ws`/`http` if different from local.
 * @property {string} [mode]           Player-chosen asking mode (`--acp-mode`).
 * @property {string} [askMode]        Catalog asking mode.
 * @property {string[]} [autoModes]    Catalog auto modes.
 * @property {boolean} allowAutoMode
 * @property {boolean} autoAllowEdits
 * @property {boolean} askRoomTools
 * @property {string} [model]          Default ACP model id.
 * @property {string} [effort]         Default ACP effort/thought level id.
 * @property {string[]} [models]       Optional curated model filter/order for VR.
 * @property {Record<string, string>} [env]  Extra env vars for `stdio`.
 * @property {import('./acp/isolation.js').IsolationKind} [isolate]  Isolate this agent from user config/env (`opencode`).
 *
 * @typedef {object} SttConfig
 * @property {string} [cmd]
 * @property {string} [url]
 * @property {string} [module]
 * @property {string} [model]
 * @property {string} [key]
 *
 * @typedef {object} TtsConfig
 * @property {string} [cmd]
 * @property {string} [url]
 * @property {string} [model]
 * @property {string} [voice]
 * @property {string[]} [voices]  The voices a puppet can be given.
 * @property {string} [key]
 *
 * @typedef {object} McpConfig
 * @property {string} [bind]
 * @property {number} [port]
 * @property {string} [publicUrl]
 *
 * @typedef {object} BridgeConfig
 * @property {string | null} file
 * @property {number} [port]
 * @property {Array<{ origin: string, page: string }>} [pages]
 * @property {string} [workspace]
 * @property {string[]} [projects]  Folders the hosted agent may work in beside its workspace, absolute.
 * @property {SttConfig} [stt]
 * @property {TtsConfig} [tts]  The agents' voice (speak.js).
 * @property {McpConfig} [mcp]
 * @property {string | null} defaultProvider
 * @property {NormalizedProvider[]} providers
 */

export const CONFIG_FILE = 'config.json';
/** So many folders of the player's can be given to the hosted agent beside its workspace. */
export const MAX_PROJECTS = 4;
export const MAX_PROVIDERS = 32;
export const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_MODEL_FILTER = 256;

/** @param {unknown} v @returns {v is string} */
const isNonEmptyString = (v) => typeof v === 'string' && v.trim() !== '';

/** @param {unknown} raw @param {string} label @returns {Record<string, string> | undefined} */
function readStringMap(raw, label) {
  if (raw === undefined) return undefined;
  if (!isObject(raw)) throw new Error(`${label} must be an object of string values.`);
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'string') throw new Error(`${label}.${k} must be a string.`);
    out[k] = v;
  }
  return out;
}

/**
 * Resolves a token or API key from either a literal value or an environment variable name.
 * @param {unknown} literal @param {unknown} envName @param {NodeJS.ProcessEnv} env @param {string} label
 * @returns {string | undefined}
 */
function readSecret(literal, envName, env, label) {
  if (literal !== undefined && typeof literal !== 'string') throw new Error(`${label} must be a string.`);
  if (envName !== undefined && (typeof envName !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName))) {
    throw new Error(`${label}Env must be a valid environment variable name.`);
  }
  if (typeof literal === 'string' && literal !== '') return literal;
  if (typeof envName === 'string' && envName !== '') {
    const val = env[envName];
    return val ? val : undefined;
  }
  return undefined;
}

/**
 * Validates a network URL for `relay`, `ws`, or `http`.
 * @param {unknown} raw @param {string[]} protocols @param {string} label
 */
function readEndpointUrl(raw, protocols, label) {
  if (!isNonEmptyString(raw)) throw new Error(`${label} requires a url.`);
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`${label}: invalid url "${cleanLine(raw, 80)}".`);
  }
  if (!protocols.includes(parsed.protocol)) {
    throw new Error(`${label}: url must use ${protocols.join(' or ')}, got "${parsed.protocol}".`);
  }
  return parsed.toString();
}

/**
 * Validates and normalizes one provider entry from `config.json`.
 * @param {unknown} raw
 * @param {number} index
 * @param {object} [opts]
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @param {import('./acp/catalog.js').CatalogAgent[]} [opts.catalog]
 * @returns {NormalizedProvider}
 */
export function normalizeProvider(raw, index = 0, { env = process.env, catalog = loadCatalog() } = {}) {
  const label = `providers[${index}]`;
  if (!isObject(raw)) throw new Error(`${label} must be an object.`);
  if (typeof raw.id !== 'string' || !PROVIDER_ID_RE.test(raw.id)) {
    throw new Error(`${label}.id must match ${PROVIDER_ID_RE}.`);
  }
  const id = raw.id;
  const where = `providers.${id}`;

  /** @type {ProviderTransport} */
  let transport;
  if (raw.transport !== undefined) {
    if (raw.transport !== 'stdio' && raw.transport !== 'relay' && raw.transport !== 'ws' && raw.transport !== 'http') {
      throw new Error(`${where}.transport must be "stdio", "relay", "ws", or "http".`);
    }
    transport = raw.transport;
  } else if (raw.command !== undefined) {
    transport = 'stdio';
  } else if (typeof raw.url === 'string' && /^wss?:/i.test(raw.url.trim())) {
    transport = 'ws';
  } else if (typeof raw.url === 'string' && /^https?:/i.test(raw.url.trim())) {
    transport = 'http';
  } else {
    throw new Error(`${where}: specify "transport", "command", or a ws/wss/http/https "url".`);
  }

  const allowAutoMode = raw.allowAutoMode === true;
  const autoAllowEdits = raw.askEdits !== true;
  const askRoomTools = raw.askTools === true;
  const rawMode = raw.mode === undefined ? undefined : typeof raw.mode === 'string' ? raw.mode.trim() : (() => {
    throw new Error(`${where}.mode must be a string.`);
  })();
  if (rawMode !== undefined && (!rawMode || rawMode.length > 200)) {
    throw new Error(`${where}.mode needs the id of one of the agent's modes.`);
  }
  if (rawMode !== undefined && allowAutoMode) {
    throw new Error(`${where}: "mode" and "allowAutoMode" cannot be used together.`);
  }

  const rawModels = raw.models;
  /** @type {string[] | undefined} */
  let models;
  if (rawModels !== undefined) {
    if (!Array.isArray(rawModels) || rawModels.length > MAX_MODEL_FILTER || rawModels.some((m) => !isNonEmptyString(m) || m.length > 160)) {
      throw new Error(`${where}.models must be an array of up to ${MAX_MODEL_FILTER} non-empty model ids.`);
    }
    models = [...new Set(rawModels.map((m) => m.trim()))];
  }

  const model = raw.model === undefined ? undefined : isNonEmptyString(raw.model) && raw.model.trim().length <= 160
    ? raw.model.trim()
    : (() => { throw new Error(`${where}.model must be a non-empty string up to 160 characters.`); })();
  const effort = raw.effort === undefined ? undefined : isNonEmptyString(raw.effort) && raw.effort.trim().length <= 80
    ? raw.effort.trim()
    : (() => { throw new Error(`${where}.effort must be a non-empty string up to 80 characters.`); })();

  const givenName = raw.name === undefined ? undefined : cleanLine(raw.name, 500);
  if (givenName !== undefined && (!givenName || givenName.length > MAX_AGENT_NAME_CHARS)) {
    throw new Error(`${where}.name must be 1 to ${MAX_AGENT_NAME_CHARS} characters.`);
  }

  /** @type {NormalizedProvider} */
  const provider = {
    id,
    name: givenName ?? id,
    transport,
    allowAutoMode,
    autoAllowEdits,
    askRoomTools,
    ...(rawMode !== undefined ? { mode: rawMode } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(models !== undefined ? { models } : {}),
  };

  if (transport === 'stdio') {
    if (!isNonEmptyString(raw.command)) throw new Error(`${where}: stdio transport requires "command".`);
    const resolved = resolveAgent(raw.command, catalog);
    splitCommandLine(resolved.command);
    provider.command = resolved.command;
    provider.catalog = resolved.catalog;
    if (givenName === undefined) provider.name = cleanLine(resolved.label, MAX_AGENT_NAME_CHARS) || id;
    if (resolved.installHint) provider.installHint = resolved.installHint;
    if (resolved.askMode) provider.askMode = resolved.askMode;
    if (resolved.autoModes) provider.autoModes = resolved.autoModes;
    if (resolved.isolate) provider.isolate = resolved.isolate;
    const extraEnv = readStringMap(raw.env, `${where}.env`);
    const mergedEnv = { ...(allowAutoMode ? {} : resolved.askEnv), ...(extraEnv ?? {}) };
    if (Object.keys(mergedEnv).length > 0) provider.env = mergedEnv;
  } else if (transport === 'relay') {
    provider.url = readEndpointUrl(raw.url, ['ws:', 'wss:'], where);
    const token = readSecret(raw.token, raw.tokenEnv, env, `${where}.token`);
    if (token) provider.token = token;
    if (raw.agent !== undefined) {
      if (typeof raw.agent !== 'string' || !PROVIDER_ID_RE.test(raw.agent)) {
        throw new Error(`${where}.agent must match ${PROVIDER_ID_RE}.`);
      }
      const agentId = raw.agent;
      provider.agent = agentId;
      const known = catalog.find((a) => a.name === agentId.toLowerCase());
      if (known) {
        if (givenName === undefined) provider.name = cleanLine(known.label, MAX_AGENT_NAME_CHARS) || id;
        if (known.askMode) provider.askMode = known.askMode;
        if (known.autoModes) provider.autoModes = known.autoModes;
      }
    }
  } else {
    provider.url = readEndpointUrl(raw.url, transport === 'ws' ? ['ws:', 'wss:'] : ['http:', 'https:'], where);
    const token = readSecret(raw.token, raw.tokenEnv, env, `${where}.token`);
    if (token) provider.token = token;
    const headers = readStringMap(raw.headers, `${where}.headers`);
    if (headers && Object.keys(headers).length > 0) provider.headers = headers;
    if (raw.remoteCwd !== undefined) {
      if (!isNonEmptyString(raw.remoteCwd)) throw new Error(`${where}.remoteCwd must be a non-empty string.`);
      provider.remoteCwd = raw.remoteCwd.trim();
    }
  }

  if (Array.isArray(raw.autoModes)) {
    const extras = raw.autoModes.filter((m) => isNonEmptyString(m) && m.length <= 200).map((m) => m.trim());
    if (extras.length) provider.autoModes = [...new Set([...(provider.autoModes ?? []), ...extras])];
  }
  if (raw.askMode !== undefined) {
    if (!isNonEmptyString(raw.askMode) || raw.askMode.length > 200) throw new Error(`${where}.askMode must be a non-empty mode id.`);
    provider.askMode = raw.askMode.trim();
  }

  if (provider.mode !== undefined && isAutoMode(provider.mode, provider.autoModes)) {
    throw new Error(`${where}.mode is for a mode in which the agent asks you; in "${cleanLine(provider.mode, 40)}" it decides for itself. Use "allowAutoMode": true instead.`);
  }

  return provider;
}

/**
 * Loads `lobby-bridge` config from `explicitPath` (must exist) or `<configDir>/config.json` (optional).
 * @param {object} opts
 * @param {string} [opts.explicitPath]
 * @param {string} opts.configDir
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @param {import('./acp/catalog.js').CatalogAgent[]} [opts.catalog]
 * @returns {BridgeConfig}
 */
export function loadBridgeConfig({ explicitPath, configDir, env = process.env, catalog = loadCatalog() }) {
  const file = explicitPath !== undefined ? resolve(explicitPath) : join(configDir, CONFIG_FILE);
  /** @type {string} */
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err).code;
    if (explicitPath === undefined && code === 'ENOENT') {
      return { file: null, defaultProvider: null, providers: [] };
    }
    throw new Error(`Cannot read config file ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_CONFIG_BYTES) {
    throw new Error(`Config file ${file} exceeds ${MAX_CONFIG_BYTES} bytes.`);
  }
  /** @type {unknown} */
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`Config file ${file} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isObject(raw)) throw new Error(`Config file ${file} must contain a JSON object.`);

  /** @type {BridgeConfig} */
  const config = { file, defaultProvider: null, providers: [] };

  if (raw.port !== undefined) {
    if (!Number.isInteger(raw.port) || /** @type {number} */ (raw.port) < 1 || /** @type {number} */ (raw.port) > 65535) {
      throw new Error(`config.port must be an integer from 1 to 65535.`);
    }
    config.port = /** @type {number} */ (raw.port);
  }

  if (raw.origins !== undefined) {
    if (!Array.isArray(raw.origins) || raw.origins.length === 0 || raw.origins.some((o) => typeof o !== 'string')) {
      throw new Error('config.origins must be a non-empty array of http/https addresses.');
    }
    config.pages = raw.origins.map((o) => parsePage(o));
  }

  if (raw.workspace !== undefined) {
    if (!isNonEmptyString(raw.workspace)) throw new Error('config.workspace must be a non-empty path.');
    config.workspace = resolve(raw.workspace.trim());
  }

  if (raw.projects !== undefined) {
    if (!Array.isArray(raw.projects) || raw.projects.length > MAX_PROJECTS || raw.projects.some((p) => !isNonEmptyString(p))) {
      throw new Error(`config.projects must be an array of at most ${MAX_PROJECTS} folder paths.`);
    }
    config.projects = raw.projects.map((p) => resolve(/** @type {string} */ (p).trim()));
  }

  if (raw.stt !== undefined) {
    if (!isObject(raw.stt)) throw new Error('config.stt must be an object.');
    const stt = raw.stt;
    /** @type {SttConfig} */
    const out = {};
    for (const field of /** @type {const} */ (['cmd', 'url', 'module', 'model'])) {
      if (stt[field] === undefined) continue;
      if (typeof stt[field] !== 'string' || !stt[field].trim()) throw new Error(`config.stt.${field} must be a non-empty string.`);
      out[field] = stt[field].trim();
    }
    const key = readSecret(stt.key, stt.keyEnv, env, 'config.stt.key');
    if (key) out.key = key;
    config.stt = out;
  }

  if (raw.tts !== undefined) {
    if (!isObject(raw.tts)) throw new Error('config.tts must be an object.');
    const tts = raw.tts;
    /** @type {TtsConfig} */
    const out = {};
    for (const field of /** @type {const} */ (['cmd', 'url', 'model', 'voice'])) {
      if (tts[field] === undefined) continue;
      if (typeof tts[field] !== 'string' || !tts[field].trim()) throw new Error(`config.tts.${field} must be a non-empty string.`);
      out[field] = tts[field].trim();
    }
    if (tts.voices !== undefined) {
      if (!Array.isArray(tts.voices) || tts.voices.length === 0 || tts.voices.some((v) => typeof v !== 'string' || !v.trim())) {
        throw new Error('config.tts.voices must be a list of names.');
      }
      out.voices = tts.voices.map((v) => v.trim());
    }
    const key = readSecret(tts.key, tts.keyEnv, env, 'config.tts.key');
    if (key) out.key = key;
    config.tts = out;
  }

  if (raw.mcp !== undefined) {
    if (!isObject(raw.mcp)) throw new Error('config.mcp must be an object.');
    const mcp = raw.mcp;
    /** @type {McpConfig} */
    const out = {};
    if (mcp.bind !== undefined) {
      if (!isNonEmptyString(mcp.bind)) throw new Error('config.mcp.bind must be a non-empty host/address.');
      out.bind = mcp.bind.trim();
    }
    if (mcp.port !== undefined) {
      if (!Number.isInteger(mcp.port) || /** @type {number} */ (mcp.port) < 1 || /** @type {number} */ (mcp.port) > 65535) {
        throw new Error('config.mcp.port must be an integer from 1 to 65535.');
      }
      out.port = /** @type {number} */ (mcp.port);
    }
    if (mcp.publicUrl !== undefined) {
      out.publicUrl = readEndpointUrl(mcp.publicUrl, ['http:', 'https:'], 'config.mcp.publicUrl');
    }
    config.mcp = out;
  }

  if (raw.providers !== undefined) {
    if (!Array.isArray(raw.providers)) throw new Error('config.providers must be an array.');
    if (raw.providers.length > MAX_PROVIDERS) throw new Error(`config.providers supports at most ${MAX_PROVIDERS} entries.`);
    const seen = new Set();
    for (let i = 0; i < raw.providers.length; i++) {
      const p = normalizeProvider(raw.providers[i], i, { env, catalog });
      if (seen.has(p.id)) throw new Error(`Duplicate provider id "${p.id}" in config.providers.`);
      seen.add(p.id);
      config.providers.push(p);
    }
  }

  if (raw.defaultProvider === null) {
    config.defaultProvider = null;
  } else if (raw.defaultProvider !== undefined) {
    if (typeof raw.defaultProvider !== 'string' || !config.providers.some((p) => p.id === raw.defaultProvider)) {
      throw new Error(`config.defaultProvider "${cleanLine(raw.defaultProvider, 40)}" does not match any entry in config.providers.`);
    }
    config.defaultProvider = raw.defaultProvider;
  } else if (config.providers.length > 0) {
    config.defaultProvider = config.providers[0].id;
  }

  return config;
}
