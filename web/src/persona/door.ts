/**
 * What the page holds of personas until it needs them: the windows and their code load when a lobby bridge
 * that knows personas connects, a friend arrives, or the player asks for the panel.
 */
import type { BridgeConfig } from '../agents/bridgeSettings.ts';
import type * as THREE from 'three';
import type { ScenePanel } from '../ui/scenePanel.ts';
import type { TalkStream } from '../agents/talk/agentTalk.ts';
import type { BridgeMessage, PageMessage } from '../agents/linkFrames.ts';
import type { FriendListener } from '../agents/talk/talkAim.ts';
import type { Personas } from './controller.ts';
import type { PersonaOptions, InstanceWindowControls } from './options.ts';
import type { RosterVerb } from './roster.ts';
import type { Roster } from '../xr/menu/types.ts';
import type { Shareable } from '../ui/share.ts';
import { sharedStt } from '../services/peer.ts';
import { createFieldInput } from './field.ts';
import { fingerprintsOf, indexedKeyStorage, loadPersonKey } from './identity.ts';
import type { PersonaChunk } from './peer.ts';
import type { ThreadPuppets } from './threadPuppets.ts';
import type { Storage } from './store.ts';

/** What the page lends the personas. The peer and the bridge link are looked up each time: both are made anew. */
export interface PersonaPage {
  stage: { scene: THREE.Scene; getListenerPose(): { pos: THREE.Vector3; forward: THREE.Vector3 } };
  peer: () => {
    sendControl(message: PersonaChunk): void;
    descriptions(): string[];
    readonly controlQueued: number | null;
    controlDrained(): Promise<void>;
  } | null;
  link: () => { sendPersona(frame: PageMessage): boolean; listen(onText?: (text: string) => void, stt?: string): TalkStream | null; readonly bridgeConfig?: BridgeConfig | null };
  /** The puppet that is the body of this conversation. */
  bodyOf: (convo: string) => string | undefined;
  friendAgentSays: PersonaOptions['friendAgentSays'];
  threads?: ThreadPuppets;
  storage: Storage;
  friendName: () => string;
  say: (text: string) => void;
  /** The approval question came up, or went. */
  onQuestion?: (up: boolean) => void;
  /** Opens the Voice recorder window. */
  recordVoice?: () => void;
  /** Live conversation, puppet and panel controls for running instances. */
  windows?: () => InstanceWindowControls;
}

export function createPersonaDoor(page: PersonaPage) {
  const field = createFieldInput();
  let impl: Personas | null = null;
  let loading: Promise<Personas | null> | null = null;
  let disposed = false;

  const use = (run: (personas: Personas) => void): void => {
    if (impl) return run(impl);
    loading ??= import('./controller.ts').then(
      ({ createPersonas }) => {
        if (disposed) return null;
        impl = createPersonas({
          scene: page.stage.scene,
          head: () => page.stage.getListenerPose(),
          key: loadPersonKey(indexedKeyStorage()),
          storage: page.storage,
          field,
          sendPeer: (chunk) => page.peer()?.sendControl(chunk),
          peerLine: {
            queued: () => page.peer()?.controlQueued ?? null,
            drained: () => page.peer()?.controlDrained() ?? new Promise<void>(() => undefined),
          },
          fingerprints: () => (page.peer()?.descriptions() ?? []).flatMap(fingerprintsOf),
          friendName: page.friendName,
          sendBridge: (frame) => page.link().sendPersona(frame),
          bodyOf: page.bodyOf,
          listen: (stt) => page.link().listen(undefined, stt),
          stt: () => sharedStt(page.link().bridgeConfig),
          say: page.say,
          friendAgentSays: page.friendAgentSays,
          ...(page.threads ? { threads: page.threads } : {}),
          ...(page.onQuestion ? { onQuestion: page.onQuestion } : {}),
          ...(page.recordVoice ? { recordVoice: page.recordVoice } : {}),
          ...(page.windows ? { windows: page.windows } : {}),
        });
        impl.compare(compared);
        return impl;
      },
      (err: unknown) => {
        console.warn('[vr-lobby] personas are not available:', err);
        loading = null;
        return null;
      },
    );
    void loading.then((personas) => {
      if (personas && !disposed) run(personas);
    });
  };

  /** One of the two sets of windows, as the scene's panel: nothing to point at until they are loaded. */
  const part = (pick: (personas: Personas) => ScenePanel): ScenePanel => {
    const of = (): ScenePanel | null => (impl ? pick(impl) : null);
    return {
      intersect: (origin: THREE.Vector3, direction: THREE.Vector3, holding?: boolean) => of()?.intersect(origin, direction, holding) ?? null,
      aim: (origin, direction) => of()?.aim(origin, direction) ?? null,
      clearAim: () => of()?.clearAim(),
      press: () => of()?.press() ?? false,
      release: () => of()?.release(),
      scroll: (dy) => of()?.scroll(dy),
    };
  };

  const bridge = (up: boolean): void => {
    if (up) use((p) => p.bridge(true));
    else impl?.bridge(false);
  };

  // For scripts/check-two-peers.mjs, which has no owner's bridge to speak to: how a recording gets across.
  const diag = globalThis as { __vrLobbyProbeVoice?: (seconds: number) => Promise<string> | null };
  const probeVoice = (seconds: number): Promise<string> | null => impl?.probeVoice(seconds) ?? null;
  diag.__vrLobbyProbeVoice = probeVoice;

  let compared = false;
  return {
    reload: (): void => impl?.reload(),
    compare(on: boolean): void {
      compared = on;
      impl?.compare(on);
    },
    /** What the friend said to a persona here is on its way in (controller.ts): a live update waits for it. */
    get hearing(): boolean {
      return impl?.hearing === true;
    },
    /** Speaking to the friend's puppet `puppet` (controller.ts). */
    /** The body here that the friend is speaking to at this moment. */
    spokenTo: (): string | null => impl?.spokenTo ?? null,
    friendsListener: (puppet: string): FriendListener | null => impl?.friendsListener(puppet) ?? null,
    /** Its windows, for showing those the player shares to the friend (ui/share.ts). */
    elements: (): Iterable<Shareable> => impl?.panel.elements() ?? [],
    /** The one text field behind them. */
    field,
    /** The field being typed into, for dictation. */
    typing: () => field.element(),
    /** Commits and closes the active persona field, if any. */
    blur: (): void => impl?.blur(),
    /** Whether the instance of `convo` is of an earlier version of its persona (controller.ts). */
    outdated: (convo: string | undefined): boolean => impl?.outdated(convo) ?? false,
    personaOf: (convo: string | undefined) => impl?.personaOf(convo) ?? null,
    editFor: (convo: string): void => use((p) => p.editFor(convo)),
    instancesFor: (convo: string): void => use((p) => p.instancesFor(convo)),
    /** The wrist menu's two lists; empty until the persona code is here. */
    roster: (): Roster => impl?.roster() ?? { instances: [], personas: [], friend: null, keeps: true },
    press: (verb: RosterVerb, ids: readonly string[]): void => use((p) => p.press(verb, ids)),
    /** Opens the window on the activity log or on the clean-up. */
    show: (screen: 'activity' | 'cleanup'): void => use((p) => p.show(screen)),
    refreshFor: (convo: string): void => use((p) => p.refreshFor(convo)),
    /** What the page's link to its bridge is made with. */
    link: {
      onPersona: (frame: BridgeMessage): void => use((p) => p.frame(frame)),
      onPersonaBridge: bridge,
    },
    /** What the player moves the persona panel by. */
    movables: () => impl?.panel.movables() ?? [],
    /** The persona panel. */
    panel: part((p) => p.panel),
    /** The approval prompt, which takes the pointer before everything else. */
    question: part((p) => p.question),
    /** What an agent's picture of the room leaves out. */
    groups: (): readonly THREE.Object3D[] => impl?.groups ?? [],
    toggle: (): void => use((p) => p.toggle()),
    /** The default assistant, for the wrist menu; null where there is none. */
    assistant: () => impl?.assistant() ?? null,
    callAssistant: (front: (convo: string) => void): void => use((p) => p.callAssistant(front)),
    peerArrived: (): void => use((p) => p.peerArrived()),
    peerLeft: (): void => impl?.peerLeft(),
    receive: (chunk: PersonaChunk): void => use((p) => void p.receive(chunk)),
    /** Wraps the page's captions: a running persona's answer also goes to the friend. */
    hears:
      <Rest extends unknown[]>(caption: (said: string, ...rest: Rest) => void) =>
      (said: string, ...rest: Rest): void => {
        caption(said, ...rest);
        const about = rest[1] as { convo: string; reply: boolean } | undefined;
        if (about?.reply) impl?.answered(said, about.convo);
      },
    update: (): void => impl?.update(),
    dispose(): void {
      disposed = true;
      if (diag.__vrLobbyProbeVoice === probeVoice) delete diag.__vrLobbyProbeVoice;
      impl?.dispose();
    },
  };
}
