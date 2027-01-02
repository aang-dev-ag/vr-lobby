import { describe, expect, it } from 'vitest';
import { FakeBridge, MANIFEST } from '../agents/host/acp/fake.testhelper.ts';
import { ExecChannel, ExecRouter } from '../agents/host/acp/client.ts';
import type { MinimalStream, MinimalTransport, RemoteBridge, RequestBody, RequestType } from './contracts.ts';
import { createFederatedTransport } from './federatedTransport.ts';
import { createFederationManager } from './federation.ts';
import type { BridgeFrame, Manifest } from './wire.ts';

const PRIMARY: Manifest = {
  executables: [{ id: 'claude', kind: 'stdio-lines' }],
  endpoints: [{ id: 'mac-bridge', protocol: 'ws' }],
  video: [{ id: 'mac', control: true }],
  mcp_ingress: { url: 'http://127.0.0.1:1/mcp', mcp_stdio: '/msi/bridge' },
  features: { web_fetch: true, open_url: false, file_read: false },
};
const REMOTE: Manifest = {
  ...MANIFEST,
  executables: [
    { id: 'opencode', kind: 'stdio-lines' },
    { id: 'say', kind: 'oneshot-file' },
  ],
  endpoints: [
    { id: 'fluidvoice-stt', protocol: 'http' },
    { id: 'kokoro-tts', protocol: 'http' },
  ],
  mcp_ingress: { url: 'http://127.0.0.1:2/mcp', mcp_stdio: '/mac/bridge' },
};
const TUNNEL: RemoteBridge = { id: 'mac-bridge', kind: 'tunneled', endpoint_id: 'mac-bridge', token: '' };

class Recording extends FakeBridge {
  readonly asked: Array<{ type: string; id?: string }> = [];
  readonly streams: string[] = [];

  override request<T extends RequestType>(frame: RequestBody<T>): Promise<never> {
    const asked = frame as unknown as { type: string; id?: string };
    this.asked.push(asked);
    if (asked.type === 'http.request') return Promise.resolve({ type: 'http.response', req_id: 0, ok: true, status: 200 } as never);
    if (asked.type === 'exec.run') return Promise.resolve({ type: 'exec.result', req_id: 0, ok: true } as never);
    return super.request(frame);
  }

  override openStream(...args: unknown[]): Promise<MinimalStream> {
    this.streams.push((args[0] as { id: string }).id);
    return super.openStream();
  }
}

function setup() {
  const primary = new Recording();
  primary.manifest = PRIMARY;
  const made: Recording[] = [];
  const federation = createFederationManager(primary, {
    createTransport: (): MinimalTransport => {
      const remote = new Recording();
      remote.manifest = REMOTE;
      remote.state = 'off';
      made.push(remote);
      return remote;
    },
  });
  const federated = createFederatedTransport(federation);
  return { primary, made, federation, federated };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve));

describe('the federated transport', () => {
  it('has the programs and endpoints of a connected bridge under its name', () => {
    const { federation, federated, made } = setup();
    let told = 0;
    federated.onManifest(() => told++);
    expect(federated.manifest).toBe(PRIMARY);
    federation.add(TUNNEL);
    expect(told).toBeGreaterThan(0);
    expect(federated.remoteStatuses()).toEqual([{ id: 'mac-bridge', state: 'connected' }]);
    expect(federated.manifest?.executables.map((e) => e.id)).toEqual(['claude', 'mac-bridge/opencode', 'mac-bridge/say']);
    expect(federated.manifest?.endpoints.map((e) => e.id)).toEqual(['mac-bridge', 'mac-bridge/fluidvoice-stt', 'mac-bridge/kokoro-tts']);
    expect(federated.manifest?.video).toEqual(PRIMARY.video);
    expect(federated.manifest?.features).toEqual(PRIMARY.features);
    expect(federated.manifest?.mcp_ingress).toEqual(PRIMARY.mcp_ingress);
    made[0].disconnect();
    expect(federated.manifest).toBe(PRIMARY);
    made[0].connect();
    expect(federated.manifest?.executables).toHaveLength(3);
  });

  it('merges once for as long as the bridges say the same', () => {
    const { federation, federated, made } = setup();
    federation.add(TUNNEL);
    const first = federated.manifest;
    expect(federated.manifest).toBe(first);
    made[0].manifest = { ...REMOTE, executables: [] };
    expect(federated.manifest).not.toBe(first);
    expect(federated.manifest?.executables.map((e) => e.id)).toEqual(['claude']);
  });

  it('sends a request to the bridge its id names', async () => {
    const { federation, federated, primary, made } = setup();
    federation.add(TUNNEL);
    for (const id of ['mac-bridge/fluidvoice-stt', 'mac-bridge/kokoro-tts']) {
      await federated.request<'http.request'>({ type: 'http.request', id, method: 'POST' });
    }
    await federated.request<'exec.run'>({ type: 'exec.run', id: 'mac-bridge/say' });
    expect(made[0].asked.map((a) => a.id)).toEqual(['fluidvoice-stt', 'kokoro-tts', 'say']);
    expect(primary.asked).toEqual([]);
    await federated.request<'http.request'>({ type: 'http.request', id: 'whisper', method: 'GET' });
    expect(primary.asked.map((a) => a.id)).toEqual(['whisper']);
    await expect(federated.openStream({ id: 'mac-bridge/kokoro-tts' })).rejects.toThrow('no streams');
    await expect(federated.openStream({ id: 'mac-bridge' })).rejects.toThrow('no streams');
    expect(made[0].streams).toEqual(['kokoro-tts']);
    expect(primary.streams).toEqual(['mac-bridge']);
  });

  it('keeps the processes of the two bridges apart by their handles', async () => {
    const { federation, federated, primary, made } = setup();
    federation.add(TUNNEL);
    const router = new ExecRouter(federated);
    const local = await ExecChannel.spawn(router, 'claude');
    const far = await ExecChannel.spawn(router, 'mac-bridge/opencode');
    // Both bridges call their first process `h1`.
    expect([local.handleId, far.handleId]).toEqual(['h1', 'mac-bridge:h1']);
    const heard: string[] = [];
    const exits: string[] = [];
    const frames: BridgeFrame[] = [];
    federated.onFrame((frame) => frames.push(frame));
    for (const [name, channel] of [
      ['local', local],
      ['far', far],
    ] as const) {
      channel.listen({
        line: () => heard.push(name),
        stderr: (text) => heard.push(`${name}: ${text}`),
        exited: () => exits.push(name),
      });
    }
    expect(far.write(JSON.stringify({ id: 1, method: 'initialize' }))).toBe(true);
    await tick();
    expect(heard).toEqual(['far']);
    expect(made[0].agent.received).toHaveLength(1);
    expect(primary.agent.received).toHaveLength(0);

    const { handles } = await federated.request<'exec.list'>({ type: 'exec.list' });
    expect(handles.map((h) => [h.handle_id, h.id])).toEqual([
      ['h1', 'claude'],
      ['mac-bridge:h1', 'mac-bridge/opencode'],
    ]);

    // Its output is kept while the bridge is away, and replayed when it is attached to again.
    made[0].disconnect();
    expect(far.write('{}')).toBe(false);
    made[0].connect();
    expect((await far.attach()).truncated).toBe(false);
    await tick();
    expect(frames.filter((f) => f.type === 'exec.stdout').map((f) => f.type === 'exec.stdout' && f.handle_id)).toContain('mac-bridge:h1');

    far.close();
    await tick();
    expect(made[0].agents).toHaveLength(0);
    expect(primary.agents).toHaveLength(1);
    expect(frames.some((f) => f.type === 'exec.exited' && f.handle_id === 'mac-bridge:h1')).toBe(true);
    local.close();
  });

  it('knows where each agent reaches the MCP server', () => {
    const { federation, federated, made } = setup();
    federation.add(TUNNEL);
    expect(federated.mcpIngressFor('claude')).toEqual(PRIMARY.mcp_ingress);
    expect(federated.mcpIngressFor('mac-bridge/opencode')).toEqual(REMOTE.mcp_ingress);
    made[0].manifest = null;
    expect(federated.mcpIngressFor('mac-bridge/opencode')).toBeUndefined();
  });

  it('never gives the first bridge what was for one that is gone', async () => {
    const { federation, federated, primary, made } = setup();
    federation.add(TUNNEL);
    expect(federated.retired('mac-bridge/opencode')).toBe(false);
    federation.remove('mac-bridge');
    expect(federated.retired('mac-bridge/opencode')).toBe(true);
    expect(federated.retired('claude')).toBe(false);
    expect(federated.manifest).toBe(PRIMARY);
    await expect(federated.request<'exec.spawn'>({ type: 'exec.spawn', id: 'mac-bridge/opencode' })).rejects.toThrow('not connected');
    expect(federated.send({ type: 'exec.close', handle_id: 'mac-bridge:h1' })).toBe(false);
    expect(primary.asked).toEqual([]);
    federation.add(TUNNEL);
    await federated.request<'exec.spawn'>({ type: 'exec.spawn', id: 'mac-bridge/opencode' });
    expect(made[1].agents).toHaveLength(1);
    federated.dispose();
  });
});
