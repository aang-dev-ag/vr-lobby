/**
 * What this player does with their own screens: captures a window or takes one the lobby bridge forwards,
 * shares it, moves it, takes it down, and clicks on it. main.ts wires it to the page and the room.
 */
import * as THREE from 'three';
import type { KeyStroke } from '../protocol/keys.ts';
import type { WebRTCPeer } from '../net/webrtcPeer.ts';
import type { LobbyScene, ScreenHit } from '../scene/lobbyScene.ts';
import type { BridgeVideoState } from './bridgeVideo.ts';
import type { Movable, ThingOption } from '../ui/movable.ts';
import type { SharedScreen } from '../net/screenChannel.ts';
import type { FriendScreen } from '../net/screenChannel.ts';
import { describeCaptureTarget, type AgentInput, type DesktopAgentClient } from './desktopAgent.ts';
import { createForwardedScreens, type ForwardedScreensOptions } from './forwardedScreens.ts';
import { soundLevels } from '../audio/soundLevels.ts';
import { BUILD_ID } from '../live/hotUpdate.ts';
import type { ForwardedSound, FriendSound, ScreenSounds } from '../audio/screenSounds.ts';
import { friendScreenGizmos } from './friendScreenGizmos.ts';
import { MAX_SCREENS, type Placement } from './layout.ts';
import { bridgeScreenId, type LocalScreen, type LocalScreens } from './localScreens.ts';
import { startPcSoundCapture, startSteamWindowCapture, type CapturedSound, type PcSoundCapture } from './screenCapture.ts';

export interface PasteShareTarget {
  key: object;
  label: string;
  keyboard: {
    typeable(): boolean;
    type(text: string): boolean;
    erase(count: number): boolean;
    clearField(): boolean;
    press?(stroke: KeyStroke): boolean;
    pressNote?(): string | null;
  };
  prepare?: () => void;
}

export interface PasteShareResult {
  target: PasteShareTarget | null;
  note: string;
}

/**
 * What outlives a build across live updates besides the screens: where captures report that they ended, and
 * this PC's sound when it is captured by itself ("Share your PC's sound").
 */
export interface ScreenSink {
  onEnded: (id?: string) => void;
  pcSound?: PcSoundCapture | null;
  pcSoundEnded?: () => void;
}

export interface LocalScreenControlsOptions {
  screens: LocalScreens;
  scene: LobbyScene;
  agent: DesktopAgentClient;
  peer: () => WebRTCPeer | null;
  /** The room's audio, for what a forwarded screen plays. */
  audio: () => Promise<AudioContext>;
  /** The lobby is playing somebody's words on this PC: the friend's voice, or an agent's. */
  talking: () => boolean;
  /** What the pages show of whose PC is heard changed. */
  soundChanged?: () => void;
  /** The bridge, as far as screens go. */
  bridge: Omit<ForwardedScreensOptions, 'onChoose' | 'onMouseChange'>;
  /** What the settings add to the gizmo's menu of a screen, right under who sees it: this PC's sound, or the wrist menu's own. */
  settingsOptions?: (id: string) => readonly ThingOption[];
  /** What else the friend is to see: elements of the room their player shares (ui/share.ts), and the screens of a plugin (plugins/screens.ts). */
  elements: () => readonly SharedScreen[];
  /** Why clicks need the helper to be set up first; false when it has not been. */
  helperConnects: () => boolean;
  /** Connects to the helper, or lets go of it, as the screens now need. */
  syncHelper: () => void;
  status: (text: string) => void;
  /** A screen was shared or taken back. */
  shareChanged: (id: string) => void;
  /** Where a build's captures report that they ended; they outlive the build across live updates. */
  sink: ScreenSink;
  /** Asked for again once the bridge names them. */
  resume: string[];
  /** The page's controls; left alone once a newer build has taken over. */
  page: { share: HTMLButtonElement; list: HTMLElement; bridgeRow: HTMLElement; bridgeList: HTMLElement; gone: () => boolean };
}

export function createLocalScreenControls(opts: LocalScreenControlsOptions) {
  // `opts.scene` is read only when used: the room is made after this.
  const { screens, agent, page } = opts;
  /** Our screen the pointer was last on: what dictation types into and the desktop helper clicks. */
  let focusedScreen = '';
  let lastPlacementTxMs = 0;
  let resume = [...opts.resume];
  let picking = false;
  /** The browser's picker is open for this PC's sound alone. */
  let pickingSound = false;
  /** Why the last pick brought no sound; empty once one did. */
  let soundProblem = '';
  /** Screens' sound (audio/screenSounds.ts), loaded when there is first some. */
  let sounds: ScreenSounds | null = null;
  let soundsLoading = false;
  let allSounds: ForwardedSound[] = [];
  let friendSounds = new Map<string, FriendSound>();
  /** The player chose something that makes this PC the one heard, before its sound was there to say so. */
  let takeSound = false;
  /** The friend left: what their page said of its PC's sound no longer holds. */
  let friendGone = false;
  const friendScreenOf = (id: string) => opts.scene.screens.get('remote', id);
  const screenOf = (id: string) => opts.scene.screens.get('local', id);

  const forwarded = createForwardedScreens({
    ...opts.bridge,
    onChoose: (id) => {
      resume = resume.filter((other) => other !== id);
      // The player shows a screen: with sound, their PC is then the one heard (audio/pcSound.ts).
      if (opts.bridge.video().wanted.includes(id)) return;
      takeSound = true;
      screens.bring(bridgeScreenId(id));
    },
    elsewhere: (id) => !screens.isHere(bridgeScreenId(id)),
    bring: (id) => bring(bridgeScreenId(id)),
    onMouseChange: () => {
      refreshControl();
      renderBridgeButtons();
    },
  });

  /** It is a window of this PC and the local agent is connected, or the bridge forwards it and its computer takes the mouse. */
  const controllable = (screen: LocalScreen): boolean => !screen.panel && (screen.forwarded ? forwarded.controllable(screen.sourceId ?? '') : agent.ready);

  /**
   * Whether the grip on it is a right click on a computer. Judged for that screen itself: `controllable` goes by
   * the focused one, which can be the screen under the other hand.
   */
  const takesGrip = (screen: LocalScreen): boolean =>
    !screen.panel &&
    (screen.forwarded ? controllable(screen) : agent.canPoint(describeCaptureTarget(screen.track.label, screen.track.getSettings())));

  /** A panel of the wrist menu is never typed into or clicked on a computer. */
  const windows = (): LocalScreen[] => screens.here.filter((s) => !s.panel);
  const focused = (): LocalScreen | undefined => windows().find((s) => s.id === focusedScreen) ?? windows()[0];

  /**
   * This PC's sound as the browser captures it: by itself, or else with the first window that has it. It is
   * the PC's sound in place of what the bridge sends of it (docs/SCREEN-AUDIO-ARCHITECTURE.md §5a).
   */
  function captured(): CapturedSound | null {
    const live = (sound: CapturedSound | null | undefined): CapturedSound | null => (sound?.track.readyState === 'live' ? sound : null);
    const own = live(opts.sink.pcSound);
    if (own) return own;
    for (const screen of screens.here) if (live(screen.sound)) return screen.sound!;
    return null;
  }

  function applySounds(): void {
    const capture = captured();
    // One that stands in another room is not heard in this one.
    const ourSounds = allSounds.filter(([id]) => screens.isHere(id));
    if (sounds) {
      sounds.set(ourSounds, friendSounds);
      sounds.capture(capture && { track: capture.track, clean: capture.clean });
      sounds.hear(friendGone ? null : (opts.peer()?.friendPcSound ?? null));
      if (takeSound && (capture || ourSounds.some(([, , of]) => of === 'pc'))) {
        takeSound = false;
        sounds.take();
      }
      return;
    }
    if (soundsLoading || (ourSounds.length === 0 && friendSounds.size === 0 && !capture)) return;
    soundsLoading = true;
    void import('../audio/screenSounds.ts')
      .then((module) => {
        sounds = new module.ScreenSounds({
          context: opts.audio,
          ready: () => {
            share();
            opts.soundChanged?.();
          },
          talking: opts.talking,
          host: () => opts.peer()?.role === 'host',
          path: async () => (await opts.peer()?.echoPath()) ?? null,
          build: BUILD_ID,
        });
        applySounds();
        share();
      })
      .catch((err: unknown) => {
        soundsLoading = false;
        console.warn('[vr-lobby] screen sound cannot be loaded:', err);
      });
  }

  function syncTarget(): void {
    const screen = focused();
    agent.setTarget(
      // A forwarded screen is not a window of this PC: the mouse must not be moved for it.
      screen && !screen.forwarded ? describeCaptureTarget(screen.track.label, screen.track.getSettings()) : null,
    );
  }

  function focus(id: string): void {
    if (id === focusedScreen || !windows().some((s) => s.id === id)) return;
    focusedScreen = id;
    syncTarget();
  }

  /** What the friend is to see: our shared screens, where they stand. */
  function share(): void {
    sounds?.share(screens.shared.map((s) => s.id));
    const own = screens.shared.flatMap((s) => {
      const placement = opts.scene.screens.placementOf('local', s.id);
      const { width = s.width, height = s.height } = s.track.getSettings();
      const kind = { ...(s.panel ? { mirrored: true } : {}), ...(s.usable ? { usable: true } : {}) };
      const heard = sounds?.toSend(s.id);
      return placement ? [{ id: s.id, track: s.track, forwarded: s.forwarded === true, label: s.label, width, height, placement, ...kind, ...heard }] : [];
    });
    void opts.peer()?.setScreens([...own, ...opts.elements()].slice(0, MAX_SCREENS), sounds?.claim ?? { want: false, at: 0, build: BUILD_ID });
  }

  /** Each player can click only the screens they share themselves; says on each whether that works. */
  function refreshControl(): void {
    opts.scene.screens.controllable.clear();
    for (const screen of screens.here) {
      const can = controllable(screen);
      if (can) opts.scene.screens.controllable.add(screen.id);
      let hint: string;
      if (screen.panel) {
        // Its owner presses it as on the wrist.
        opts.scene.screens.controllable.add(screen.id);
        const theirs = screen.usable ? 'Your friend sees this panel and can press it' : 'Your friend sees this panel — only you can press it';
        hint = screens.prefs(screen.id).shared ? theirs : 'Only you see this panel — share it from the handle on top';
      } else if (screen.forwarded && !can) {
        hint = forwarded.hostTakesMouse(screen.sourceId ?? '')
          ? 'View only — mouse control is off (wrist menu)'
          : 'View only — this screen comes from your lobby bridge';
      } else if (can) hint = 'Click enabled — only you can control your screen';
      else if (agent.state === 'ready') hint = 'Pointer only — this kind of share (browser tab) cannot be clicked; share a window or screen';
      else if (!opts.helperConnects()) hint = 'Pointer only — open Desktop Control to set up optional Windows clicking';
      else hint = 'Pointer only — to click, open Desktop Control → Start helper (first time: Download helper)';
      opts.scene.screens.get('local', screen.id)?.setControlHint(hint, can || screen.panel === true);
    }
  }

  /** The page's button for this PC's sound: the picker cannot be shown in VR, so it is started from here. */
  const pcSoundButton = (): HTMLButtonElement | null => (globalThis.document?.getElementById('btn-pc-sound') as HTMLButtonElement | null) ?? null;

  function renderList(): void {
    if (page.gone()) return;
    const soundButton = pcSoundButton();
    if (soundButton) {
      soundButton.textContent = opts.sink.pcSound ? 'Stop PC Sound' : 'Share PC Sound';
      soundButton.classList.toggle('active', !!opts.sink.pcSound);
    }
    page.share.textContent = windows().length > 0 ? 'Share another window' : 'Share Steam Window';
    page.share.disabled = screens.full;
    page.list.classList.toggle('hidden', screens.all.length === 0);
    const button = (text: string, press: () => void): HTMLButtonElement => {
      const b = document.createElement('button');
      b.textContent = text;
      b.onclick = press;
      return b;
    };
    page.list.replaceChildren(
      ...screens.all.map((screen) => {
        const row = document.createElement('span');
        row.className = 'screen-row';
        const name = document.createElement('span');
        name.textContent = screen.label;
        const here = screens.isHere(screen.id);
        const shared = here && screens.prefs(screen.id).shared;
        const toggle = button(!here ? 'Bring here' : shared ? 'Shared' : 'Private', () => control(screen.id, 'share'));
        toggle.classList.toggle('active', shared);
        row.append(name, toggle, button('Remove', () => control(screen.id, 'close')));
        return row;
      }),
    );
  }

  /** What the player is told of a sound the browser has just begun to capture. */
  const soundNote = (sound: CapturedSound): string => {
    if (sound.tab) return 'Your friend hears that tab, and nothing else of this PC.';
    return sound.clean
      ? 'Your friend hears what this PC plays, without the lobby in it.'
      : 'Your friend hears what this PC plays. This browser cannot leave the lobby out of it, so one PC is heard at a time.';
  };

  /** Puts our screens in the room, shares them, and brings the page's controls in line. */
  function render(): void {
    // A window that came or went may have brought or taken the PC's sound.
    applySounds();
    opts.scene.screens.set(
      'local',
      screens.here.map((s) => {
        const { shared, placement } = screens.prefs(s.id);
        return { id: s.id, stream: s.stream, canvasSource: s.canvasSource, label: s.label, placement, chrome: { shared }, aspect: s.panel ? s.width / s.height : undefined };
      }),
    );
    share();
    opts.syncHelper();
    refreshControl();
    renderList();
  }

  function bring(id: string): void {
    screens.bring(id);
    render();
  }

  function control(id: string, what: 'share' | 'close'): void {
    const screen = screens.get(id);
    if (!screen) return;
    // One that stands in another room comes here, for the friend to see.
    if (what === 'share') {
      if (screens.isHere(id) || !screens.prefs(id).shared) screens.toggleShared(id);
      screens.bring(id);
    } else {
      screens.remove(id);
      // A forwarded one is let go at the bridge, and not asked for again.
      if (screen.forwarded && screen.sourceId !== undefined) {
        resume = resume.filter((other) => other !== screen.sourceId);
        opts.bridge.stop(screen.sourceId);
      } else screen.stop();
    }
    render();
    if (what === 'share') opts.shareChanged(id);
  }

  /** Where a screen stands is the friend's to follow, a few times a second while it moves. */
  function placed(id: string, placement: Placement, done: boolean): void {
    screens.place(id, placement, done);
    const now = performance.now();
    if (!done && now - lastPlacementTxMs < 100) return;
    lastPlacementTxMs = now;
    share();
  }

  /** Put down or turned: what it covers may be another, so the layers are ordered again. */
  function settled(id: string, placement: Placement | null): void {
    if (placement) placed(id, placement, true);
    opts.scene.screens.layersDirty = true;
  }

  /** What its gizmo's menu has for a screen, besides sharing. */
  function optionsOf(id: string): ThingOption[] {
    const tilt = (up: boolean): ThingOption => ({
      kind: 'button',
      id: up ? 'tilt-up' : 'tilt-down',
      label: up ? 'Tilt ▲' : 'Tilt ▼',
      row: 'tilt',
      press: () => settled(id, opts.scene.screens.tilt(id, up)),
    });
    const sound = sounds?.hears('local', id) ? soundLevels.options(`screen:${id}`) : [];
    return [...(opts.settingsOptions?.(id) ?? []), ...sound, tilt(true), tilt(false), { kind: 'button', id: 'close', label: 'Close', style: 'danger', press: () => control(id, 'close') }];
  }

  const moving = new Map<string, Movable>();
  /** The friend's screens that are heard: a gizmo for how loud, and nothing to move them by. */
  const theirs = friendScreenGizmos(friendScreenOf);

  function movableOf(id: string): Movable {
    const screen = () => opts.scene.screens.get('local', id);
    return {
      key: `screen:${id}`,
      get title() {
        return screens.get(id)?.label ?? 'Screen';
      },
      sharing: {
        shared: () => screens.prefs(id).shared,
        set: (on) => {
          if (on !== screens.prefs(id).shared) control(id, 'share');
        },
      },
      intersect: (origin, direction) => {
        const hit = screen()?.intersectRay(origin, direction, true);
        return hit?.part === 'body' ? hit.distance : null;
      },
      face(origin, direction) {
        // Where its pointer reaches a computer, the grip is the right mouse button there.
        const now = screens.get(id);
        if (now && takesGrip(now)) return null;
        const hit = screen()?.intersectRay(origin, direction);
        return hit?.part === 'body' ? hit.distance : null;
      },
      top: (out) => {
        const now = screen();
        return now ? out.set(0, now.heightM / 2, 0).applyQuaternion(now.group.quaternion).add(now.group.position) : out;
      },
      base: (out) => out.copy(screen()?.group.position ?? out),
      yaw: () => screen()?.group.rotation.y ?? 0,
      moveTo: (to: THREE.Vector3, yaw) => {
        const placement = opts.scene.screens.moveTo(id, [to.x, to.y, to.z], yaw);
        if (placement) placed(id, placement, false);
      },
      drop: () => settled(id, opts.scene.screens.placementOf('local', id)),
      // How an earlier pick went is old news.
      opened: () => void (soundProblem = ''),
      options: () => optionsOf(id),
    };
  }

  /** Our screens, for their gizmos (place/). */
  function movables(): Movable[] {
    const own = screens.here.map((s) => {
      let movable = moving.get(s.id);
      if (!movable) moving.set(s.id, (movable = movableOf(s.id)));
      return movable;
    });
    return [...own, ...theirs([...friendSounds.keys()])];
  }

  function renderBridgeButtons(video: BridgeVideoState = opts.bridge.video()): void {
    if (page.gone()) return;
    page.bridgeRow.classList.toggle('hidden', video.sources.length === 0);
    page.bridgeList.replaceChildren(...forwarded.pageButtons());
  }

  function bindSink(): void {
    opts.sink.onEnded = (id) => {
      // What a build that had one screen registers passes no id.
      if (screens.remove(id ?? 'c1')) render();
    };
    // The browser stopped the capture of this PC's sound.
    opts.sink.pcSoundEnded = () => {
      opts.sink.pcSound = null;
      applySounds();
      renderList();
      opts.soundChanged?.();
    };
  }

  function pasteShareNote(first: LocalScreen | undefined): string {
    if (!first) return 'Click a text field or open a controllable screen';
    if (first.forwarded) {
      return !forwarded.mouseOn && forwarded.hostTakesKeyboard(first.sourceId ?? '')
        ? 'Turn on PC mouse control on your wrist menu'
        : `${first.label || 'That screen'} does not accept keyboard input`;
    }
    const cap = describeCaptureTarget(first.track.label, first.track.getSettings());
    if (cap.surface === 'browser') return 'Browser tabs cannot be typed into; share a window or monitor';
    if (agent.state === 'ready' && !agent.textSupported) return 'Update Desktop helper to paste into screens';
    return 'Start Desktop helper to paste into this screen';
  }

  /** `s` as something typed into, when it can be now. `first`: it is the focused one. */
  function keyboardOn(s: LocalScreen, first: LocalScreen | undefined): PasteShareTarget | null {
    const prepare = s !== first ? { prepare: () => focus(s.id) } : {};
    if (s.forwarded) {
      const sourceId = s.sourceId ?? '';
      if (!forwarded.typeable(sourceId)) return null;
      return { key: s, label: s.label || 'your screen', keyboard: forwarded.keyboardOf(sourceId), ...prepare };
    }
    const ready = s === first ? agent.typeable() : agent.canType(describeCaptureTarget(s.track.label, s.track.getSettings()));
    return ready ? { key: s, label: s.label || 'your screen', keyboard: agent, ...prepare } : null;
  }

  /** Pure lookup of the first open non-panel screen that accepts keyboard input right now. */
  function pasteShare(): PasteShareResult {
    const first = focused();
    const candidates = first ? [first, ...windows().filter((s) => s !== first)] : windows();
    for (const s of candidates) {
      const target = keyboardOn(s, first);
      if (target) return { target, note: '' };
    }
    return { target: null, note: pasteShareNote(first) };
  }

  /** The screen `id`, or else the focused one, as something to type into; null with no screen. */
  function typingOn(id: string): { name: string; target: PasteShareTarget | null; note: string } | null {
    const screen = windows().find((s) => s.id === id) ?? focused();
    if (!screen) return null;
    focus(screen.id);
    const target = keyboardOn(screen, focused());
    return { name: screen.label || 'Your screen', target, note: target ? '' : pasteShareNote(screen) };
  }

  /**
   * Opens the browser's picker for this PC's sound alone. What is picked takes the place of what was; a pick called
   * off leaves that as it is. Synchronous up to the picker, so it keeps the click that asked for it.
   */
  async function pickPcSound(first: 'monitor' | 'window' = 'window'): Promise<void> {
    if (pickingSound) return;
    pickingSound = true;
    soundProblem = '';
    try {
      bindSink();
      const capture = await startPcSoundCapture(() => opts.sink.pcSoundEnded?.(), first);
      opts.sink.pcSound?.stop();
      opts.sink.pcSound = capture;
      takeSound = true;
      applySounds();
      renderList();
      // It is heard from a screen: without one the friend sees, it waits.
      opts.status(screens.shared.length > 0 ? soundNote(capture) : `${soundNote(capture)} It is heard once you show them a screen.`);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      soundProblem = (err as { name?: string } | null)?.name === 'NotAllowedError' ? 'Nothing was picked' : `Not shared: ${why}`;
      opts.status(`This PC’s sound is not shared: ${why}`);
    } finally {
      pickingSound = false;
    }
  }

  const controls = {
    forwarded,
    pickPcSound,
    render,
    renderBridgeButtons,
    share,
    refreshControl,
    syncTarget,
    focus,
    focused,
    pasteShare,
    typingOn,
    control,
    bindSink,
    placed,
    movables,
    /** A window is being picked. */
    get picking(): boolean {
      return picking;
    },
    /** The bridge's sources that are to be asked for again. */
    get resume(): readonly string[] {
      return resume;
    },
    setResume(ids: readonly string[]): void {
      resume = [...new Set(ids)];
    },

    /** Sends one input event, only for a screen of this player: to the desktop agent, or to the bridge. */
    input(hit: ScreenHit, input: Omit<AgentInput, 'u' | 'v'>): void {
      if (hit.screen !== 'local') return;
      focus(hit.id);
      const screen = screens.get(hit.id);
      if (!screen || !controllable(screen)) return;
      const event = { ...input, u: hit.u, v: hit.v };
      if (screen.forwarded) forwarded.pointer(screen.sourceId ?? '', event);
      else agent.send(event);
    },

    /**
     * Asks for one more window. `beforePick` runs first, and what it returns afterwards. Everything up to the
     * picker is synchronous, so it keeps the click that asked for it.
     */
    async addWindow(beforePick: () => () => Promise<void>): Promise<void> {
      picking = true;
      try {
        if (!navigator.mediaDevices?.getDisplayMedia) {
          throw new Error(
            window.isSecureContext ? 'getDisplayMedia is not available in this browser.' : 'Screen sharing requires HTTPS or http://localhost:5173.',
          );
        }
        const afterPick = beforePick();
        bindSink();
        const id = screens.nextCaptureId();
        // One capture of the PC's sound is enough: a second window is asked for without.
        const handle = await startSteamWindowCapture(() => opts.sink.onEnded(id), captured() === null);
        // Chrome labels a captured window with its own id ("window:123:0"), which names nothing to a player.
        const label = /^(window|screen|web-contents-media-stream):/.test(handle.track.label) || !handle.track.label ? `Window ${id.slice(1)}` : handle.label;
        screens.bring(id);
        if (!screens.add({ ...handle, label, id })) return handle.stop();
        focusedScreen = id;
        if (handle.sound) {
          // The player chose to share it: their PC is then heard.
          takeSound = true;
          handle.sound.track.addEventListener('ended', () => applySounds());
          opts.status(soundNote(handle.sound));
        }
        render();
        await afterPick();
      } catch (err) {
        opts.status(`Screen share cancelled: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        picking = false;
      }
    },

    /** This PC's sound is captured by itself now. */
    get pcSoundShared(): boolean {
      return (opts.sink.pcSound ?? null) !== null;
    },

    /** The browser captures this PC's sound, by itself or with a window. */
    get pcSoundCaptured(): boolean {
      return captured() !== null;
    },

    /** How picking a sound goes: the picker is open, or why the last pick brought none; null when all is well. */
    get pcSoundPick(): string | null {
      return pickingSound ? 'Pick it in the list on your PC’s screen' : soundProblem || null;
    },

    /** Ends every such capture; the windows stay. */
    stopPcSound(): void {
      opts.sink.pcSound?.stop();
      opts.sink.pcSound = null;
      for (const screen of screens.all) screen.sound?.track.stop();
      applySounds();
      renderList();
      opts.soundChanged?.();
    },

    /**
     * "Share your PC's sound": starts the capture of what the PC plays, or stops it. Synchronous up to the
     * picker, so it keeps the click that asked for it.
     */
    async sharePcSound(): Promise<void> {
      const running = opts.sink.pcSound;
      if (running) {
        opts.sink.pcSound = null;
        running.stop();
        applySounds();
        renderList();
        opts.status('This PC’s sound is no longer shared.');
        return;
      }
      await pickPcSound('monitor');
    },

    /** Every frame: what a screen plays is heard from where it stands. */
    hear(): void {
      sounds?.follow(screenOf, friendScreenOf);
    },

    /** Whose PC is heard, in a line for the menu, and whether "Take" does anything; null where no PC's sound is about. */
    get pcSound(): { line: string; take: boolean } | null {
      return sounds?.pcSound ?? null;
    },

    /** Who is heard, what is sent and what arrives, in plain sentences: for when a PC is not heard. */
    get pcSoundDetail(): string {
      if (sounds) return sounds.report.join(' ');
      const friend = opts.peer()?.friendPcSound?.build;
      return `No screen that has sound is in the room: no PC’s sound is sent or arrives here. This page is build ${BUILD_ID}; ${friend ? `your friend’s is build ${friend}` : 'your friend’s page does not say its build'}.`;
    },

    /** A newer build takes over: nothing is played, sent or watched by this one any more. */
    dispose(): void {
      sounds?.set([], new Map());
    },

    /** The player chose that their PC is the one heard. */
    takePcSound(): void {
      takeSound = true;
      applySounds();
    },

    /** The friend's screens changed, or what their page says of its PC's sound: what they play is heard at them. */
    hearFriend(list: readonly FriendScreen[], gone = false): void {
      friendGone = gone;
      friendSounds = new Map(list.flatMap((s) => (s.sound ? [[s.id, { track: s.sound, clean: s.soundClean }] as const] : [])));
      applySounds();
    },

    /** The bridge's list or one of its pictures changed. */
    onBridgeVideo(video: BridgeVideoState): void {
      allSounds = video.pictures.flatMap((p) => (p.audio ? [[bridgeScreenId(p.source.id), p.audio, p.audioHere ? 'here' : 'pc'] as const] : []));
      applySounds();
      let changed = false;
      for (const { stream, track, source } of video.pictures) {
        const id = bridgeScreenId(source.id);
        if (screens.get(id)?.track === track) continue;
        const stop = (): void => opts.bridge.stop(source.id);
        changed = screens.add({ id, sourceId: source.id, stream, track, width: source.width, height: source.height, label: source.label, stop, forwarded: true }) || changed;
      }
      for (const screen of [...screens.all]) {
        if (!screen.forwarded || video.pictures.some((p) => p.track === screen.track)) continue;
        screens.remove(screen.id);
        changed = true;
      }
      if (changed) render();
      // A sound may have come after its picture, or gone.
      if (!changed) share();
      // Whether one can be clicked arrives in the list, which may come after the picture.
      else refreshControl();
      if (video.problem) opts.status(`Screen from your bridge: ${video.problem}`);
      renderBridgeButtons(video);
      for (const id of resume) {
        if (!video.sources.some((s) => s.id === id)) continue;
        resume = resume.filter((other) => other !== id);
        opts.bridge.start(id);
      }
    },
  };
  // This build's from now on: a press is answered by the newest page.
  const soundButton = pcSoundButton();
  if (soundButton) soundButton.onclick = () => void controls.sharePcSound();
  return controls;
}
export type LocalScreenControls = ReturnType<typeof createLocalScreenControls>;
