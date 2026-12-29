/**
 * The first minimal bridge and the further ones (protocol/minimal-bridge-v1.md §8): one dialled
 * directly speaks for itself; one without a certificate the browser trusts is spoken to inside a
 * `ws` endpoint stream of the first, so it needs no address, role or tunnel protocol of its own.
 */
import type { FederationManager, MinimalTransport, RemoteBridge } from './contracts.ts';
import { createMinimalTransport, createStreamSocket } from './transport.ts';
import type { MinimalTransportOptions, SocketTarget, TransportSocket } from './transport.ts';
import { MINIMAL_WS_PATH } from './wire.ts';

/** A tunneled bridge has no address of its own; its sockets are streams of the first one. */
const TUNNEL_URL = `ws://tunnel.invalid${MINIMAL_WS_PATH}`;

export interface FederationOptions {
  /** For the transports of the remotes. */
  transport?: MinimalTransportOptions;
  createTransport?: (opts: MinimalTransportOptions) => MinimalTransport;
}

interface Entry {
  remote: RemoteBridge;
  transport: MinimalTransport;
  unsubscribe: () => void;
}

type Listener = Parameters<FederationManager['onChange']>[0];

const sameRemote = (a: RemoteBridge, b: RemoteBridge): boolean =>
  a.token === b.token &&
  (a.kind === 'direct' ? b.kind === 'direct' && a.url === b.url : b.kind === 'tunneled' && a.endpoint_id === b.endpoint_id);

/** The primary transport stays its maker's: `dispose` takes away the remotes only. */
export function createFederationManager(primary: MinimalTransport, opts: FederationOptions = {}): FederationManager {
  const create = opts.createTransport ?? createMinimalTransport;
  const entries = new Map<string, Entry>();
  const listeners = new Set<Listener>();
  let disposed = false;

  const changed = (): void => {
    const all = [{ id: '', transport: primary }, ...[...entries.values()].map((e) => ({ id: e.remote.id, transport: e.transport }))];
    for (const listener of [...listeners]) {
      try {
        listener(all);
      } catch (error) {
        console.warn('[vr-lobby] a federation listener failed', error);
      }
    }
  };

  /** A socket to the tunneled bridge: its control socket, or that of one of its streams. */
  const tunnel =
    (endpointId: string) =>
    (target: SocketTarget): TransportSocket =>
      createStreamSocket(() =>
        primary.openStream({
          id: endpointId,
          ...(target.streamId !== undefined ? { path_suffix: `stream/${encodeURIComponent(target.streamId)}` } : {}),
          ...(target.protocols.length ? { subprotocols: target.protocols } : {}),
        }),
      );

  const connect = ({ remote, transport }: Entry): void => {
    if (remote.kind === 'direct') transport.connect(remote.url, remote.token);
    else if (primary.state === 'connected') transport.connect(TUNNEL_URL, remote.token);
  };

  const discard = (id: string): boolean => {
    const entry = entries.get(id);
    if (!entry) return false;
    entries.delete(id);
    entry.unsubscribe();
    entry.transport.dispose();
    return true;
  };

  const unsubscribePrimary = primary.onState((state) => {
    for (const entry of [...entries.values()]) {
      if (entry.remote.kind !== 'tunneled') continue;
      // Its stream went with the connection; a new one starts without the old waiting time.
      if (state === 'connected') connect(entry);
      else entry.transport.disconnect();
    }
    changed();
  });

  return {
    primary,
    get remotes() {
      return [...entries.values()].map((e) => e.remote);
    },
    add(remote) {
      // `''` is the primary one's.
      if (disposed || remote.id === '') return;
      const existing = entries.get(remote.id);
      if (existing && sameRemote(existing.remote, remote)) return;
      discard(remote.id);
      const transport = create({
        ...opts.transport,
        ...(remote.kind === 'tunneled' ? { createSocket: tunnel(remote.endpoint_id) } : {}),
      });
      const entry: Entry = { remote, transport, unsubscribe: transport.onState(() => changed()) };
      entries.set(remote.id, entry);
      changed();
      // A listener of that change may have taken it away again.
      if (entries.get(remote.id) === entry) connect(entry);
    },
    remove(id) {
      if (discard(id)) changed();
    },
    transport: (id) => (id === '' ? primary : (entries.get(id)?.transport ?? null)),
    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribePrimary();
      listeners.clear();
      for (const id of [...entries.keys()]) discard(id);
    },
  };
}
