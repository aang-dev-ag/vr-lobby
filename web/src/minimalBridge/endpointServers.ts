/**
 * Servers behind endpoints that run only while they are used: a voice engine, say. The bridge's
 * configuration pairs them by name: a `stdio-bytes` executable with the id of an endpoint is the program
 * that serves it (minimal-bridge/README.md, "Voices that run only while they are used").
 *
 * When nothing answers on such an endpoint, the page starts its program, waits until it answers and goes
 * on, so that what was asked is not lost. It ends the program when the endpoint has not been used for a
 * while. A server that already answers, started some other way, is used as it is and never ended. The
 * bridge does the rest by itself: a program outlives the page only for its grace time, and never the bridge.
 */
import type { BridgeFrameOf, MinimalStream, MinimalTransport, RequestBody, RequestType } from './contracts.ts';

/** What the bridge says, in these words, when nothing listens where an endpoint points. */
const NOT_RUNNING = 'could not connect to the endpoint';
const IDLE_MS = 5 * 60_000;
const READY_MS = 30_000;
const RETRY_MS = 200;
/** As much of what a program said as goes into the reason it gives. */
const SAID_CHARS = 240;

export interface EndpointServersOptions {
  /** How long a server may stay unused. */
  idleMs?: number;
  /** How long a started server has to answer. */
  readyMs?: number;
  retryMs?: number;
  /** A server was started and answers, after this long. */
  onStarted?: (id: string, ms: number) => void;
}

export interface EndpointServers {
  /** The same transport, whose `openStream` and `http.request` start what does not run. */
  readonly transport: MinimalTransport;
  /** Stops watching. What runs is left to the bridge: a reloaded page takes it up again. */
  dispose(): void;
}

interface Server {
  id: string;
  /** Of the process this page started or took up; null when it has none. */
  handle: string | null;
  starting: Promise<void> | null;
  uses: number;
  idle: ReturnType<typeof setTimeout> | null;
  /** This page ended it, or saw it end: nothing is there to be asked first. */
  stopped: boolean;
  /** The end of what the program wrote to its error output. */
  said: string;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const notRunning = (error: unknown): boolean => messageOf(error) === NOT_RUNNING;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A stream that says once when it is done with, whoever closes it. */
function watched(stream: MinimalStream, done: () => void): MinimalStream {
  const out: MinimalStream = {
    id: stream.id,
    send: (data) => stream.send(data),
    close: () => {
      done();
      stream.close();
    },
    onmessage: null,
    onclose: null,
  };
  stream.onmessage = (data) => out.onmessage?.(data);
  stream.onclose = (code) => {
    done();
    out.onclose?.(code);
  };
  return out;
}

export function createEndpointServers(inner: MinimalTransport, options: EndpointServersOptions = {}): EndpointServers {
  const idleMs = options.idleMs ?? IDLE_MS;
  const readyMs = options.readyMs ?? READY_MS;
  const retryMs = options.retryMs ?? RETRY_MS;
  const servers = new Map<string, Server>();
  let disposed = false;

  const startable = (id: string): boolean => {
    const manifest = inner.manifest;
    return manifest !== null && manifest.endpoints.some((e) => e.id === id) && manifest.executables.some((e) => e.id === id && e.kind === 'stdio-bytes');
  };

  const serverOf = (id: string): Server => {
    let server = servers.get(id);
    if (!server) servers.set(id, (server = { id, handle: null, starting: null, uses: 0, idle: null, stopped: false, said: '' }));
    return server;
  };

  const rest = (server: Server): void => {
    if (server.idle !== null) clearTimeout(server.idle);
    server.idle = null;
    if (disposed || server.uses > 0 || server.handle === null) return;
    server.idle = setTimeout(() => {
      server.idle = null;
      const handle = server.handle;
      if (handle === null || server.uses > 0) return;
      server.handle = null;
      server.stopped = true;
      inner.send({ type: 'exec.close', handle_id: handle });
    }, idleMs);
  };

  /** Counts a use, and gives what ends it, once. */
  const use = (server: Server): (() => void) => {
    server.uses++;
    if (server.idle !== null) clearTimeout(server.idle);
    server.idle = null;
    let over = false;
    return () => {
      if (over) return;
      over = true;
      server.uses--;
      rest(server);
    };
  };

  /** Takes up the process of an earlier page, where the bridge still has it. */
  const takeUp = async (server: Server): Promise<boolean> => {
    const { handles } = await inner.request<'exec.list'>({ type: 'exec.list' });
    const found = handles.find((h) => h.id === server.id);
    if (!found) return false;
    await inner.request<'exec.attach'>({ type: 'exec.attach', handle_id: found.handle_id });
    server.handle = found.handle_id;
    server.stopped = false;
    return true;
  };

  const start = (server: Server): Promise<void> =>
    (server.starting ??= (async () => {
      // It runs, and may still be getting ready.
      if (server.handle !== null || (await takeUp(server))) return;
      server.said = '';
      try {
        server.handle = (await inner.request<'exec.spawn'>({ type: 'exec.spawn', id: server.id })).handle_id;
        server.stopped = false;
      } catch (error) {
        throw new Error(`the program of "${server.id}" could not be started: ${messageOf(error)}`);
      }
    })().finally(() => (server.starting = null)));

  /** Does it, and where nothing answers, starts the program and does it again until something does. */
  const reach = async <T>(server: Server, attempt: () => Promise<T>): Promise<T> => {
    // Asking a port that nothing listens on takes Windows two seconds, so it is not asked when known.
    if (!server.stopped) {
      try {
        return await attempt();
      } catch (error) {
        if (!notRunning(error)) throw error;
      }
    }
    const began = Date.now();
    await start(server);
    for (;;) {
      try {
        const got = await attempt();
        options.onStarted?.(server.id, Date.now() - began);
        return got;
      } catch (error) {
        if (!notRunning(error)) throw error;
        const said = server.said.trim() ? `: ${server.said.trim()}` : '';
        if (server.handle === null) throw new Error(`the program of "${server.id}" ended as it started${said}`);
        if (Date.now() - began >= readyMs) throw new Error(`the program of "${server.id}" did not answer within ${Math.round(readyMs / 1000)} s${said}`);
        await sleep(retryMs);
      }
    }
  };

  /** After a reload or a dropped connection: what still runs is this page's again, and rests when unused. */
  const takeUpAll = (): void => {
    const ids = inner.manifest?.endpoints.map((e) => e.id).filter(startable) ?? [];
    if (!ids.length) return;
    void (async () => {
      for (const id of ids) {
        const server = serverOf(id);
        if (server.handle === null && server.starting === null && (await takeUp(server))) rest(server);
      }
    })().catch((error: unknown) => console.warn('[vr-lobby] the running servers could not be taken up', error));
  };

  const offFrame = inner.onFrame((frame) => {
    if (frame.type !== 'exec.exited' && frame.type !== 'exec.stderr') return;
    for (const server of servers.values()) {
      if (server.handle !== frame.handle_id) continue;
      if (frame.type === 'exec.stderr') server.said = (server.said + frame.text).slice(-SAID_CHARS);
      else {
        server.handle = null;
        server.stopped = true;
      }
    }
  });
  const offState = inner.onState((state) => {
    if (state === 'connected') return takeUpAll();
    // Its handles are of a connection that is gone.
    for (const server of servers.values()) {
      server.handle = null;
      server.stopped = false;
      rest(server);
    }
  });
  if (inner.state === 'connected') takeUpAll();

  const http = async (frame: RequestBody<'http.request'>): Promise<BridgeFrameOf<'http.response'>> => {
    const server = serverOf(frame.id);
    const done = use(server);
    let last: BridgeFrameOf<'http.response'> | null = null;
    try {
      return await reach(server, async () => {
        last = await inner.request<'http.request'>(frame);
        if (!last.ok && last.error === NOT_RUNNING) throw new Error(NOT_RUNNING);
        return last;
      });
    } finally {
      done();
    }
  };

  // Everything else is the transport's own.
  const transport = Object.create(inner) as MinimalTransport;
  transport.request = <T extends RequestType>(frame: RequestBody<T>) => {
    if (frame.type !== 'http.request') return inner.request(frame);
    const asked = frame as unknown as RequestBody<'http.request'>;
    return startable(asked.id) ? (http(asked) as never) : inner.request(frame);
  };
  transport.openStream = async (open) => {
    if (!startable(open.id)) return inner.openStream(open);
    const server = serverOf(open.id);
    const done = use(server);
    try {
      return watched(await reach(server, () => inner.openStream(open)), done);
    } catch (error) {
      done();
      throw error;
    }
  };

  return {
    transport,
    dispose() {
      disposed = true;
      offFrame();
      offState();
      for (const server of servers.values()) rest(server);
    },
  };
}
