import { describe, expect, it, vi } from 'vitest';
import { createOfferCatalog, MCP_RETRY_MS } from './offerCatalog.ts';
import { offerId } from './personaStage.ts';
import { toBase64 } from './speech/bytes.ts';
import { encodeWyoming } from './speech/wyoming.ts';
import { createMemoryMinimalStorage, defaultPrefs } from './storage.ts';
import type { MinimalBridgePrefs } from './contracts.ts';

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
});
