/**
 * What the wrist menu's status page shows: the numbers of the last second, how they went over
 * the last minute, and what is wrong with them in words. Knows nothing of the menu or of WebRTC.
 */
import type { FrameSummary } from './frameStats.ts';
import type { ConnectionEvent } from './connectionLog.ts';
import type { FriendEvent, FriendEventKind } from './friendLog.ts';
import type { Flow, NetSample } from './netStats.ts';

/** Seconds of history in the graphs. */
export const HISTORY = 60;

export type Level = 'ok' | 'warn' | 'bad';
export type DiagTab = 'overview' | 'network' | 'voice' | 'history' | 'fix';

export interface DiagRow {
  label: string;
  value: string;
  level?: Level | undefined;
}

export interface DiagGraph {
  label: string;
  value: string;
  /** Oldest first; null where nothing was measured. */
  points: ReadonlyArray<number | null>;
}

export interface Problem {
  level: Level;
  title: string;
  /** What to do about it. */
  advice: string;
}

export interface DiagView {
  /** Goes up with every change, so that the menu knows to draw again. */
  revision: number;
  /** One line for the menu's button, and how bad it is. */
  summary: string;
  level: Level;
  graphs: readonly DiagGraph[];
  overview: readonly DiagRow[];
  network: readonly DiagRow[];
  voice: readonly DiagRow[];
  /** When the friend joined and left, and what happened to the connection in between, newest first. */
  history: readonly DiagRow[];
  problems: readonly Problem[];
  /** What the last press of a button on that page did. */
  note: string;
  /** The way to the friend and how long it takes there and back; null without one. */
  route: Pick<NetSample, 'path' | 'rttMs'> | null;
}

export const EMPTY_VIEW: DiagView = {
  revision: 0,
  summary: 'measuring…',
  level: 'ok',
  graphs: [],
  overview: [],
  network: [],
  voice: [],
  history: [],
  problems: [],
  note: '',
  route: null,
};

/** Everything about one second. */
export interface DiagInput {
  build: string;
  graphics: string;
  inVR: boolean;
  /** The headset's refresh rate, when it says. */
  refreshHz: number | null;
  frames: FrameSummary | null;
  drawCalls: number;
  triangles: number;
  textures: number;
  geometries: number;
  /** JavaScript memory in use, where the browser says. */
  heapBytes: number | null;
  /** The connection to the friend, as the browser names its state; null without one. */
  connection: string | null;
  net: NetSample | null;
  /** Head and hand packets per second. */
  avatarTxPps: number | null;
  avatarRxPps: number | null;
  mic: 'sending' | 'muted' | 'paused' | 'none';
  /** The page's sound: the browser's state for it, and the delay until it is heard. */
  audio: { state: string | null; outputMs: number | null };
  /** The lobby bridge; null when the player uses no agent. */
  bridge: string | null;
  /** How long the last speech took to be written down, from letting go of the talk control. */
  speechToTextMs: number | null;
  /** When the friend joined and left, oldest first. */
  friendEvents: readonly FriendEvent[];
  /** What happened to the connection with the friend, oldest first (connectionLog.ts). */
  connectionEvents?: readonly ConnectionEvent[];
}

const DASH = '—';
/** Sound is sent in pieces this long, so it waits at least this long before it leaves. */
const OPUS_FRAME_MS = 20;

const ms = (v: number | null): string => (v === null ? DASH : v < 10 ? `${v.toFixed(1)} ms` : `${Math.round(v)} ms`);
const pct = (v: number | null): string => (v === null ? DASH : `${v.toFixed(1)} %`);
export const rate = (kbps: number | null): string =>
  kbps === null ? DASH : kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Mbit/s` : `${Math.round(kbps)} kbit/s`;
const flowText = (f: Flow): string => `↑ ${rate(f.upKbps)}   ↓ ${rate(f.downKbps)}`;
const bytes = (v: number | null): string =>
  v === null ? DASH : v >= 1e9 ? `${(v / 1e9).toFixed(2)} GB` : `${(v / 1e6).toFixed(1)} MB`;
/** `warn` above the first limit, `bad` above the second. */
const above = (v: number | null, warn: number, bad: number): Level | undefined =>
  v === null ? undefined : v > bad ? 'bad' : v > warn ? 'warn' : 'ok';

/** The delay from the friend's mouth to this player's ear, as far as it can be known from here. */
export function voiceDelayMs(net: NetSample | null, outputMs: number | null): number | null {
  if (!net || net.rttMs === null || net.audioBufferMs === null) return null;
  return OPUS_FRAME_MS + net.rttMs / 2 + net.audioBufferMs + (outputMs ?? 0);
}

const PATHS = { direct: 'direct, same network', internet: 'direct, over the internet', relay: 'through a relay' } as const;

/** The browser's name for the connection, in the player's words. */
function friendText(connection: string | null): string {
  if (connection === null) return 'nobody joined';
  if (connection === 'new' || connection === 'connecting') return 'not connected yet';
  return connection === 'failed' ? 'connection failed' : connection;
}

export function findProblems(input: DiagInput): Problem[] {
  const out: Problem[] = [];
  const add = (level: Level, title: string, advice: string): void => void out.push({ level, title, advice });
  const { net, frames, connection, audio } = input;

  if (audio.state !== null && audio.state !== 'running') add('bad', 'Sound is stopped', 'Press "Restart sound" below.');
  // Before a friend has arrived the connection is new or connecting, which is nothing to fix.
  if (connection === 'disconnected' || connection === 'failed') {
    add(connection === 'failed' ? 'bad' : 'warn', `Friend ${friendText(connection)}`, 'If it stays, both of you leave and join again with a new link.');
  }
  if (input.mic === 'muted') add('warn', 'Your microphone is muted', 'Unmute on the page to be heard.');

  const target = input.inVR ? (input.refreshHz ?? 72) : null;
  if (frames && target !== null && frames.fps < target * 0.9) {
    add(
      frames.fps < target * 0.7 ? 'bad' : 'warn',
      `Low frame rate: ${Math.round(frames.fps)} of ${Math.round(target)}`,
      'Hide a shared screen, clear objects your agent built, or close other apps.',
    );
  } else if (frames && target !== null && frames.lateShare > 0.05) {
    add('warn', 'Frames arrive unevenly', 'Something else may be using the headset. Close other apps.');
  }

  if (net) {
    if (net.path === 'relay') add('warn', 'Going through a relay', 'This adds delay. A network without strict firewall or VPN connects directly.');
    if (net.rttMs !== null && net.rttMs > 150) {
      add(net.rttMs > 300 ? 'bad' : 'warn', `Slow connection: ${ms(net.rttMs)} round trip`, 'Use 5 GHz Wi-Fi or a cable, and turn off a VPN.');
    }
    const loss = Math.max(net.audioLossPct ?? 0, net.sendLossPct ?? 0);
    if (loss > 2) add(loss > 8 ? 'bad' : 'warn', `Packets are lost: ${pct(loss)}`, 'Move nearer the Wi-Fi router, or stop large downloads.');
    if ((net.audioConcealedPct ?? 0) > 5) add('warn', 'Voice has gaps', 'The network is uneven. Stop downloads and streams on it.');
    if ((net.audioBufferMs ?? 0) > 120) add('warn', 'Voice is being held back', 'The browser buffers against an uneven network.');
    if (net.videoLimit === 'bandwidth') add('warn', 'Your screen share is limited by the network', 'Share a smaller window, or free up upload.');
    if (net.videoLimit === 'cpu') add('warn', 'Your screen share is limited by this computer', 'Share a smaller window, or close other apps.');
    if ((net.videoDecodeMs ?? 0) > 20) add('warn', 'The shared screen is slow to decode', 'Ask your friend to share a smaller window.');
  }

  if (input.bridge !== null && input.bridge !== 'connected') {
    add('warn', `Lobby bridge: ${input.bridge}`, 'Your agent cannot hear you. Check that the bridge runs.');
  }
  return out;
}

function overviewRows(input: DiagInput): DiagRow[] {
  const { frames } = input;
  return [
    { label: 'Frame time, 95 % / worst', value: frames ? `${ms(frames.p95Ms)} / ${ms(frames.worstMs)}` : DASH },
    { label: 'Page work per frame', value: ms(frames?.cpuMs ?? null) },
    { label: 'Draw calls / triangles', value: `${input.drawCalls} / ${Math.round(input.triangles / 1000)}k` },
    { label: 'Textures / shapes', value: `${input.textures} / ${input.geometries}` },
    { label: 'Page memory', value: bytes(input.heapBytes) },
    { label: 'Graphics · build', value: `${input.graphics} · ${input.build}` },
  ];
}

function networkRows(input: DiagInput): DiagRow[] {
  const { net } = input;
  return [
    { label: 'Friend', value: friendText(input.connection), level: input.connection === 'disconnected' || input.connection === 'failed' ? 'warn' : undefined },
    { label: 'Route', value: net?.path ? `${PATHS[net.path]}${net.protocol ? ` (${net.protocol})` : ''}` : DASH, level: net?.path === 'relay' ? 'warn' : undefined },
    { label: 'Round trip', value: ms(net?.rttMs ?? null), level: above(net?.rttMs ?? null, 150, 300) },
    { label: 'All traffic', value: net ? flowText(net.total) : DASH },
    { label: 'Voice', value: net ? flowText(net.audio) : DASH },
    { label: 'Screen video', value: net ? flowText(net.video) : DASH },
    { label: 'Avatar and world data', value: net ? flowText(net.data) : DASH },
    { label: 'Used this connection', value: net ? `↑ ${bytes(net.sentBytes)}   ↓ ${bytes(net.receivedBytes)}` : DASH },
    { label: 'Room to send', value: rate(net?.availableUpKbps ?? null) },
    { label: 'Lost, sending', value: pct(net?.sendLossPct ?? null), level: above(net?.sendLossPct ?? null, 2, 8) },
    {
      label: 'Screen received',
      value: net?.videoSize ? `${net.videoSize} · ${Math.round(net.videoFps ?? 0)} fps` : DASH,
    },
    {
      label: 'Screen decode / buffer',
      value: net?.videoSize ? `${ms(net.videoDecodeMs)} / ${ms(net.videoBufferMs)}` : DASH,
    },
    { label: 'Screen freezes', value: net?.videoSize && net.videoFreezes !== null ? String(net.videoFreezes) : DASH },
    {
      label: 'Head and hands, out / in',
      value: input.avatarTxPps === null ? DASH : `${Math.round(input.avatarTxPps)} / ${Math.round(input.avatarRxPps ?? 0)} per s`,
    },
  ];
}

function voiceRows(input: DiagInput, delay: number | null): DiagRow[] {
  const { net, audio } = input;
  return [
    { label: 'Friend to you (estimate)', value: ms(delay), level: above(delay, 200, 350) },
    { label: '  network, one way', value: ms(net?.rttMs == null ? null : net.rttMs / 2) },
    { label: '  buffer against jitter', value: ms(net?.audioBufferMs ?? null) },
    { label: '  your sound output', value: ms(audio.outputMs) },
    { label: '  packing at their end', value: ms(delay === null ? null : OPUS_FRAME_MS) },
    { label: 'Jitter', value: ms(net?.audioJitterMs ?? null), level: above(net?.audioJitterMs ?? null, 30, 80) },
    { label: 'Lost, receiving', value: pct(net?.audioLossPct ?? null), level: above(net?.audioLossPct ?? null, 2, 8) },
    { label: 'Gaps filled in', value: pct(net?.audioConcealedPct ?? null), level: above(net?.audioConcealedPct ?? null, 5, 15) },
    { label: 'Your microphone', value: input.mic, level: input.mic === 'muted' ? 'warn' : undefined },
    { label: 'Page sound', value: audio.state ?? 'not started', level: audio.state === null ? undefined : audio.state === 'running' ? 'ok' : 'bad' },
    { label: 'Lobby bridge', value: input.bridge ?? 'agent off' },
    { label: 'Your speech to text, last', value: ms(input.speechToTextMs) },
  ];
}

const FRIEND_EVENTS: Record<FriendEventKind, string> = { joined: 'joined', left: 'left', closed: 'disconnected by you' };

const when = (at: number): string =>
  new Date(at).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', second: '2-digit' });

/** Newest first. Names are left out of the report, which may be passed on. */
function historyRows(events: readonly FriendEvent[], names: boolean): DiagRow[] {
  return [...events].reverse().map((e) => ({ label: when(e.at), value: `${names ? e.name : 'friend'} ${FRIEND_EVENTS[e.kind]}` }));
}

/** How many rows the history page shows: the report has every one. */
export const HISTORY_ROWS = 60;

/** The friend's comings and goings with the connection's own log between them, newest first. */
function timeline(input: Pick<DiagInput, 'friendEvents' | 'connectionEvents'>): DiagRow[] {
  const friend = input.friendEvents.map((e) => ({ at: e.at, value: `${e.name} ${FRIEND_EVENTS[e.kind]}` }));
  const link = (input.connectionEvents ?? []).map((e) => ({ at: e.at, value: e.what }));
  return [...friend, ...link]
    .sort((a, b) => b.at - a.at)
    .slice(0, HISTORY_ROWS)
    .map((e) => ({ label: when(e.at), value: e.value }));
}

export class Diagnostics {
  private friendEvents: readonly FriendEvent[] = [];
  private connectionEvents: readonly ConnectionEvent[] = [];
  private view: DiagView = EMPTY_VIEW;
  private readonly history: Record<'fps' | 'rtt' | 'up' | 'down', (number | null)[]> = { fps: [], rtt: [], up: [], down: [] };
  private note = '';

  get current(): DiagView {
    return this.view;
  }

  /** Words for the status page about what a button did; kept until the next one or a reset. */
  say(note: string): void {
    this.note = note;
    this.view = { ...this.view, note, revision: this.view.revision + 1 };
  }

  reset(): void {
    for (const points of Object.values(this.history)) points.length = 0;
    this.note = '';
    this.view = { ...EMPTY_VIEW, revision: this.view.revision + 1 };
  }

  update(input: DiagInput): void {
    const { net, frames, audio } = input;
    const push = (key: keyof Diagnostics['history'], v: number | null): void => {
      this.history[key].push(v);
      if (this.history[key].length > HISTORY) this.history[key].shift();
    };
    push('fps', frames?.fps ?? null);
    push('rtt', net?.rttMs ?? null);
    push('up', net?.total.upKbps ?? null);
    push('down', net?.total.downKbps ?? null);

    const problems = findProblems(input);
    const level: Level = problems.some((p) => p.level === 'bad') ? 'bad' : problems.length ? 'warn' : 'ok';
    const fps = frames ? `${Math.round(frames.fps)} fps` : DASH;
    const delay = voiceDelayMs(net, audio.outputMs);
    this.friendEvents = input.friendEvents;
    this.connectionEvents = input.connectionEvents ?? [];
    const summary = problems.length
      ? `${problems.length} to check: ${problems[0]!.title}`
      : [fps, ...(net?.rttMs != null ? [`${ms(net.rttMs)} round trip`] : []), 'all good'].join(' · ');

    this.view = {
      revision: this.view.revision + 1,
      summary,
      level,
      route: net && { path: net.path, rttMs: net.rttMs },
      graphs: [
        { label: 'Frames per second', value: fps, points: [...this.history.fps] },
        { label: 'Round trip', value: ms(net?.rttMs ?? null), points: [...this.history.rtt] },
        { label: 'Upload', value: rate(net?.total.upKbps ?? null), points: [...this.history.up] },
        { label: 'Download', value: rate(net?.total.downKbps ?? null), points: [...this.history.down] },
      ],
      overview: overviewRows(input),
      network: networkRows(input),
      voice: voiceRows(input, delay),
      history: timeline(input),
      problems,
      note: this.note,
    };
  }

  /** The whole view as text, for a bug report. Holds no names, addresses or keys. */
  report(): string {
    const v = this.view;
    const rows = (title: string, list: readonly DiagRow[]): string[] => ['', title, ...list.map((r) => `  ${r.label.trim()}: ${r.value}`)];
    return [
      `vr-lobby diagnostics: ${v.summary}`,
      ...v.problems.map((p) => `! ${p.title}. ${p.advice}`),
      ...rows('Performance', [...v.graphs, ...v.overview]),
      ...rows('Network', v.network),
      ...rows('Voice', v.voice),
      ...rows('Friend joined and left', historyRows(this.friendEvents, false)),
      ...rows('Connection log', [...this.connectionEvents].reverse().map((e) => ({ label: when(e.at), value: e.what }))),
    ].join('\n');
  }
}
