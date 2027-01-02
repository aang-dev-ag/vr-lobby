import * as THREE from 'three';
import type { QuatTuple, Vec3Tuple } from '../protocol/packets.ts';
import { NearMessages } from '../ui/nearMessages.ts';
import { Notices } from '../ui/notices.ts';
import type { Program } from '../ui/openui/program.ts';
import { ownScreensIn, videoProblems } from '../ui/video.ts';
import { UiWindows, MAX_WINDOWS, type Place } from '../ui/windows.ts';
import type { Anchor } from '../ui/window.ts';
import { buildThings, type BuildStore } from './prototypes/build.ts';
import type { RoomPresence, RoomUiImpl, RoomUiOps, RoomUiStage } from './roomUiTypes.ts';
import { shapeHalfExtents } from './shapeMath.ts';
import { WORLD_ID_PATTERN, WorldError } from './types.ts';
import { actingPlayer, type PlayerSide } from '../ui/guest.ts';
import type { KeptStore } from '../live/keptStore.ts';
import { keptRoomWindows, MAX_KEPT_CODE_CHARS } from '../live/keptWindows.ts';
import { onRoom, roomNow } from '../shared/roomNow.ts';
import { keptKey, readKeptKey } from './rooms/roomIds.ts';

/** A button of one window asks no more often than this. */
const ASK_EVERY_MS = 1000;
/** And an `EventButton` acts no more often than this. */
const PRESS_EVERY_MS = 200;
const PLACES: readonly Place[] = ['front', 'left', 'right'];
/** Status lines that say nothing to somebody who is in the room. */
const QUIET = /^(WebXR visibility|Connecting WebRTC)/;

type Lang = typeof import('./roomUiLang.ts');

interface AgentWindow {
  program: Program;
  by: string | undefined;
  askedAt: number;
  pressedAt: number;
  /** The thing its window stands on. */
  on?: string;
  /** The screens of this player's that it showed last (`ui/video.ts`). */
  screens?: string[];
  /** It stands above `on` and goes with it; the player has not carried it elsewhere. */
  follows?: boolean;
  billboard?: boolean;
  /** Where it was last asked to open (`front`, `left`, `right`). */
  place?: string;
  /** The player put it where it stands, by its gizmo: shown again as before, it stays there. */
  placed?: boolean;
  /** Where that is, for once the window itself is gone. */
  at?: { pos: [number, number, number]; yaw: number };
  /** The size the player pulled it to, where it has HTML in it. */
  size?: [number, number];
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** Horizontal facing (radians about +Y) of an entity's local +Z front; null when pitched vertically. */
function entityYaw([x, y, z, w]: Readonly<QuatTuple>): number | null {
  const fx = 2 * (x * z + w * y);
  const fz = 1 - 2 * (x * x + y * y);
  return Math.hypot(fx, fz) > 1e-3 ? Math.atan2(fx, fz) : null;
}

/** The room's windows, ready-made objects and notices themselves; `roomUi.ts` loads this when first needed. */
export function createRoomUiImpl(
  stage: RoomUiStage,
  hidden: THREE.Object3D,
  store: () => BuildStore,
  sendRequest: (text: string, to: string | undefined) => boolean,
  now: () => number = () => performance.now(),
  onLink?: (href: string, label: string) => void,
  /** Hands an `EventButton`'s event to the rule sets; throws what is wrong with it. */
  emit?: (name: string, data: unknown, player: PlayerSide) => void,
  presence?: RoomPresence,
  /** The windows that were open, to be open again where they stood after a reload of the page (live/keptWindows.ts). */
  keptIn?: KeptStore,
  /** Per-listener audio-zone gain multiplier for direct `<video>` URLs in windows. */
  videoGain?: () => number,
): RoomUiImpl {
  const kept = keptIn ? keptRoomWindows(keptIn) : undefined;
  const videoOptions = stage.screens || videoGain ? { ...(stage.screens ? { sources: stage.screens } : {}), ...(videoGain ? { gain: videoGain } : {}) } : undefined;
  const windows = new UiWindows(undefined, videoOptions, undefined, onLink ?? stage.onLink, undefined, (id) => moved(id), (id) => resized(id));
  const notices = new Notices();
  stage.scene.add(windows.group);
  hidden.add(notices.group);
  const messages = new NearMessages({ at: (id) => store().get(id)?.pos ?? null, holds: (id) => presence?.holds(id) === true });
  hidden.add(messages.group);
  const programs = new Map<string, AgentWindow>();
  let lang: Lang | null = null;
  let loading: Promise<Lang> | null = null;
  let disposed = false;

  const load = (): Promise<Lang> => {
    loading ??= import('./roomUiLang.ts').then(
      (module) => (lang = module),
      (err: unknown) => {
        loading = null; // The next call tries again.
        throw new WorldError('unavailable', `the page could not load what it needs for this: ${err instanceof Error ? err.message : String(err)}`);
      },
    );
    return loading;
  };

  /** Without waiting where it is there already: what an op changes before its first wait counts as the agent's. */
  const withLang = <T>(run: (l: Lang) => T): Promise<T> => {
    const guarded = (l: Lang): T => {
      try {
        return run(l);
      } catch (err) {
        if (err instanceof l.ProgramError) throw new WorldError('invalid', err.message);
        throw err;
      }
    };
    if (!lang) return load().then(guarded);
    try {
      return Promise.resolve(guarded(lang));
    } catch (err) {
      return Promise.reject(err);
    }
  };

  /**
   * The window an agent or a game means by its id: the one of the room the players are in. Each room has windows of
   * its own (docs/ROOMS.md), so everything in here knows a window by its room and id, as the room's things are kept.
   */
  const windowId = (value: unknown): string => {
    const id = str(value) ?? '';
    if (!WORLD_ID_PATTERN.test(id)) throw new WorldError('invalid', 'id is lower-case letters, digits, - and _, at most 48');
    return keptKey(roomNow(), id);
  };
  const said = (key: string): string => readKeptKey(key).id;
  const listed = () => windows.list().map(({ id, title }) => ({ id: said(id), title }));

  /**
   * The window is closed, by its player, its agent or its game ending: it is not there again after a reload. Where
   * the player had put it is remembered, for when it is shown again: a game that stops and starts, by itself after
   * an error or from the shelf, has its windows where they were.
   */
  const forget = (id: string): void => {
    const open = programs.get(id);
    const pose = open?.placed ? open.at : undefined;
    open?.program.dispose();
    programs.delete(id);
    if (!open || !pose) return kept?.delete(id);
    kept?.set(id, { code: '', closed: true, placed: true, pose, ...(open.on !== undefined ? { on: open.on } : {}), ...(open.place !== undefined ? { place: open.place } : {}), ...(open.billboard !== undefined ? { billboard: open.billboard } : {}), ...(open.size ? { size: open.size } : {}) });
  };

  /** What a window of this id was like when it was last shown: the one that is open, or what is remembered of one that was closed. */
  const lastShown = (id: string): Pick<AgentWindow, 'on' | 'place' | 'placed' | 'follows' | 'billboard'> | undefined => {
    const open = programs.get(id);
    if (open) return open;
    const record = kept?.get(id);
    return record?.closed ? { placed: true, ...(record.on !== undefined ? { on: record.on } : {}), ...(record.place !== undefined ? { place: record.place } : {}), ...(record.billboard !== undefined ? { billboard: record.billboard } : {}) } : undefined;
  };

  /** Writes down what a window shows and where it stands, for the page that follows this one. */
  const keep = (id: string): void => {
    const open = programs.get(id);
    if (!kept || !open) return;
    const code = open.program.source;
    const pose = open.follows ? null : windows.poseOf(id);
    // One too long to keep opens again when its agent or game shows it.
    if (code.length > MAX_KEPT_CODE_CHARS) return kept.delete(id);
    kept.set(id, {
      code,
      ...(open.by !== undefined ? { by: open.by } : {}),
      ...(open.on !== undefined ? { on: open.on } : {}),
      ...(open.billboard !== undefined ? { billboard: open.billboard } : {}),
      ...(open.place !== undefined ? { place: open.place } : {}),
      ...(open.placed ? { placed: true } : {}),
      ...(pose ? { pose } : {}),
      ...(open.size ? { size: open.size } : {}),
    });
  };

  /** The player carried a window elsewhere: it stays there, and no longer goes with the thing it stood on. */
  const moved = (id: string): void => {
    const open = programs.get(id);
    if (!open) return;
    open.follows = false;
    open.placed = true;
    const at = windows.poseOf(id);
    if (at) open.at = at;
    keep(id);
  };

  /** The player pulled a window to another size: it keeps it, and stays where it is from then on. */
  const resized = (id: string): void => {
    const open = programs.get(id);
    const size = windows.sizeOf(id);
    if (open && size) open.size = [size.widthPx, size.viewPx];
    moved(id);
  };

  const ask = (id: string, message: string): void => {
    const open = programs.get(id);
    if (!open || now() - open.askedAt < ASK_EVERY_MS) return;
    open.askedAt = now();
    const sent = sendRequest(message, open.by);
    note(sent ? `Sent: ${message}` : 'Not sent: your AI agent is off or not reachable');
  };

  const press = (id: string, name: string, data: unknown): void => {
    const open = programs.get(id);
    if (!open || now() - open.pressedAt < PRESS_EVERY_MS) return;
    open.pressedAt = now();
    if (open.on !== undefined) messages.touched(open.on, now());
    try {
      emit?.(name, data, actingPlayer());
    } catch (err) {
      note(err instanceof Error ? err.message : String(err));
    }
  };

  /** Where the window of a thing stands: above it, for as long as it is there. */
  const anchorTo = (entityId: string): Anchor => {
    const half: Vec3Tuple = [0, 0, 0];
    return (out) => {
      const entity = store().get(entityId);
      if (!entity) return false;
      const up = entity.shape ? shapeHalfExtents(entity.shape, entity.scale ?? 1, half)[1] : 0;
      out.set(entity.pos[0], entity.pos[1] + up + (entity.label ? 0.15 : 0), entity.pos[2]);
      return entityYaw(entity.rot) ?? true;
    };
  };

  /**
   * Gives a window that is shown what it takes over from the one of its id before, and says whether it stays where
   * the player put that one (`again`), and where that is if the window is not open (`back`).
   *
   * A game that starts over after a reload shows its windows as it did the first time. One the player has put
   * elsewhere since stays there, as the things of such a game do; naming another thing or place moves it.
   */
  const takeOver = (id: string, next: AgentWindow, before: AgentWindow | undefined, asked: { on: string | undefined; place: string | undefined; billboard: boolean | undefined }): { again: boolean; back: AgentWindow['at'] } => {
    const was = lastShown(id);
    const again = was?.placed === true && (asked.on === undefined || asked.on === was.on) && (asked.place === undefined || asked.place === was.place);
    const back = !before && again ? kept?.get(id)?.pose : undefined;
    // Of the one that is open, or of the closed one it comes back as.
    const prior = before ?? (again ? was : undefined);
    const stands = asked.on ?? prior?.on;
    if (stands !== undefined) next.on = stands;
    if (before?.screens) next.screens = before.screens;
    const turns = asked.billboard ?? prior?.billboard;
    if (turns !== undefined) next.billboard = turns;
    const place = asked.place ?? prior?.place;
    if (place !== undefined) next.place = place;
    if (again) next.placed = true;
    const at = again ? (before?.at ?? back) : undefined;
    if (at) next.at = at;
    next.follows = !again && (asked.on !== undefined || (asked.place === undefined && before?.follows === true));
    return { again, back };
  };

  /** Draws what the program of `id` evaluates to now. Returns what of it was left out. */
  const draw = (l: Lang, id: string, root: Parameters<Lang['toContent']>[1], place?: { place?: Place; anchor?: Anchor; billboard?: boolean }): string[] => {
    const open = programs.get(id)!;
    const { content, problems } = l.toContent(open.program, root);
    const { pos, forward } = stage.getListenerPose();
    const screens = ownScreensIn(content);
    const added = screens.some((name) => !open.screens?.includes(name));
    open.screens = screens;
    const shown = windows.show(id, content, {
      head: pos,
      forward,
      // Both players see and use what games and agents put up. A screen of the player's own is theirs to show.
      shared: screens.length === 0,
      askAgain: added,
      ...place,
      onClose: () => forget(id),
    });
    if (!shown) throw new WorldError('limit', `there are ${MAX_WINDOWS} windows open already; close one first`);
    return [...problems, ...videoProblems(content, stage.screens)];
  };

  const open = (l: Lang, id: string, by: string | undefined): AgentWindow => {
    const program = new l.Program({
      library: l.windowLibrary,
      root: 'Window',
      onAssistant: (message) => ask(id, message),
      onEvent: (name, data) => press(id, name, data),
      onChange: () => {
        if (!disposed && programs.has(id)) draw(l, id, program.evaluate().root);
      },
    });
    return { program, by, askedAt: -Infinity, pressedAt: -Infinity };
  };

  const ops: RoomUiOps = {
    window_help: () => withLang((l) => ({ help: l.windowPrompt(), open: listed(), max: MAX_WINDOWS, videos: stage.screens?.videoNames() ?? [] })),
    window_show: (args) =>
      withLang((l) => {
        const id = windowId(args.id);
        const code = str(args.code);
        if (!code) throw new WorldError('invalid', 'code is the window\'s program in openui-lang; help_read "windows" says how to write one');
        const on = str(args.on);
        if (on !== undefined && !store().get(on)) throw new WorldError('not_found', `there is no entity "${on}" to put the window on`);
        const place = str(args.place);
        if (place !== undefined && !PLACES.includes(place as Place)) throw new WorldError('invalid', `place is one of ${PLACES.join(', ')}`);
        if (args.billboard !== undefined && typeof args.billboard !== 'boolean') throw new WorldError('invalid', 'billboard must be true or false');
        const billboard = args.billboard;
        const before = programs.get(id);
        if (!before && windows.list().length >= MAX_WINDOWS) throw new WorldError('limit', `there are ${MAX_WINDOWS} windows open already; close one first`);
        const next = open(l, id, str(args.by) ?? before?.by);
        // A program that is refused leaves the window as it was.
        const rendered = next.program.load(code);
        before?.program.dispose();
        const size = before ? before.size : kept?.get(id)?.size;
        if (size) next.size = size;
        const { again, back } = takeOver(id, next, before, { on, place, billboard });
        programs.set(id, next);
        // A new window of an agent the player is away from opens at its puppet, not in the player's face.
        const spot = !before && on === undefined && next.by !== undefined ? presence?.agentSpot(next.by) : null;
        const anchor: Anchor | undefined = again ? undefined : on ? anchorTo(on) : spot ? (out) => (out.set(...spot), true) : undefined;
        const dropped = draw(l, id, rendered.root, { ...(place && !again ? { place: place as Place } : {}), ...(anchor ? { anchor } : {}), ...(billboard !== undefined ? { billboard } : {}) });
        if (!before && next.size) windows.resize(id, ...next.size);
        // One that was closed and is shown as before is back where the player had put it.
        if (back) windows.place(id, back.pos, back.yaw, next.billboard === true);
        keep(id);
        return { id: said(id), problems: [...rendered.problems, ...dropped] };
      }),
    window_patch: (args) =>
      withLang((l) => {
        const id = windowId(args.id);
        const code = str(args.code);
        if (!code) throw new WorldError('invalid', 'code is the statements that change');
        const shown = programs.get(id);
        if (!shown) throw new WorldError('not_found', `there is no window "${said(id)}" in this room; the player may have closed it. window_show opens one`);
        const rendered = shown.program.patch(code);
        const problems = [...rendered.problems, ...draw(l, id, rendered.root)];
        keep(id);
        return { id: said(id), problems };
      }),
    window_close: (args) =>
      withLang(() => {
        const ids = args.id === undefined ? windows.list().map((w) => w.id) : [windowId(args.id)];
        const closed = ids.filter((id) => programs.has(id));
        if (args.id !== undefined && closed.length === 0) throw new WorldError('not_found', `there is no window "${said(ids[0]!)}" in this room`);
        for (const id of closed) {
          windows.close(id);
          forget(id);
        }
        return { closed: closed.map(said) };
      }),
    window_list: () => withLang(() => ({ windows: listed() })),
    world_build: (args) =>
      withLang((l) => {
        const code = str(args.code);
        if (!code) return { help: l.scenePrompt() };
        const { things, set, problems } = l.readScene(code);
        return { built: buildThings(store(), things, set), problems };
      }),
  };

  const note = (text: string): void => {
    if (stage.inVR && !QUIET.test(text)) notices.show(text, now());
  };

  /**
   * Opens the windows of this room that were open when the page was last left, where they stood. What a program had counted or
   * switched is not kept: it starts as it was written. One that no longer reads, or stood on a thing that is gone
   * and was never put down elsewhere, is dropped.
   */
  const restore = (l: Lang): void => {
    for (const [id, record] of kept?.entries() ?? []) {
      // Its agent or game was quicker and has shown it again; of a closed one only the place is remembered.
      if (disposed || record.closed || programs.has(id) || readKeptKey(id).room !== roomNow()) continue;
      const next = open(l, id, record.by);
      try {
        const rendered = next.program.load(record.code);
        const follows = !record.pose && record.on !== undefined;
        if (follows && !store().get(record.on!)) throw new WorldError('not_found', `the thing "${record.on}" it stood on is gone`);
        if (record.on !== undefined) next.on = record.on;
        if (record.billboard !== undefined) next.billboard = record.billboard;
        if (record.place !== undefined) next.place = record.place;
        if (record.placed && record.pose) {
          next.placed = true;
          next.at = record.pose;
        }
        if (record.size) next.size = record.size;
        next.follows = follows;
        programs.set(id, next);
        draw(l, id, rendered.root, { ...(follows ? { anchor: anchorTo(record.on!) } : {}), ...(record.billboard !== undefined ? { billboard: record.billboard } : {}) });
        if (record.size) windows.resize(id, ...record.size);
        if (record.pose) windows.place(id, record.pose.pos, record.pose.yaw, record.billboard === true);
      } catch (err) {
        console.warn(`[vr-lobby] the window "${id}" did not come back:`, err);
        if (programs.get(id) !== next) next.program.dispose();
        else {
          windows.close(id);
          forget(id);
        }
        kept?.delete(id);
      }
    }
  };
  const putBack = (): void => {
    if (kept && kept.entries().length > 0) void withLang(restore).catch((err: unknown) => console.warn('[vr-lobby] the windows of before did not come back:', err));
  };
  putBack();
  // Those that were open in a room when the page was left are back once the players go there.
  const stopListening = onRoom(putBack);

  return {
    panel: windows,
    elements: () => windows.elements(),
    movables: () => windows.movables(),
    ops,
    note,
    near(text, source, onPage) {
      messages.post(text, source, now(), stage.inVR ? undefined : onPage);
    },
    preload: () => void load().catch((err: unknown) => console.warn('[vr-lobby] could not load the UI language:', err)),
    update(dtSec) {
      const { pos, forward } = stage.getListenerPose();
      windows.update(pos);
      notices.update(now(), pos, forward, dtSec, stage.inVR);
      messages.update(now(), pos);
    },
    dispose() {
      disposed = true;
      stopListening();
      // What is kept of them stays: they are open again in the page that follows.
      for (const { program } of programs.values()) program.dispose();
      programs.clear();
      windows.dispose();
      notices.dispose();
      messages.dispose();
    },
  };
}
