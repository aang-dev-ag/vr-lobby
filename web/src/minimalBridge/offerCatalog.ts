/**
 * Tracks and discovers what this player's computer can offer personas (docs/AGENT-LAYERS.md §8, step 7):
 * - Every agent's discovered models & efforts (persisted in `prefs.catalog.agents`).
 * - Multiple voice sources (`prefs.tts` + `prefs.voice_offers`) with Wyoming `describe` & HTTP `/voices` discovery.
 * - Opted-in HTTP MCP endpoints (`prefs.mcp_offers`) listed & invoked through `mcpClient.ts`.
 */
import type { McpOffer, ToolOffer } from '../world/linkFrames.ts';
import type { AgentOfferV2, OffersV2 } from '../persona/instances.ts';
import { isEffort } from '../persona/types.ts';
import type { MinimalBridgePrefs, MinimalStorage, MinimalTransport, TextToSpeechPrefs } from './contracts.ts';
import { createHttpMcpClient, type HttpMcpClient } from './mcpClient.ts';
import { fromBase64 } from './speech/bytes.ts';
import { WyomingDecoder, encodeWyoming } from './speech/wyoming.ts';
import { updatePrefs } from './storage.ts';

/**
 * The id a persona names an agent or a voice by. Personas take letters, digits, - and _, at most 24
 * (persona/types.ts, here and on the other player's page), and those of another computer are
 * `mac-bridge/opencode`: they go by their end and a hash of the whole.
 */
export function offerId(source: string): string {
  if (/^[A-Za-z0-9_-]{1,24}$/.test(source)) return source;
  // FNV-1a.
  let hash = 0x811c9dc5;
  for (let i = 0; i < source.length; i++) hash = Math.imul(hash ^ source.charCodeAt(i), 0x01000193) >>> 0;
  return `${source.replace(/[^A-Za-z0-9_-]+/g, '-').slice(-15)}-${hash.toString(16).padStart(8, '0')}`;
}

const PROBE_TIMEOUT_MS = 3_000;
export const MCP_RETRY_MS = 30_000;
const PLAIN_VOICE_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_VOICES = 256;
const MAX_MODELS = 256;
const MAX_EFFORTS = 64;

const decoder = new TextDecoder();
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const uniq = (items: readonly string[], max: number): string[] => [...new Set(items)].slice(0, max);

function parseHttpVoices(bodyText: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return [];
  }
  const raw = Array.isArray(parsed) ? parsed : isObject(parsed) && Array.isArray(parsed['voices']) ? parsed['voices'] : [];
  const out: string[] = [];
  for (const item of raw) {
    const name = typeof item === 'string' ? item : isObject(item) ? (typeof item['name'] === 'string' ? item['name'] : typeof item['id'] === 'string' ? item['id'] : '') : '';
    if (PLAIN_VOICE_RE.test(name)) out.push(name);
    if (out.length >= MAX_VOICES) break;
  }
  return uniq(out, MAX_VOICES);
}

function parseWyomingVoices(data: Record<string, unknown>): string[] {
  const tts = Array.isArray(data['tts']) ? data['tts'] : [];
  const out: string[] = [];
  for (const program of tts) {
    if (!isObject(program) || !Array.isArray(program['voices'])) continue;
    for (const voice of program['voices']) {
      if (isObject(voice) && typeof voice['name'] === 'string' && PLAIN_VOICE_RE.test(voice['name'])) {
        out.push(voice['name']);
      }
      if (out.length >= MAX_VOICES) return uniq(out, MAX_VOICES);
    }
  }
  return uniq(out, MAX_VOICES);
}

export interface OfferCatalogOptions {
  transport: Pick<MinimalTransport, 'request' | 'openStream'>;
  storage: MinimalStorage;
  prefs: () => MinimalBridgePrefs;
  onChange: () => void;
  mcp?: Pick<HttpMcpClient, 'listTools' | 'callTool'>;
  probeTimeoutMs?: number;
}

export interface OfferCatalog {
  recordAgentOptions(source: string, options: { models?: readonly string[]; efforts?: readonly string[] }): void;
  /** Re-probes configured voice sources and opted-in HTTP MCP endpoints. */
  refresh(sources?: { voices?: boolean; mcp?: boolean }): Promise<void>;
  /** Full offers for all agents, voice sources, and opted-in MCP servers. */
  offers(agents: readonly string[]): Pick<OffersV2, 'agents' | 'voices' | 'mcp'>;
  /** Synthesis settings for any offered voice source id (hashed or raw). */
  /** Stops asking again. */
  dispose(): void;
  voicePrefs(offer: string): TextToSpeechPrefs | null;
  /** Endpoint id for an opted-in MCP offer id (hashed or raw). */
  mcpEndpoint(offer: string): string | null;
  callMcpTool(offer: string, tool: string, args: Record<string, unknown>): Promise<string>;
}

export function createOfferCatalog(opts: OfferCatalogOptions): OfferCatalog {
  const mcp = opts.mcp ?? createHttpMcpClient(opts.transport);
  const timeoutMs = opts.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
  const agentCache = new Map<string, { models: string[]; efforts: string[] }>();
  const voiceCache = new Map<string, string[]>();
  const mcpCache = new Map<string, { tools: ToolOffer[]; error?: string }>();
  let probingVoices = new Set<string>();
  let probingMcp = new Set<string>();

  const loadSeed = (): void => {
    const catalog = opts.prefs().catalog;
    for (const [id, entry] of Object.entries(catalog?.agents ?? {})) {
      if (!agentCache.has(id)) agentCache.set(id, { models: [...entry.models], efforts: [...entry.efforts] });
    }
    for (const [id, voices] of Object.entries(catalog?.voices ?? {})) {
      if (!voiceCache.has(id)) voiceCache.set(id, [...voices]);
    }
  };

  const voiceSources = (): TextToSpeechPrefs[] => {
    const prefs = opts.prefs();
    const list: TextToSpeechPrefs[] = [];
    const seen = new Set<string>();
    const add = (entry: TextToSpeechPrefs | undefined): void => {
      if (!entry) return;
      const key = offerId(entry.source);
      if (seen.has(key)) return;
      seen.add(key);
      list.push(entry);
    };
    add(prefs.tts);
    for (const extra of prefs.voice_offers ?? []) {
      add({ ...extra, ...(prefs.tts?.source === extra.source && prefs.tts.voice ? { voice: prefs.tts.voice } : {}) });
    }
    return list;
  };

  const persistCatalog = (): void => {
    const agents = Object.fromEntries([...agentCache.entries()].map(([id, entry]) => [id, { models: [...entry.models], efforts: [...entry.efforts] }]));
    const voices = Object.fromEntries([...voiceCache.entries()].map(([id, list]) => [id, [...list]]));
    void updatePrefs(opts.storage, (prefs) => ({ ...prefs, catalog: { agents, voices } })).catch((err: unknown) => {
      console.warn('[vr-lobby] the offer catalog could not be saved', err);
    });
  };

  const probeHttpVoices = async (source: string): Promise<string[]> => {
    const response = await opts.transport.request<'http.request'>({
      type: 'http.request',
      id: source,
      method: 'GET',
      path_suffix: 'voices',
      timeout_ms: timeoutMs,
    });
    if (!response.ok || (response.status ?? 0) < 200 || (response.status ?? 0) >= 300) return [];
    const bodyText = response.body_b64 ? decoder.decode(fromBase64(response.body_b64)) : '';
    return parseHttpVoices(bodyText);
  };

  const probeWyomingVoices = async (source: string): Promise<string[]> => {
    const stream = await opts.transport.openStream({ id: source });
    const wyomingDecoder = new WyomingDecoder();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<string[]>((resolve) => {
        timer = setTimeout(() => resolve([]), timeoutMs);
        stream.onclose = () => resolve([]);
        stream.onmessage = (data) => {
          if (typeof data === 'string') return;
          try {
            const info = wyomingDecoder.push(new Uint8Array(data)).find((e) => e.type === 'info');
            if (info) resolve(parseWyomingVoices(info.data));
          } catch {
            resolve([]);
          }
        };
        stream.send(encodeWyoming('describe'));
      });
    } finally {
      clearTimeout(timer);
      stream.onclose = stream.onmessage = null;
      stream.close();
    }
  };

  const probeVoiceSource = async (entry: TextToSpeechPrefs): Promise<void> => {
    if (entry.protocol === 'oneshot-file' || probingVoices.has(entry.source)) return;
    probingVoices.add(entry.source);
    try {
      const found = entry.protocol === 'wyoming' ? await probeWyomingVoices(entry.source) : await probeHttpVoices(entry.source);
      if (found.length === 0) return;
      const before = JSON.stringify(voiceCache.get(entry.source) ?? []);
      voiceCache.set(entry.source, found);
      if (JSON.stringify(found) !== before) {
        persistCatalog();
        opts.onChange();
      }
    } catch {
      // Servers without voice discovery simply fall back to the configured default voice.
    } finally {
      probingVoices.delete(entry.source);
    }
  };

  /** A source whose program is not running yet is asked again, so its tools come without a press on anything. */
  const retries = new Map<string, ReturnType<typeof setTimeout>>();
  let disposed = false;
  const retryLater = (endpointId: string): void => {
    if (disposed || retries.has(endpointId)) return;
    const timer = setTimeout(() => {
      retries.delete(endpointId);
      if ((opts.prefs().mcp_offers ?? []).includes(endpointId)) void probeMcpSource(endpointId);
    }, MCP_RETRY_MS);
    retries.set(endpointId, timer);
  };

  const probeMcpSource = async (endpointId: string): Promise<void> => {
    if (probingMcp.has(endpointId)) return;
    probingMcp.add(endpointId);
    try {
      const tools = await mcp.listTools(endpointId);
      const before = JSON.stringify(mcpCache.get(endpointId) ?? null);
      const next = { tools };
      mcpCache.set(endpointId, next);
      if (JSON.stringify(next) !== before) opts.onChange();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const before = JSON.stringify(mcpCache.get(endpointId) ?? null);
      const next = { tools: [], error: message.slice(0, 200) };
      mcpCache.set(endpointId, next);
      if (JSON.stringify(next) !== before) opts.onChange();
      retryLater(endpointId);
    } finally {
      probingMcp.delete(endpointId);
    }
  };

  loadSeed();

  return {
    recordAgentOptions(source, options) {
      loadSeed();
      const prev = agentCache.get(source) ?? { models: [], efforts: [] };
      const models = options.models && options.models.length > 0 ? uniq(options.models.filter((m) => m.length > 0 && m.length <= 160), MAX_MODELS) : prev.models;
      const efforts = options.efforts && options.efforts.length > 0 ? uniq(options.efforts.filter(isEffort), MAX_EFFORTS) : prev.efforts;
      if (JSON.stringify(prev.models) === JSON.stringify(models) && JSON.stringify(prev.efforts) === JSON.stringify(efforts)) return;
      agentCache.set(source, { models, efforts });
      persistCatalog();
      opts.onChange();
    },

    async refresh(sources = { voices: true, mcp: true }) {
      loadSeed();
      const jobs: Promise<void>[] = [];
      if (sources.voices !== false) {
        for (const entry of voiceSources()) jobs.push(probeVoiceSource(entry));
      }
      if (sources.mcp !== false) {
        for (const endpointId of opts.prefs().mcp_offers ?? []) jobs.push(probeMcpSource(endpointId));
      }
      await Promise.all(jobs);
    },

    offers(agents) {
      loadSeed();
      const prefs = opts.prefs();
      const agentOffers: AgentOfferV2[] = agents.map((id) => {
        const cached = agentCache.get(id);
        const fallbackModels = id === prefs.agent && prefs.model !== undefined ? [prefs.model] : [];
        const fallbackEfforts = id === prefs.agent && prefs.effort !== undefined && isEffort(prefs.effort) ? [prefs.effort] : [];
        const models = cached && cached.models.length > 0 ? cached.models : fallbackModels;
        const efforts = cached && cached.efforts.length > 0 ? cached.efforts : fallbackEfforts;
        return { id: offerId(id), name: id, models, ...(efforts.length > 0 ? { efforts } : {}) };
      });
      const voices = voiceSources().map((entry) => {
        const cached = voiceCache.get(entry.source) ?? [];
        const list = entry.voice && !cached.includes(entry.voice) && PLAIN_VOICE_RE.test(entry.voice) ? uniq([entry.voice, ...cached], MAX_VOICES) : cached;
        return { id: offerId(entry.source), name: entry.source, voices: list };
      });
      const mcpOffers: McpOffer[] = (opts.prefs().mcp_offers ?? []).map((endpointId) => {
        const cached = mcpCache.get(endpointId);
        return {
          id: offerId(endpointId),
          name: endpointId,
          tools: cached?.tools ?? [],
          ...(cached?.error ? { error: cached.error } : {}),
        };
      });
      return { agents: agentOffers, voices, mcp: mcpOffers };
    },

    dispose() {
      disposed = true;
      for (const timer of retries.values()) clearTimeout(timer);
      retries.clear();
    },

    voicePrefs(offer) {
      return voiceSources().find((entry) => offerId(entry.source) === offer) ?? null;
    },

    mcpEndpoint(offer) {
      return (opts.prefs().mcp_offers ?? []).find((endpointId) => offerId(endpointId) === offer) ?? null;
    },

    async callMcpTool(offer, tool, args) {
      const endpointId = (opts.prefs().mcp_offers ?? []).find((id) => offerId(id) === offer);
      if (!endpointId) throw new Error('those tools are not offered');
      return mcp.callTool(endpointId, tool, args);
    },
  };
}
