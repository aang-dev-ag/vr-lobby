/**
 * The lobby's side of push-to-talk (agents/talk/agentTalk.ts): what a recording is for when the control is
 * pressed, the player's agent or a text field (audio/dictationControl.ts), and how it is told of on the
 * page, in view in VR and on the wrist menu. Which agent hears is the caller's to say (`address`).
 */
import { services } from '../../services/store.ts';
import { recordClip } from '../../audio/clipRecorder.ts';
import { isDictationField, type TextTarget } from '../../audio/dictation.ts';
import { createDictation, type SharedKeyboard } from '../../audio/dictationControl.ts';
import { fieldKeys } from '../../persona/field.ts';
import { createQuickKeys } from '../../quick/quickKeys.ts';
import { playEarcon } from '../../audio/earcon.ts';
import type { SpatialVoiceEngine } from '../../audio/spatialVoice.ts';
import { talkStatusText, wireTalkControls, type TalkControlsOptions } from '../../audio/talkControls.ts';
import type { LobbyScene, ScreenHit } from '../../scene/lobbyScene.ts';
import type { createLocalScreenControls } from '../../screen/localScreenControls.ts';
import { readStored, writeStored } from '../../storedSettings.ts';
import type { MenuState } from '../../xr/menu/types.ts';
import type { AgentLink, RequestContext } from '../agentLink.ts';
import { AgentTalk, type TalkNote, type TalkState, type TalkStream } from './agentTalk.ts';
import { listenerName, type FriendListener, type TalkChoice } from './talkAim.ts';
import { TalkIndicator } from './talkIndicator.ts';

/** Saved history of everything the player dictated, for the wrist menu's Clipboard page. */
const DICTATION_HISTORY_KEY = 'vr-lobby.dictationHistory';

/** Whom a press of the talk control is for, settled at the press. */
export interface TalkAddress {
  /** What the indicator calls the one that hears, and how that was found. */
  heard: { name: string; how: TalkChoice['kind'] };
  /** The body lit while the control is held. */
  body: string | null;
  /** `convo`: the hosted agent's conversation it was said to, for the page alone. */
  context: RequestContext & { convo?: string };
}

export interface TalkControlOptions {
  /** The player's agent is on. */
  on: () => boolean;
  link: () => AgentLink;
  /** The friend's puppet that is faced, and whether it hears; null when none is. */
  friends: () => FriendListener | null;
  address: () => TalkAddress;
  selectConvo: (key: string) => void;
  /** Sends what was said, as a request. */
  send: (text: string, context: RequestContext) => boolean;
  /** The one who hears, when none was found for a press. */
  targetName: () => string;
  /** The puppet the player faces chooses, rather than the wrist's list. */
  facing: () => boolean;
  /** Times how long the bridge takes to write down a recording. */
  timed: (stream: TalkStream | null) => TalkStream | null;
  voice: Pick<SpatialVoiceEngine, 'ensureContext' | 'audioContext'>;
  micTrack: () => MediaStreamTrack | null;
  ensureMic: () => Promise<void>;
  scene: LobbyScene;
  screens: ReturnType<typeof createLocalScreenControls>;
  /** Types on the shared screens that are windows of this PC. */
  keyboard: SharedKeyboard;
  /** What the mouse points at on the page. */
  pointed: () => ScreenHit | null;
  /** A panel of the wrist menu, which is never typed into. */
  isPanel: (id: string) => boolean;
  /** The text field of the room that is being typed in (a persona window's). */
  roomField: () => unknown;
  /** Leaves that field. */
  blurRoomField: () => void;
  /** The field of the friend's shared panel that the player holds. */
  remoteField: () => TextTarget | null;
  /** A line in view. */
  say: (text: string) => void;
  /** The friend is told that the player talks to their agent, or has stopped. */
  tellFriend: (talking: boolean) => void;
  /** A newer build has taken over the page. */
  gone: () => boolean;
  listen: TalkControlsOptions['listen'];
  cleanup: (undo: () => void) => void;
  page: { button: HTMLButtonElement; status: HTMLElement; undo: HTMLButtonElement; clear: HTMLButtonElement };
}

/** In VR the page's fields cannot be seen: only the room's own field counts there. */
function focusedTextField(inVR: boolean, roomField: unknown): unknown {
  return !inVR && isDictationField(document.activeElement) ? document.activeElement : roomField;
}

function copyBrowserClipboard(text: string): Promise<boolean> {
  return navigator.clipboard?.writeText ? navigator.clipboard.writeText(text).then(() => true, () => false) : Promise.resolve(false);
}

/** A recording goes to the agent, unless it is to be typed somewhere. */
type TalkContext = TalkAddress['context'] & { typeInto?: TextTarget; heardName?: string; friend?: Extract<FriendListener, { listen: unknown }> };

export function createTalkControl(opts: TalkControlOptions) {
  const { scene, screens, page } = opts;
  /** Where the recording that is held, or was last, is typed; null for the agent. */
  let typingInto: TextTarget | null = null;
  /** The screen the hand of the talk button pointed at when it was pressed. */
  let aim: ScreenHit | null = null;
  /** Whom the talk that is held, or was held last, is for, and how that was found. */
  let heard: TalkAddress['heard'] | null = null;
  /** The body that hears the talk that is held now, lit for as long. */
  let heardBody: string | null = null;
  let shown: TalkState = 'idle';
  /** The friend's persona that the recording being made is for. */
  let relay: TalkContext['friend'];

  const dictation = createDictation({
    focused: () => focusedTextField(scene.inVR, opts.roomField()),
    share: () => {
      const screen = screens.focused();
      return screen ? { key: screen, label: screen.label || 'your screen', keyboard: screen.forwarded ? screens.forwarded.keyboardOf(screen.sourceId ?? '') : opts.keyboard } : null;
    },
    pasteShare: () => screens.pasteShare(),
    remote: () => opts.remoteField(),
    history: { read: () => readStored(DICTATION_HISTORY_KEY), store: (v) => writeStored(DICTATION_HISTORY_KEY, v) },
    copy: copyBrowserClipboard,
    onScreenTouched: () => quick.screenUsed(screens.focused()?.id ?? ''),
    say: (text) => opts.say((page.status.textContent = text)),
    screenHint: (text) => (text === null ? screens.refreshControl() : scene.screens.get('local', screens.focused()?.id ?? '')?.setControlHint(text, true)),
    undoButton: page.undo,
    clearButton: page.clear,
  });

  // The keys on the right wrist go to the input used last, which is often where dictation went.
  const quick = createQuickKeys({
    room: () => {
      const element = opts.roomField();
      const keys = fieldKeys(element);
      return keys ? { key: element as object, keys } : null;
    },
    friend: () => opts.remoteField(),
    screen: (pressed) => {
      const at = screens.typingOn(pressed);
      if (!at) return null;
      const target = at.target ? dictation.screenTarget(at.target) : null;
      return { name: at.name, keys: target?.keys ?? null, note: at.note };
    },
  });
  scene.setQuickKeys(quick);

  const talk: AgentTalk<TalkContext> = new AgentTalk<TalkContext>({
    unavailable: () => {
      const friends = opts.friends();
      // Their persona needs nothing of this player's: no agent and no bridge.
      if (friends && 'listen' in friends) return null;
      // The friend's speech to text, chosen as this player's default: no bridge of their own is needed.
      if (services.borrowedStt()) return friends?.refuse ?? null;
      if (!opts.on()) return 'Not sent: personas are off. Turn them on under All settings, Personas.';
      if (opts.link().state !== 'connected') return 'Not sent: the lobby bridge is not connected.';
      if (!opts.link().canListen) return 'Not sent: speech is not set up in the lobby bridge ([stt] in its configuration).';
      // The friend's agent is faced: it is theirs to talk to, and nobody else is meant, so nothing is recorded.
      return friends?.refuse ?? null;
    },
    openMic,
    record: async (track, onSamples) => recordClip(track, await opts.voice.ensureContext(), { onSamples }),
    listen: (onText) => relay?.listen() ?? services.borrowedStt()?.() ?? opts.timed(opts.link().listen(onText)),
    context: (source) => {
      const hit = source.startsWith('vr-') ? aim : source === 'key-field' ? null : opts.pointed();
      const aimed = hit !== null && hit.screen === 'local' && !opts.isPanel(hit.id);
      if (aimed) screens.focus(hit.id);
      typingInto = dictation.target(aimed);
      if (dictation.isScreen(typingInto)) {
        opts.blurRoomField();
        quick.screenUsed(screens.focused()?.id ?? '');
      }
      relay = undefined;
      if (typingInto) return ((heard = heardBody = null), { typeInto: typingInto });
      // Whom it is for is settled now, at the press, and does not change while the control is held or after.
      const friends = opts.friends();
      if (friends && 'listen' in friends) {
        relay = friends;
        heard = { name: friends.name, how: 'faced' };
        heardBody = friends.body;
        return { friend: friends };
      }
      const address = opts.address();
      heard = address.heard;
      heardBody = address.body;
      return { ...address.context, heardName: address.heard.name };
    },
    send: (text, { convo, heardName, friend, ...context }) => {
      // Their page has given it to the persona already, and said what it heard.
      if (friend) {
        friend.sent(text);
        dictation.record(text, friend.name);
        return true;
      }
      // The words name their own target; a later press may have replaced the one shown.
      if (context.typeInto) return dictation.type((typingInto = context.typeInto), text);
      // The hosted agent's conversation it was said to, though another may have been talked to since.
      if (convo !== undefined) opts.selectConvo(convo);
      const sent = opts.send(text, context);
      dictation.record(text, sent === true ? heardName || 'Sent' : 'not sent');
      return sent;
    },
    // Words for the friend's persona are not sent later either.
    keep: (context) => !context.typeInto && !context.friend,
    onChange: render,
  });
  const indicator = new TalkIndicator();
  scene.scene.add(indicator.group);

  /** The microphone the lobby uses; asks for it when there is no lobby yet. */
  async function openMic(): Promise<MediaStreamTrack> {
    if (!opts.micTrack()) await opts.ensureMic();
    const track = opts.micTrack();
    if (!track) throw new Error('No microphone. Allow it for this page in your browser, then try again.');
    if (track.readyState === 'ended') throw new Error('Your microphone was disconnected. Connect it and reload the page.');
    return track;
  }

  function cancel(why: string): void {
    talk.cancel({ kind: 'problem', text: `Stopped listening because ${why}. Nothing was sent.` });
  }

  function statusText(state: TalkState): string {
    return talkStatusText(state, { agent: listenerName(heard?.name ?? opts.targetName(), heard?.how ?? 'list', scene.inVR && opts.facing()), heldByMenu: talk.heldBy === 'menu', typingInto: typingInto?.label ?? null });
  }

  function render(state: TalkState, note?: TalkNote): void {
    if (opts.gone()) return;
    const chime = state === 'listening' ? shown !== 'listening' : shown === 'listening';
    if (chime) {
      playEarcon(opts.voice.audioContext, state === 'listening' ? 'start' : 'stop');
      // The friend hears it too, a little softer. A friend without a world, or with an older page, does not.
      opts.tellFriend(state === 'listening');
    }
    shown = state;
    indicator.note(state, note);
    // Its body is lit while the control is held.
    if (!talk.holding) heardBody = null;
    page.button.classList.toggle('listening', talk.holding);
    page.button.textContent = talk.holding ? 'Listening…' : 'Hold to talk';
    // The status strip of the screen says where the words will land.
    dictation.show(typingInto, state);
    const text = note?.kind === 'heard' ? `${typingInto ? `Typed into ${typingInto.label}` : 'You said'}: ${note.text}` : note?.kind === 'partial' ? `Hearing: ${note.text}` : note?.text;
    page.status.textContent = text ?? statusText(state);
    // In VR the strip in view has already shown what was heard: no panel of it in the room.
    if (text && note?.kind !== 'hint' && note?.kind !== 'partial' && !(scene.inVR && note?.kind === 'heard')) opts.say(text);
  }

  wireTalkControls({
    button: page.button,
    talk,
    listen: opts.listen,
    keyWorks: () => opts.on() && !scene.inVR,
    onKeyLost: () => cancel('the page lost the keyboard'),
  });
  const onHidden = (): void => {
    // In VR the page behind it may well be hidden.
    if (document.hidden && !scene.inVR) cancel('the page was hidden');
  };
  document.addEventListener('visibilitychange', onHidden);
  opts.cleanup(() => document.removeEventListener('visibilitychange', onHidden));
  page.status.textContent = statusText('idle');

  return {
    dictation,
    cancel,
    /** The talk button of a controller; `aimed` is what that hand points at as it goes down. */
    vrButton(side: string, down: boolean, aimed: ScreenHit | null): void {
      if (down) aim = aimed;
      if (!down) talk.release(`vr-${side}`);
      // Players who do not use an agent press this button too, and need not hear about it.
      else if (opts.on() || opts.friends()) void talk.press(`vr-${side}`);
    },
    /** The wrist menu's button: a press starts, the next one sends. */
    toggle: (): void => talk.toggle('menu'),
    /** Tries again what could not be written down. */
    retry: (): void => talk.retry(),
    abandon: (note: TalkNote): void => talk.abandon(note),
    /** No control is held and nothing is on its way. */
    get idle(): boolean {
      return talk.state === 'idle';
    },
    get holding(): boolean {
      return talk.holding;
    },
    /** Whether what is held now is for the friend's persona, whose body is theirs. */
    get heardTheirs(): boolean {
      return relay !== undefined && heardBody === relay.body;
    },
    /** The body that hears what is held now. */
    get heardBody(): string | null {
      return heardBody;
    },
    /** The body that is spoken to now, for the eyes: none while the words are typed somewhere. */
    get spokenTo(): string | null {
      return talk.holding && !typingInto ? heardBody : null;
    },
    /** The strip in view. */
    get group() {
      return indicator.group;
    },
    /** What the wrist menu says about talking. */
    menu(): Pick<MenuState, 'talkLabel' | 'talkStatus' | 'talking' | 'dictation'> {
      const rest = { talking: talk.holding, dictation: dictation.menu() };
      if (!opts.on() && !talk.holding && talk.state !== 'waiting' && !opts.friends()) return { ...rest, talkLabel: 'Talk', talkStatus: 'Personas are off: All settings, Personas' };
      if (talk.holding) return { ...rest, talkLabel: 'Stop and send', talkStatus: 'Listening… press again to send' };
      if (talk.state === 'waiting') return { ...rest, talkLabel: 'Talk', talkStatus: statusText('waiting') };
      return { ...rest, talkLabel: 'Talk', talkStatus: 'Press, speak, then press again' };
    },
    /** What the debug state says of talking. */
    snapshot: () => ({ state: talk.state, heldBy: talk.heldBy, indicator: indicator.group.visible, heard, heardBody, text: statusText(talk.state) }),
    /** Stops listening for good; the friend has the player's voice back. */
    stop: (): void => talk.dispose(),
    /** Frees the strip in view. */
    dispose: (): void => indicator.dispose(),
    /** Every frame: the strip in view, while it may show. */
    update(dtSec: number): void {
      if (shown === 'idle' && !indicator.group.visible) return;
      const { pos, forward } = scene.getListenerPose();
      indicator.update(scene.inVR ? statusText(shown) : null, shown, talk.level, dtSec, pos, forward);
    },
  };
}
