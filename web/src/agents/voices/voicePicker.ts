/**
 * The player's choice of what each of their agents speaks in: the Voices window (wrist menu, Agent page;
 * `Agent Voice…` on the web page), and the choices themselves, which the page keeps and tells the bridge
 * again after a reload or a restart of the bridge (choices.ts).
 *
 * This is the door, small enough to be in the page from the start. It keeps the choices in step with the
 * bridge twice a second, not every frame; the window is fetched when first opened.
 */
import type * as THREE from 'three';
import type { Movable } from '../../ui/movable.ts';
import type { ScenePanel } from '../../ui/scenePanel.ts';
import type { BridgeConfig } from '../bridgeSettings.ts';
import { SETTLE_MS, homeOf, readChoices, syncVoices, withChoice, type Choices, type VoiceBody } from './choices.ts';
import type { PickerActions, PickerLink, PickerModel } from './pickerView.ts';
import type { PickerWindow } from './pickerWindow.ts';
import { NO_VOICE_LINK, type VoiceLink } from './voiceLink.ts';

/** How often the choices are brought in step with the bridge, and an open window with both. */
export const VOICE_SYNC_MS = 500;
/** Presses on voices ask the bridge for a sample no more often than this; the last one pressed is still what can be kept. */
export const SAMPLE_EVERY_MS = 300;

export interface VoicePickerPage {
  stage: { scene: THREE.Scene; getListenerPose(): { pos: THREE.Vector3; forward: THREE.Vector3 } };
  /** The link to the player's bridge, looked up each time. */
  link: () => { state: string; voices: VoiceLink; bridgeConfig: BridgeConfig | null };
  /** The player's agents that have a body in the room. */
  bodies: () => VoiceBody[];
  /** The puppet of the agent the talk control would be for now, if it has one. */
  facing: () => string | null;
  /** Plays a sample from that puppet's head, for both players. Resolves with its seconds, or null where the player hears none. */
  play: (puppet: string, sound: Uint8Array) => Promise<number | null>;
  voicesOn: () => boolean;
  setVoices: (on: boolean) => void;
  storage: { read: () => string | null; write: (value: string) => void };
  now?: () => number;
  /** For tests: the window, without fetching it. */
  load?: () => Promise<typeof import('./pickerWindow.ts')>;
  every?: (run: () => void, ms: number) => () => void;
}

const everyMs = (run: () => void, ms: number): (() => void) => {
  const timer = setInterval(run, ms);
  return () => clearInterval(timer);
};

export function createVoicePicker(page: VoicePickerPage) {
  const now = page.now ?? (() => performance.now());
  let choices: Choices = readChoices(page.storage.read());
  let agreed = new Map<string, string | null>();
  let settleUntil = -Infinity;
  /** The link's `revision` and the voices object the agreement was made with: another bridge, or one that came back, starts anew. */
  let agreedWith: VoiceLink | null = null;
  let window: PickerWindow | null = null;
  let loading: Promise<PickerWindow | null> | null = null;
  let disposed = false;
  let drawn = '';

  let target: string | null = null;
  let heard: string | null | undefined;
  let sample = '';
  let filter: PickerModel['filter'] = 'all';
  let screen: PickerModel['screen'] = 'voices';
  /** Counts the samples asked for: only the newest is played and spoken of. */
  let asked = 0;
  let askedAt = -Infinity;

  const save = (next: Choices): void => {
    if (next === choices) return;
    choices = next;
    page.storage.write(JSON.stringify(choices));
  };

  const linkKind = (): PickerLink => {
    const { state, voices } = page.link();
    if (state !== 'connected') return 'off';
    if (voices === NO_VOICE_LINK) return 'personas';
    if (!voices.can) return 'old';
    if (voices.state === null) return 'asking';
    return voices.state.available ? 'ready' : 'none';
  };

  /** Brings the bridge and the choices together (choices.ts). */
  const sync = (): void => {
    const { voices } = page.link();
    const state = voices.state;
    if (!voices.can || !state?.available) {
      agreed = new Map();
      agreedWith = null;
      return;
    }
    // A bridge that connected anew has forgotten everything.
    if (agreedWith !== voices) agreed = new Map();
    agreedWith = voices;
    const result = syncVoices({ state, bodies: page.bodies(), choices, agreed, settling: now() < settleUntil });
    agreed = result.agreed;
    save(result.choices);
    for (const { puppet, voice } of result.send) {
      if (voices.set(puppet, voice)) settleUntil = now() + SETTLE_MS;
      else agreed.delete(puppet);
    }
  };

  /** The agent the choice is for. One that left gives way to the one the talk control is for, or else the first. */
  const aimed = (bodies: readonly VoiceBody[]): VoiceBody | null => {
    if (!bodies.some((b) => b.puppet === target)) target = bodies.find((b) => b.puppet === page.facing())?.puppet ?? bodies[0]?.puppet ?? null;
    return bodies.find((b) => b.puppet === target) ?? null;
  };

  const model = (): PickerModel => {
    const link = linkKind();
    const { voices, bridgeConfig } = page.link();
    const bodies = page.bodies();
    const body = aimed(bodies);
    // A bridge from before shows its voices in its settings at most.
    const listed = link === 'old' ? (bridgeConfig?.settings.find((s) => s.key === 'voice')?.options.map((o) => o.value) ?? []) : (voices.state?.voices ?? []);
    return {
      link,
      voices: listed,
      usual: voices.state?.usual ?? null,
      bodies,
      target,
      current: body ? (choices[homeOf(body)] ?? null) : null,
      heard,
      sample,
      filter,
      screen: bodies.length > 1 ? screen : 'voices',
      voicesOn: page.voicesOn(),
      problem: voices.state?.problem ?? '',
    };
  };

  /** Draws the window again if what it shows changed: every drawing paints and uploads. */
  const render = (fresh = false): void => {
    if (!window || (!window.open && !fresh)) return;
    const next = model();
    const key = JSON.stringify(next);
    if (!fresh && key === drawn) return;
    drawn = key;
    window.show(next, fresh);
  };

  const say = (token: number, text: string): void => {
    if (token !== asked) return;
    sample = text;
    render();
  };

  const actions: PickerActions = {
    hear(voice) {
      heard = voice;
      const body = aimed(page.bodies());
      const token = ++asked;
      if (!body) return render();
      const { puppet, name } = body;
      if (!page.voicesOn()) return say(token, 'Voices are muted for you: nothing was played.');
      if (now() - askedAt < SAMPLE_EVERY_MS) return say(token, 'Press it again to hear it.');
      askedAt = now();
      say(token, 'Asking your bridge for a sample…');
      page
        .link()
        .voices.sample(voice)
        .then((sound) => (token === asked ? page.play(puppet, sound) : null))
        .then(
          (seconds) => {
            say(token, seconds === null ? 'Voices are muted for you: nothing was played.' : `Playing from ${name}.`);
            if (seconds !== null) setTimeout(() => say(token, ''), seconds * 1000 + 200);
          },
          (why: unknown) => say(token, `No sample: ${why instanceof Error ? why.message : 'it could not be played'}`),
        );
    },
    keep() {
      const body = aimed(page.bodies());
      const { voices } = page.link();
      if (!body || heard === undefined || !voices.can) return;
      save(withChoice(choices, homeOf(body), heard));
      if (voices.set(body.puppet, heard)) {
        agreed.set(body.puppet, heard);
        settleUntil = now() + SETTLE_MS;
      }
      render();
    },
    filter(next) {
      filter = next;
      render();
    },
    screen(next) {
      screen = next;
      render();
    },
    target(puppet) {
      target = puppet;
      heard = undefined;
      sample = '';
      asked++;
      screen = 'voices';
      render();
    },
    setVoices(on) {
      page.setVoices(on);
      render();
    },
  };

  const stop = (page.every ?? everyMs)(() => {
    sync();
    render();
  }, VOICE_SYNC_MS);

  const load = (): Promise<PickerWindow | null> => {
    loading ??= (page.load ?? (() => import('./pickerWindow.ts')))().then(
      ({ createPickerWindow }) => {
        if (disposed) return null;
        window = createPickerWindow(page.stage.scene, () => page.stage.getListenerPose(), actions, () => {
          // Closed: what was heard and not kept is forgotten.
          heard = undefined;
          sample = '';
          asked++;
        });
        return window;
      },
      (err: unknown) => {
        console.warn('[vr-lobby] the Voices window is not available:', err);
        loading = null;
        return null;
      },
    );
    return loading;
  };

  const panel: ScenePanel = {
    intersect: (origin, direction, holding) => window?.panel.intersect(origin, direction, holding) ?? null,
    aim: (origin, direction) => window?.panel.aim(origin, direction) ?? null,
    clearAim: () => window?.panel.clearAim(),
    press: () => window?.panel.press() ?? false,
    release: () => window?.panel.release(),
    scroll: (dy) => window?.panel.scroll(dy),
  };

  return {
    panel,
    movables: (): Movable[] => window?.movables() ?? [],
    /** What an agent's picture of the room leaves out. */
    groups: (): readonly THREE.Object3D[] => (window ? [window.group] : []),
    get open(): boolean {
      return window?.open ?? false;
    },
    /** The choices as they are kept, by what each agent is known by. */
    get choices(): Readonly<Choices> {
      return choices;
    },
    actions,
    model,
    sync,
    /** Opens the window for the agent the talk control would be for, or closes it. */
    toggle(): void {
      if (window?.open) return window.close();
      void load().then((w) => {
        if (!w || disposed || w.open) return;
        target = page.facing() ?? target;
        screen = 'voices';
        sync();
        render(true);
      });
    },
    /** Once a frame: the window follows nothing, but its pointer and scrolling live here. */
    update(): void {
      if (window?.open) window.update(page.stage.getListenerPose().pos);
    },
    dispose(): void {
      disposed = true;
      stop();
      window?.dispose();
    },
  };
}

export type VoicePicker = ReturnType<typeof createVoicePicker>;
