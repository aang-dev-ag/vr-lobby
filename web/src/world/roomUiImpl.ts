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
): RoomUiImpl {
  const windows = new UiWindows(undefined, stage.screens ? { sources: stage.screens } : undefined, undefined, onLink ?? stage.onLink);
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

  const windowId = (value: unknown): string => {
    const id = str(value) ?? '';
    if (!WORLD_ID_PATTERN.test(id)) throw new WorldError('invalid', 'id is lower-case letters, digits, - and _, at most 48');
    return id;
  };

  const forget = (id: string): void => {
    programs.get(id)?.program.dispose();
    programs.delete(id);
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
    window_help: () => withLang((l) => ({ help: l.windowPrompt(), open: windows.list(), max: MAX_WINDOWS, videos: stage.screens?.videoNames() ?? [] })),
    window_show: (args) =>
      withLang((l) => {
        const id = windowId(args.id);
        const code = str(args.code);
        if (!code) throw new WorldError('invalid', 'code is the window\'s program in openui-lang; window_help says how to write one');
        const on = str(args.on);
        if (on !== undefined && !store().get(on)) throw new WorldError('not_found', `there is no entity "${on}" to put the window on`);
        const place = str(args.place);
        if (place !== undefined && !PLACES.includes(place as Place)) throw new WorldError('invalid', `place is one of ${PLACES.join(', ')}`);
        if (args.billboard !== undefined && typeof args.billboard !== 'boolean') throw new WorldError('invalid', 'billboard must be true or false');
        const billboard = args.billboard;
        const before = programs.get(id);
        if (!before && programs.size >= MAX_WINDOWS) throw new WorldError('limit', `there are ${MAX_WINDOWS} windows open already; close one first`);
        const next = open(l, id, str(args.by) ?? before?.by);
        // A program that is refused leaves the window as it was.
        const rendered = next.program.load(code);
        before?.program.dispose();
        const stands = on ?? before?.on;
        if (stands !== undefined) next.on = stands;
        if (before?.screens) next.screens = before.screens;
        programs.set(id, next);
        // A new window of an agent the player is away from opens at its puppet, not in the player's face.
        const spot = !before && on === undefined && next.by !== undefined ? presence?.agentSpot(next.by) : null;
        const anchor: Anchor | undefined = on ? anchorTo(on) : spot ? (out) => (out.set(...spot), true) : undefined;
        const dropped = draw(l, id, rendered.root, { ...(place ? { place: place as Place } : {}), ...(anchor ? { anchor } : {}), ...(billboard !== undefined ? { billboard } : {}) });
        return { id, problems: [...rendered.problems, ...dropped] };
      }),
    window_patch: (args) =>
      withLang((l) => {
        const id = windowId(args.id);
        const code = str(args.code);
        if (!code) throw new WorldError('invalid', 'code is the statements that change');
        const shown = programs.get(id);
        if (!shown) throw new WorldError('not_found', `there is no window "${id}"; the player may have closed it. window_show opens one`);
        const rendered = shown.program.patch(code);
        return { id, problems: [...rendered.problems, ...draw(l, id, rendered.root)] };
      }),
    window_close: (args) =>
      withLang(() => {
        const ids = args.id === undefined ? [...programs.keys()] : [windowId(args.id)];
        const closed = ids.filter((id) => programs.has(id));
        if (args.id !== undefined && closed.length === 0) throw new WorldError('not_found', `there is no window "${ids[0]}"`);
        for (const id of closed) {
          windows.close(id);
          forget(id);
        }
        return { closed };
      }),
    window_list: () => withLang(() => ({ windows: windows.list().filter((w) => programs.has(w.id)) })),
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
      for (const id of [...programs.keys()]) forget(id);
      windows.dispose();
      notices.dispose();
      messages.dispose();
    },
  };
}
