/**
 * The first bridge and the further ones as one transport, so that the hosted agent and speech need not
 * know where a program or an endpoint is. Those of a further bridge are named `bridge/id`, and the
 * handles of its processes `bridge:handle`; what has no such prefix is the first bridge's. Screens,
 * web pages, links and files stay with the first one.
 */
import type { AgentLinkState } from '../agents/agentLink.ts';
import type { BridgeFrameOf, FederationManager, MinimalStream, MinimalTransport, RequestBody, RequestType } from './contracts.ts';
import { MinimalBridgeError } from './transport.ts';
import type { ActiveExecHandle, BridgeFrame, Manifest, McpIngressManifest } from './wire.ts';

export interface FederatedTransport extends MinimalTransport {
  /** Where an agent started as `sourceId` reaches the page's MCP server: at the bridge that runs it. */
  mcpIngressFor(sourceId: string): McpIngressManifest | undefined;
  /** A bridge came or went, or says it has something else. */
  onManifest(listener: () => void): () => void;
  remoteStatuses(): Array<{ id: string; state: AgentLinkState }>;
  /** Of a further bridge that is not one any more, so it will not be back. */
  retired(sourceId: string): boolean;
}

/** A request or a frame, as far as it is routed. */
interface Routed {
  type: string;
  id?: string;
  handle_id?: string;
}

interface Target {
  bridge: string;
  /** Without the prefix. */
  name: string;
}

export function createFederatedTransport(federation: FederationManager): FederatedTransport {
  const { primary } = federation;
  const frameListeners = new Set<(frame: BridgeFrame) => void>();
  const manifestListeners = new Set<() => void>();
  /** Every further bridge there ever was: what names one that is gone must not reach the first. */
  const known = new Set<string>();
  const taps = new Map<string, { transport: MinimalTransport; off: () => void }>();

  const split = (text: string, separator: '/' | ':'): Target | null => {
    for (const bridge of known) {
      if (text.startsWith(bridge + separator)) return { bridge, name: text.slice(bridge.length + 1) };
    }
    return null;
  };

  const tell = (frame: BridgeFrame): void => {
    for (const listener of [...frameListeners]) {
      try {
        listener(frame);
      } catch (error) {
        console.warn('[vr-lobby] a federated bridge listener failed', error);
      }
    }
  };

  /** Listens to each further bridge there is now. Only what its processes say is passed on. */
  const track = (): void => {
    const present = new Set<string>();
    for (const { id } of federation.remotes) {
      const transport = federation.transport(id);
      if (!transport) continue;
      present.add(id);
      known.add(id);
      if (taps.get(id)?.transport === transport) continue;
      taps.get(id)?.off();
      const off = transport.onFrame((frame) => {
        if (frame.type === 'exec.stdout' || frame.type === 'exec.stderr' || frame.type === 'exec.exited') {
          tell({ ...frame, handle_id: `${id}:${frame.handle_id}` });
        }
      });
      taps.set(id, { transport, off });
    }
    for (const [id, tap] of taps) {
      if (present.has(id)) continue;
      tap.off();
      taps.delete(id);
    }
  };
  track();

  const offFederation = federation.onChange(() => {
    track();
    merged = null;
    for (const listener of [...manifestListeners]) {
      try {
        listener();
      } catch (error) {
        console.warn('[vr-lobby] a manifest listener failed', error);
      }
    }
  });

  const connectedRemotes = (): Array<{ id: string; transport: MinimalTransport; manifest: Manifest }> =>
    federation.remotes.flatMap(({ id }) => {
      const transport = federation.transport(id);
      return transport?.state === 'connected' && transport.manifest ? [{ id, transport, manifest: transport.manifest }] : [];
    });

  /** The last merge, and what it was made of: it is asked for every frame. */
  let merged: { own: Manifest; from: Array<Manifest | null>; all: Manifest } | null = null;

  const offered = (transport: MinimalTransport): Manifest | null => (transport.state === 'connected' ? transport.manifest : null);

  const unchanged = (own: Manifest): boolean => {
    if (merged?.own !== own || merged.from.length !== taps.size) return false;
    let i = 0;
    for (const { transport } of taps.values()) if (merged.from[i++] !== offered(transport)) return false;
    return true;
  };

  const manifest = (): Manifest | null => {
    const own = primary.manifest;
    if (!own) return null;
    if (unchanged(own)) return merged!.all;
    const from = [...taps.values()].map(({ transport }) => offered(transport));
    const remotes = connectedRemotes();
    const prefixed = <T extends { id: string }>(bridge: string, items: readonly T[]): T[] =>
      items.map((item) => ({ ...item, id: `${bridge}/${item.id}` }));
    const all =
      remotes.length === 0
        ? own
        : {
            ...own,
            executables: [...own.executables, ...remotes.flatMap((r) => prefixed(r.id, r.manifest.executables))],
            endpoints: [...own.endpoints, ...remotes.flatMap((r) => prefixed(r.id, r.manifest.endpoints))],
          };
    merged = { own, from, all };
    return all;
  };

  const transportOf = (bridge: string): MinimalTransport => {
    const transport = federation.transport(bridge);
    if (!transport) throw new MinimalBridgeError('disconnected', `The bridge ${bridge} is not connected.`);
    return transport;
  };

  /** The processes of all of them. A further bridge that cannot say has none to offer now. */
  const list = async (): Promise<BridgeFrameOf<'exec.listed'>> => {
    const [own, ...more] = await Promise.all([
      primary.request<'exec.list'>({ type: 'exec.list' }),
      ...connectedRemotes().map(async ({ id, transport }): Promise<ActiveExecHandle[]> => {
        try {
          const { handles } = await transport.request<'exec.list'>({ type: 'exec.list' });
          return handles.map((h) => ({ ...h, handle_id: `${id}:${h.handle_id}`, id: `${id}/${h.id}` }));
        } catch (error) {
          console.warn(`[vr-lobby] the programs of the bridge ${id} could not be listed`, error);
          return [];
        }
      }),
    ]);
    return { ...own, handles: [...own.handles, ...more.flat()] };
  };

  const route = async (body: Routed): Promise<unknown> => {
    if (body.type === 'exec.list') return list();
    if (body.type === 'exec.attach') {
      const target = split(body.handle_id ?? '', ':');
      if (!target) return primary.request(body as never);
      const reply = await transportOf(target.bridge).request<'exec.attach'>({ type: 'exec.attach', handle_id: target.name });
      return { ...reply, handle_id: `${target.bridge}:${reply.handle_id}` };
    }
    // Of those routed by `id`; the others have none.
    const target = body.id === undefined ? null : split(body.id, '/');
    if (!target) return primary.request(body as never);
    const reply = (await transportOf(target.bridge).request({ ...body, id: target.name } as never)) as BridgeFrame;
    return reply.type === 'exec.spawned' ? { ...reply, handle_id: `${target.bridge}:${reply.handle_id}` } : reply;
  };

  return {
    get state() {
      return primary.state;
    },
    get manifest() {
      return manifest();
    },
    connect: (url, token) => primary.connect(url, token),
    disconnect: () => primary.disconnect(),
    send(frame) {
      if (frame.type === 'exec.write' || frame.type === 'exec.close') {
        const target = split(frame.handle_id, ':');
        if (target) return federation.transport(target.bridge)?.send({ ...frame, handle_id: target.name }) ?? false;
      }
      return primary.send(frame);
    },
    request: <T extends RequestType>(frame: RequestBody<T>) => route(frame as unknown as Routed) as never,
    async openStream(open): Promise<MinimalStream> {
      const target = split(open.id, '/');
      return target ? transportOf(target.bridge).openStream({ ...open, id: target.name }) : primary.openStream(open);
    },
    onFrame(listener) {
      const off = primary.onFrame(listener);
      frameListeners.add(listener);
      return () => {
        frameListeners.delete(listener);
        off();
      };
    },
    onState: (listener) => primary.onState(listener),
    mcpIngressFor(sourceId) {
      const target = split(sourceId, '/');
      return target ? federation.transport(target.bridge)?.manifest?.mcp_ingress : primary.manifest?.mcp_ingress;
    },
    onManifest(listener) {
      manifestListeners.add(listener);
      return () => void manifestListeners.delete(listener);
    },
    remoteStatuses: () => federation.remotes.map(({ id }) => ({ id, state: federation.transport(id)?.state ?? 'off' })),
    retired(sourceId) {
      const target = split(sourceId, '/');
      return target !== null && !federation.remotes.some((r) => r.id === target.bridge);
    },
    /** Lets go of what it listens to. The transports belong to whoever made them. */
    dispose() {
      offFederation();
      for (const tap of taps.values()) tap.off();
      taps.clear();
      frameListeners.clear();
      manifestListeners.clear();
    },
  };
}
