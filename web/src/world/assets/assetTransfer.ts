/**
 * Moves assets between the two pages: asks for what is missing, and answers what the friend asks for.
 * Knows nothing of WebRTC, storage or entities. The rules are in protocol/world.md §7.
 *
 * Requests and answers go over the `world` channel and bytes over `world-assets`. Nothing orders the
 * two against each other, so a chunk may come before the `world_asset_meta` that announces it; each
 * chunk therefore carries the size.
 */
import { netLimit } from '../../net/limits.ts';
import type { WorldAssetMessage, WorldAssetMime } from '../types.ts';
import { ASSET_CHUNK_HEADER_BYTES, decodeAssetChunk, encodeAssetChunk } from './chunkCodec.ts';

/** Asked for at the same time; the friend sends one after the other. Bounds the memory held for them. */
const MAX_ASKED = 2;
/** Requests of the friend that wait here; it never has more than MAX_ASKED open. */
const MAX_SERVING = 16;
/** Hashes the friend was told are not here, to tell it if they turn up. */
const MAX_DENIED = 256;
/**
 * The channel is filled up to the player's limit (net/limits.ts `assetQueue`) and refilled when it has drained
 * to ASSETS_LOW_WATER_BYTES. All channels share one connection: what is queued here is what poses and voice may
 * have to wait behind.
 */
export const ASSETS_LOW_WATER_BYTES = 32_768;
/** Without a byte arriving for this long, what was asked for is asked for again. */
export const ASSET_TIMEOUT_MS = 15_000;
/** After this many failures the asset is given up until the next connection. */
export const ASSET_MAX_ATTEMPTS = 3;

/** `waiting`: not asked for yet. `missing`: the friend does not have it either. */
export type AssetWantState = 'waiting' | 'loading' | 'missing' | 'failed';

interface Want {
  state: AssetWantState;
  attempts: number;
  /** Order of asking. */
  since: number;
  mime: WorldAssetMime | null;
  announced: number | null;
  data: Uint8Array | null;
  received: number;
  /** The bytes are complete and being checked. */
  checking: boolean;
  problem: string;
}

export interface AssetTransferOptions {
  /** On `world`. */
  send: (message: WorldAssetMessage) => void;
  /** On `world-assets`. False when the channel does not take it now. */
  sendChunk: (bytes: Uint8Array) => boolean;
  bufferedAmount: () => number;
  /** Whether the friend may be asked: they have a world and both channels are open. */
  canAsk: () => boolean;
  /** What this side may give the friend; null for anything else. */
  load: (hash: string) => Promise<{ mime: WorldAssetMime; bytes: Uint8Array } | null>;
  /** Checks and keeps a complete asset. Resolves with what is wrong with it, `retry` if it was damaged on the way. */
  accept: (hash: string, mime: WorldAssetMime, bytes: Uint8Array) => Promise<{ problem: string; retry: boolean } | null>;
  /** The state of a wanted asset changed. */
  changed: (hash: string) => void;
  /** Milliseconds on any steady clock. */
  now: () => number;
}

export interface AssetTransfer {
  want(hash: string): void;
  /** Nobody needs it any more. */
  forget(hash: string): void;
  stateOf(hash: string): { state: AssetWantState; received: number; size: number | null; problem: string } | null;
  /** This side has the asset now: tells a friend who asked in vain. */
  arrived(hash: string): void;
  handleMessage(message: WorldAssetMessage): void;
  handleChunk(bytes: Uint8Array): void;
  /** The channel has room again. */
  drained(): void;
  /** The channel opened: everything failed or half done is tried again. */
  opened(): void;
  closed(): void;
  /** Once a second or so while `active`. */
  poll(): void;
  /** Something is wanted or being sent, so `poll` has work. */
  readonly active: boolean;
  /** What the friend is waiting for, for the next build of the page to `resume`. */
  serving(): string[];
  /** Sends these from the start, as if the friend had just asked for them. */
  resume(hashes: readonly string[]): void;
  readonly bytesSent: number;
  readonly bytesReceived: number;
}

export function createAssetTransfer(opts: AssetTransferOptions): AssetTransfer {
  const wants = new Map<string, Want>();
  const denied = new Set<string>();
  /** Hashes to send, the current one first. */
  const outgoing: string[] = [];
  let current: { hash: string; mime: WorldAssetMime; bytes: Uint8Array; offset: number } | null = null;
  let loading = false;
  /** Counts connections, so that work begun on an earlier one is noticed. */
  let connection = 0;
  let order = 0;
  let progressMs = 0;
  let bytesSent = 0;
  let bytesReceived = 0;

  const rewind = (want: Want, state: AssetWantState, problem = ''): void => {
    want.state = state;
    want.data = null;
    want.received = 0;
    want.mime = null;
    want.announced = null;
    want.checking = false;
    want.problem = problem;
  };

  // --- Receiving ---

  const ask = (): void => {
    if (!opts.canAsk()) return;
    let asked = 0;
    for (const want of wants.values()) if (want.state === 'loading') asked++;
    while (asked < MAX_ASKED) {
      let next: [string, Want] | null = null;
      for (const entry of wants) if (entry[1].state === 'waiting' && (!next || entry[1].since < next[1].since)) next = entry;
      if (!next) return;
      const [hash, want] = next;
      if (asked === 0) progressMs = opts.now();
      rewind(want, 'loading');
      asked++;
      opts.send({ type: 'world_asset_need', hash });
      opts.changed(hash);
    }
  };

  /** Puts it back in the queue or gives it up; the caller asks for the next. */
  const giveUp = (hash: string, want: Want, problem: string, retry: boolean): void => {
    want.attempts++;
    const again = retry && want.attempts < ASSET_MAX_ATTEMPTS;
    rewind(want, again ? 'waiting' : 'failed', problem);
    want.since = ++order;
    if (!again) console.warn(`[world] Asset ${hash.slice(0, 12)}… could not be loaded: ${problem}`);
    opts.changed(hash);
  };

  const fail = (hash: string, want: Want, problem: string, retry: boolean): void => {
    giveUp(hash, want, problem, retry);
    ask();
  };

  const finish = (hash: string, want: Want): void => {
    const { data, mime } = want;
    if (!data || want.received < data.length || !mime || want.checking) return;
    want.checking = true;
    want.data = null; // on its way to `accept`; a late chunk must not write into it
    const began = connection;
    opts.accept(hash, mime, data).then(
      (bad) => {
        // Forgotten, wanted anew, or on another connection since.
        if (wants.get(hash) !== want || !want.checking) return;
        if (bad) fail(hash, want, bad.problem, bad.retry && began === connection);
        else {
          wants.delete(hash);
          opts.changed(hash);
          ask();
        }
      },
      (err: unknown) => {
        if (wants.get(hash) === want && want.checking) fail(hash, want, err instanceof Error ? err.message : String(err), false);
      },
    );
  };

  const onMeta = (hash: string, size: number, mime: WorldAssetMime): void => {
    const want = wants.get(hash);
    if (!want || want.checking) return;
    // It has turned up on the friend's side after all.
    if (want.state === 'missing') {
      want.state = 'waiting';
      ask();
      return;
    }
    if (want.state !== 'loading') return;
    if (want.data && want.data.length !== size) return fail(hash, want, 'the friend\'s page sent another size than it announced', true);
    want.mime = mime;
    want.announced = size;
    progressMs = opts.now();
    finish(hash, want);
  };

  const onChunk = (message: Uint8Array): void => {
    const chunk = decodeAssetChunk(message);
    const want = chunk && wants.get(chunk.hash);
    if (!chunk || !want || want.state !== 'loading' || want.checking) return;
    const { hash, offset, size, payload } = chunk;
    if (offset === 0) {
      // The beginning, or the friend begins again.
      if (want.announced !== null && want.announced !== size) {
        return fail(hash, want, 'the friend\'s page sent another size than it announced', true);
      }
      want.data = new Uint8Array(size);
      want.received = 0;
    }
    // Left over from before the friend began again, or damaged. Then no more comes, and `poll` sees it.
    if (!want.data || want.data.length !== size || offset !== want.received) return;
    want.data.set(payload, offset);
    want.received += payload.length;
    bytesReceived += payload.length;
    progressMs = opts.now();
    finish(hash, want);
  };

  // --- Sending ---

  const pump = (): void => {
    while (current) {
      if (opts.bufferedAmount() >= netLimit('assetQueue') * 1024) return;
      const chunk = encodeAssetChunk(current.hash, current.bytes, current.offset);
      if (!opts.sendChunk(chunk)) return; // `drained` or `poll` carries on
      const sent = chunk.length - ASSET_CHUNK_HEADER_BYTES;
      current.offset += sent;
      bytesSent += sent;
      if (current.offset >= current.bytes.length) {
        outgoing.shift();
        current = null;
        serveNext();
      }
    }
  };

  const begin = (asset: NonNullable<typeof current>): void => {
    asset.offset = 0;
    denied.delete(asset.hash);
    opts.send({ type: 'world_asset_meta', hash: asset.hash, size: asset.bytes.length, mime: asset.mime });
    pump();
  };

  const serveNext = (): void => {
    const hash = outgoing[0];
    if (hash === undefined || current || loading) return;
    loading = true;
    const began = connection;
    void opts
      .load(hash)
      .catch(() => null)
      .then((asset) => {
        loading = false;
        if (began !== connection || outgoing[0] !== hash) return serveNext();
        if (asset) {
          current = { hash, ...asset, offset: 0 };
          begin(current);
          return;
        }
        outgoing.shift();
        if (denied.size < MAX_DENIED) denied.add(hash);
        opts.send({ type: 'world_asset_none', hash });
        serveNext();
      });
  };

  const onNeed = (hash: string): void => {
    // Asked again: what was sent of it is lost to the friend.
    if (current?.hash === hash) return begin(current);
    if (outgoing.includes(hash) || outgoing.length >= MAX_SERVING) return;
    outgoing.push(hash);
    serveNext();
  };

  return {
    want(hash) {
      if (wants.has(hash)) return;
      wants.set(hash, {
        state: 'waiting',
        attempts: 0,
        since: ++order,
        mime: null,
        announced: null,
        data: null,
        received: 0,
        checking: false,
        problem: '',
      });
      ask();
    },

    forget(hash) {
      if (wants.delete(hash)) ask();
    },

    stateOf(hash) {
      const want = wants.get(hash);
      if (!want) return null;
      return { state: want.state, received: want.received, size: want.data?.length ?? want.announced, problem: want.problem };
    },

    arrived(hash) {
      if (wants.delete(hash)) ask();
      if (!denied.delete(hash) || !opts.canAsk()) return;
      void opts
        .load(hash)
        .then((asset) => asset && opts.send({ type: 'world_asset_meta', hash, size: asset.bytes.length, mime: asset.mime }))
        .catch(() => {});
    },

    handleMessage(message) {
      if (message.type === 'world_asset_need') onNeed(message.hash);
      else if (message.type === 'world_asset_meta') onMeta(message.hash, message.size, message.mime);
      else {
        const want = wants.get(message.hash);
        if (want?.state !== 'loading' || want.checking) return;
        rewind(want, 'missing', 'neither player has it');
        opts.changed(message.hash);
        ask();
      }
    },

    handleChunk: onChunk,
    drained: pump,

    opened() {
      connection++;
      progressMs = opts.now();
      for (const want of wants.values()) {
        if (want.checking) continue;
        want.attempts = 0;
        rewind(want, 'waiting');
      }
      ask();
    },

    closed() {
      connection++;
      outgoing.length = 0;
      current = null;
      denied.clear();
      for (const want of wants.values()) if (want.state === 'loading' && !want.checking) rewind(want, 'waiting');
    },

    poll() {
      const now = opts.now();
      pump();
      // Asked in order and answered in order, so a byte of any of them is progress for all.
      if (now - progressMs >= ASSET_TIMEOUT_MS) {
        progressMs = now;
        for (const [hash, want] of [...wants]) {
          if (want.state === 'loading' && !want.checking) giveUp(hash, want, 'the friend\'s page did not send it', true);
        }
      }
      ask();
    },

    get active() {
      if (current || outgoing.length) return true;
      for (const { state } of wants.values()) if (state === 'waiting' || state === 'loading') return true;
      return false;
    },

    serving: () => [...outgoing],
    resume: (hashes) => hashes.forEach(onNeed),
    get bytesSent() {
      return bytesSent;
    },
    get bytesReceived() {
      return bytesReceived;
    },
  };
}
