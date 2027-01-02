import { describe, expect, it, vi } from 'vitest';
import { createOfferCatalog, MCP_RETRY_MS } from './offerCatalog.ts';
import { offerId } from './personaStage.ts';
import { toBase64 } from '../../minimalBridge/bytes.ts';
import { encodeWyoming } from '../../speech/wyoming.ts';
import { createMemoryMinimalStorage, defaultPrefs } from '../../minimalBridge/storage.ts';
import type { MinimalBridgePrefs } from '../../minimalBridge/contracts.ts';
import { createServiceStore, sharedOffers } from '../../services/store.ts';

describe('createOfferCatalog', () => {
  it('persists models and efforts across agents and discovers HTTP and Wyoming voices plus MCP tools', async () => {
    const storage = createMemoryMinimalStorage();
    const prefs: MinimalBridgePrefs = {
      ...defaultPrefs(),
      agent: 'claude',
      tts: { protocol: 'openai-http', source: 'kokoro', voice: 'bm_george' },
      voice_offers: [{ protocol: 'wyoming', source: 'piper' }],
      mcp_offers: ['home'],
    };
    await storage.put('prefs', 'prefs', prefs);
    let changes = 0;

    const catalog = createOfferCatalog({
      storage,
      prefs: () => prefs,
      onChange: () => changes++,
      mcp: {
        listTools: async () => [{ name: 'light_on', description: 'Light on', input_schema: { type: 'object' } }],
        callTool: async (_id, tool) => `ran:${tool}`,
      },
      transport: {
        async request() {
          return {
            type: 'http.response',
            req_id: 1,
            ok: true,
            status: 200,
            headers: [],
            body_b64: toBase64(new TextEncoder().encode(JSON.stringify({ voices: ['bm_george', 'am_fenrir'] }))),
          } as never;
        },
        async openStream() {
          const reply = {
            onclose: null as (() => void) | null,
            onmessage: null as ((data: ArrayBuffer | string) => void) | null,
            send() {
              const payload = encodeWyoming('info', { tts: [{ voices: [{ name: 'en_us_joe' }] }] });
              this.onmessage?.(payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength));
            },
            close() {},
          };
          return reply as never;
        },
      },
    });

    catalog.recordAgentOptions('claude', { models: ['sonnet', 'opus'], efforts: ['low', 'high'] });
    catalog.recordAgentOptions('opencode', { models: ['glm-5'], efforts: ['max'] });
    await catalog.refresh();

    const offers = catalog.offers(['claude', 'opencode']);
    expect(offers.agents).toEqual([
      { id: 'claude', name: 'claude', models: ['sonnet', 'opus'], efforts: ['low', 'high'] },
      { id: 'opencode', name: 'opencode', models: ['glm-5'], efforts: ['max'] },
    ]);
    expect(offers.voices).toEqual([
      { id: offerId('kokoro'), name: 'kokoro', voices: ['bm_george', 'am_fenrir'] },
      { id: offerId('piper'), name: 'piper', voices: ['en_us_joe'] },
    ]);
    expect(offers.mcp).toEqual([{ id: 'home', name: 'home', tools: [{ name: 'light_on', description: 'Light on', input_schema: { type: 'object' } }] }]);
    expect(catalog.voicePrefs(offerId('piper'))?.protocol).toBe('wyoming');
    expect(await catalog.callMcpTool('home', 'light_on', {})).toBe('ran:light_on');
    expect(changes).toBeGreaterThanOrEqual(4);
  });

  it('asks a tool source that did not answer again, until it is disposed of', async () => {
    vi.useFakeTimers();
    try {
      let asked = 0;
      const catalog = createOfferCatalog({
        storage: createMemoryMinimalStorage(),
        prefs: () => ({ ...defaultPrefs(), mcp_offers: ['game'] }),
        onChange: () => {},
        mcp: {
          listTools: async () => {
            if (++asked < 2) throw new Error('not running');
            return [{ name: 'a', description: '', input_schema: {} }];
          },
          callTool: async () => '',
        },
        transport: {} as never,
      });
      await catalog.refresh({ voices: false, mcp: true });
      expect(catalog.offers([]).mcp[0]?.error).toBe('not running');
      await vi.advanceTimersByTimeAsync(MCP_RETRY_MS);
      expect(catalog.offers([]).mcp[0]?.tools).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(MCP_RETRY_MS * 3);
      expect(asked).toBe(2);
      catalog.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('auto-offers manifest tts endpoints without voice_offers while keeping sharing opt-in and excluding stt/mcp', async () => {
    const probed: string[] = [];
    const prefs: MinimalBridgePrefs = {
      ...defaultPrefs(),
      tts: { protocol: 'openai-http', source: 'kokoro-tts', voice: 'bm_lewis' },
    };
    const catalog = createOfferCatalog({
      storage: createMemoryMinimalStorage(),
      prefs: () => prefs,
      onChange: () => {},
      transport: {
        manifest: {
          executables: [],
          endpoints: [
            { id: 'kokoro-tts', protocol: 'http', provides: ['tts'] },
            { id: 'guppi-tts', protocol: 'http', provides: ['tts'] },
            { id: 'fluidvoice-stt', protocol: 'http', provides: ['stt'] },
            { id: 't3', protocol: 'http', provides: ['mcp'] },
          ],
          video: [],
          features: { web_fetch: false, open_url: false, file_read: false },
        },
        async request(frame) {
          const asked = frame as unknown as { type: string; id?: string; path_suffix?: string };
          if (asked.type === 'http.request' && asked.path_suffix === 'voices' && asked.id) {
            probed.push(asked.id);
            const voices = asked.id === 'guppi-tts' ? ['guppi'] : ['bm_lewis', 'af_heart'];
            return {
              type: 'http.response',
              req_id: 1,
              ok: true,
              status: 200,
              headers: [],
              body_b64: toBase64(new TextEncoder().encode(JSON.stringify({ voices }))),
            } as never;
          }
          throw new Error(`unexpected request: ${JSON.stringify(asked)}`);
        },
        async openStream() {
          throw new Error('unexpected stream');
        },
      },
    });

    await catalog.refresh({ voices: true, mcp: false });
    expect(probed).toEqual(['kokoro-tts', 'guppi-tts']);
    const offers = catalog.offers([]);
    expect(offers.voices).toEqual([
      { id: offerId('kokoro-tts'), name: 'kokoro-tts', voices: ['bm_lewis', 'af_heart'] },
      { id: offerId('guppi-tts'), name: 'guppi-tts', voices: ['guppi'] },
    ]);
    expect(catalog.voicePrefs(offerId('guppi-tts'))).toEqual({ protocol: 'openai-http', source: 'guppi-tts' });

    const services = createServiceStore(null);
    const shared = sharedOffers({ ...offers, room_tools: [] }, services);
    expect(shared.voices).toEqual([]);
    catalog.dispose();
  });
});
