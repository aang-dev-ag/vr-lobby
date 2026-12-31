/**
 * The limits this page puts on its own network traffic, which a player can tune (Settings, Network). Kept on
 * this device, since they are about its connection, and read each time they are used, so a change holds at once.
 *
 * Only what one end decides for itself is here. What both ends rely on (piece and message sizes, the longest
 * recording) is part of a protocol and is not.
 */
export const NET_LIMITS_KEY = 'vr-lobby.network';

/** In the unit a player sees: KiB/s, KiB, seconds or Mbit/s. */
export const NET_LIMITS = {
  /** The fastest something large goes to the friend (persona/paced.ts). */
  sendRate: { value: 64, min: 32, max: 2048, step: 32 },
  /** The slowest that sending backs off to. */
  slowRate: { value: 20, min: 4, max: 256, step: 4 },
  /** Nothing more of it is handed over while more than this waits to leave. */
  sendQueue: { value: 24, min: 8, max: 512, step: 8 },
  /** It is given up when nothing of it moves for this long, */
  sendStall: { value: 15, min: 5, max: 60, step: 5 },
  /** or when the whole takes longer than this. */
  sendTime: { value: 150, min: 30, max: 600, step: 30 },
  /** What of the world's files may wait to leave (world/assets/assetTransfer.ts). Above that channel's low mark. */
  assetQueue: { value: 128, min: 64, max: 2048, step: 64 },
  /** Positions of things are left out while more than this waits to leave (net/webrtcPeer.ts). */
  stateQueue: { value: 64, min: 16, max: 512, step: 16 },
  /** The most one screen sent to the friend may use (net/screenChannel.ts). */
  screenRate: { value: 50, min: 5, max: 100, step: 5 },
} as const;

export type NetLimit = keyof typeof NET_LIMITS;

/** Where they are kept. The page says (main.ts); until then they last as long as the page. */
let store: { read: (key: string) => string; write: (key: string, value: string) => void } | null = null;
let unkept = '';

export function keepNetLimits(read: (key: string) => string, write: (key: string, value: string) => void): void {
  store = { read, write };
}

const read = (): string => (store ? store.read(NET_LIMITS_KEY) : unkept);

function write(text: string): void {
  if (store) store.write(NET_LIMITS_KEY, text);
  else unkept = text;
}

let stored: { text: string; values: Partial<Record<NetLimit, unknown>> } = { text: '', values: {} };

function values(): Partial<Record<NetLimit, unknown>> {
  const text = read();
  // Read often, so parsed only when it changed.
  if (text !== stored.text) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text || '{}');
    } catch {
      parsed = {};
    }
    stored = { text, values: parsed && typeof parsed === 'object' ? parsed : {} };
  }
  return stored.values;
}

export function netLimit(name: NetLimit): number {
  const { value, min, max } = NET_LIMITS[name];
  const set = values()[name];
  return typeof set === 'number' && Number.isFinite(set) ? Math.min(max, Math.max(min, set)) : value;
}

export function setNetLimit(name: NetLimit, value: number): void {
  write(JSON.stringify({ ...values(), [name]: value }));
}

export function resetNetLimits(): void {
  write('{}');
}
