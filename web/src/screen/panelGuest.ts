/**
 * Using each other's panels (protocol/README.md, `panel_input`). Whatever panel a player is shown they use as its
 * owner does: they press it on the picture they are shown and type or talk into its fields, and all of it
 * runs on the owner's page, which asks of every message whether the panel is still shared.
 *
 * Both halves are here: what the friend does to our panels, and what we do to theirs. Desktop screens and pages
 * pulled off the wrist menu (the player's own settings) are never `usable`, so none of this reaches them.
 */
import type { Keys, TextTarget } from '../audio/dictation.ts';
import type { FieldInput } from '../persona/field.ts';
import type { Edit } from '../protocol/keys.ts';
import type { ControlMessage } from '../protocol/controlMessages.ts';
import { isPointerInput, PANEL_TEXT_MAX, type PanelInput } from '../protocol/panel.ts';
import type { LobbyScene, ScreenHit } from '../scene/lobbyScene.ts';
import type { SharedElements } from '../ui/share.ts';
import type { FriendScreen } from '../net/screenChannel.ts';
import { roomClipboard } from '../quick/editKeys.ts';

export interface PanelGuestOptions {
  peerId: () => number;
  remoteName: () => string;
  send: (msg: ControlMessage) => void;
  /** Our panels that the friend is shown. */
  shared: Pick<SharedElements, 'guest' | 'usable'>;
  /** The one text field behind our panels; null until there is one. */
  field: () => Pick<FieldInput, 'guestLabel' | 'edit'> | null;
  scene: () => Pick<LobbyScene, 'screens' | 'inVR'>;
  say: (text: string) => void;
  now?: () => number;
}

/** A drag is told of at most this often. */
const MOVE_MS = 33;
const DOM_FIELDS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

export function createPanelGuest(opts: PanelGuestOptions) {
  const now = opts.now ?? (() => performance.now());

  // --- What the friend does to ours.

  /** The panel whose field they hold, and what they were last told of it. */
  let theirPanel: string | null = null;
  let told: string | null = null;

  const theirField = (): string | null => opts.field()?.guestLabel() ?? null;

  function tellEdit(): void {
    const label = theirField();
    if (label === null) theirPanel = null;
    const state = label === null || theirPanel === null ? null : `${theirPanel} ${label}`;
    if (state === told) return;
    told = state;
    opts.send({ type: 'panel_edit', peer_id: opts.peerId(), ...(state === null ? {} : { screen_id: theirPanel!, label: label!.slice(0, 128), keys: true }) });
  }

  function theyDo(screen: string, input: PanelInput): void {
    if (isPointerInput(input)) {
      const held = theirField();
      opts.shared.guest(screen, input);
      // A field that was just opened is on the panel they pressed.
      if (theirField() !== null && (held === null || theirField() !== held)) theirPanel = screen;
    } else if (screen === theirPanel && opts.shared.usable(screen)) {
      opts.field()?.edit(input);
    }
    tellEdit();
  }

  // --- What we do to theirs.

  const usable = new Set<string>();
  /** The panel of theirs our button is down on. */
  let down: string | null = null;
  let movedAt = -Infinity;
  /** How often we pressed a panel of theirs. */
  let presses = 0;
  /** The field of theirs we hold. */
  let edit: { screen: string; label: string; target: TextTarget } | null = null;

  const send = (screen: string, input: PanelInput): void => opts.send({ type: 'panel_input', peer_id: opts.peerId(), screen_id: screen, input });
  const theirs = (hit: ScreenHit): boolean => hit.screen === 'remote' && usable.has(hit.id);

  /** Keys into their field. It cannot be read from here, so nothing is known of what is before the caret. */
  function theirKeys(screen: string, target: () => TextTarget): Keys {
    const refuses = (edit: Edit): string | null => {
      if (!target().alive()) return 'Their field is closed';
      if (edit !== 'sentence' && edit.ctrl && (edit.key === 'c' || edit.key === 'x')) return 'Their text cannot be copied from here';
      return null;
    };
    return {
      before: () => '',
      refuses,
      press(edit) {
        if (refuses(edit) !== null) return false;
        if (edit === 'sentence') send(screen, { kind: 'sentence' });
        // Our clipboard, sent as words: their page takes no paste key.
        else if (edit.ctrl && edit.key === 'v') return roomClipboard.read() !== '' && target().insert(roomClipboard.read());
        else send(screen, { kind: 'key', ...edit });
        return true;
      },
    };
  }

  function target(screen: string, label: string, keys: boolean): TextTarget {
    let typed = 0;
    const self: TextTarget = {
      ...(keys ? { keys: theirKeys(screen, () => self) } : {}),
      get presses() {
        return presses;
      },
      label: `${opts.remoteName()}'s panel: ${label}`,
      alive: () => edit?.target === self,
      insert(text) {
        if (!self.alive() || text === '') return false;
        send(screen, { kind: 'insert', text: text.slice(0, PANEL_TEXT_MAX) });
        typed++;
        return true;
      },
      undo() {
        if (!self.alive() || typed === 0) return false;
        typed--;
        send(screen, { kind: 'undo' });
        return true;
      },
      clear() {
        if (!self.alive()) return false;
        send(screen, { kind: 'clear' });
        return true;
      },
      get canUndo() {
        return typed > 0;
      },
      touched() {},
    };
    return self;
  }

  /** On a flat screen our keys go to the field we hold, unless a field of this page has the caret. */
  function onKey(ev: KeyboardEvent): void {
    if (!edit || opts.scene().inVR || ev.ctrlKey || ev.metaKey || DOM_FIELDS.has((ev.target as Element | null)?.tagName ?? '')) return;
    if (ev.key === 'Enter' || ev.key === 'Escape') send(edit.screen, { kind: 'done' });
    else if (ev.key === 'Backspace') send(edit.screen, { kind: 'erase' });
    else if (ev.key.length === 1 || Array.from(ev.key).length === 1) send(edit.screen, { kind: 'type', text: ev.key });
    else return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
  }
  const keys = typeof window === 'undefined' ? null : window;
  keys?.addEventListener('keydown', onKey, true);

  function reset(): void {
    usable.clear();
    opts.scene().screens.usable.clear();
    down = null;
    edit = null;
    told = null;
  }

  return {
    /** A `panel_input` or `panel_edit` of the friend's; false for any other message. */
    receive(msg: ControlMessage): boolean {
      if (msg.type === 'panel_input') {
        if (msg.peer_id !== opts.peerId()) theyDo(msg.screen_id, msg.input);
        return true;
      }
      if (msg.type !== 'panel_edit') return false;
      if (msg.peer_id === opts.peerId()) return true;
      const { screen_id: screen, label } = msg;
      if (screen === undefined || label === undefined || !usable.has(screen)) edit = null;
      else if (edit?.screen !== screen || !edit.target.label.endsWith(`: ${label}`)) {
        edit = { screen, label, target: target(screen, label, msg.keys === true) };
        opts.say(`Typing into ${edit.target.label}. ${opts.scene().inVR ? 'Hold the talk button and speak.' : 'Type, or hold to talk.'}`);
      }
      return true;
    },

    /** The friend's screens changed. */
    show(list: readonly FriendScreen[]): void {
      const scene = opts.scene();
      const name = opts.remoteName();
      scene.screens.set('remote', list.map((s) => ({ id: s.id, stream: s.stream, label: `${name}'s ${s.label}`, placement: s.placement, turns: s.turns })));
      usable.clear();
      scene.screens.usable.clear();
      for (const s of list) {
        if (s.usable) {
          usable.add(s.id);
          scene.screens.usable.add(s.id);
        }
        scene.screens.get('remote', s.id)?.setControlHint(s.usable ? `Shared by ${name}: press it, type and talk into it` : `View only — ${name}'s screen (you can point, not click)`);
      }
      if (edit && !usable.has(edit.screen)) edit = null;
      if (down !== null && !usable.has(down)) down = null;
    },

    /** Our pointer, trigger and stick on a screen. */
    pointer(hit: ScreenHit | null): void {
      if (down === null || !hit || !theirs(hit) || hit.id !== down || now() - movedAt < MOVE_MS) return;
      movedAt = now();
      send(down, { kind: 'move', u: hit.u, v: hit.v });
    },
    button(hit: ScreenHit, pressed: boolean): void {
      if (!theirs(hit)) return;
      down = pressed ? hit.id : null;
      if (pressed) presses++;
      send(hit.id, { kind: pressed ? 'down' : 'up', u: hit.u, v: hit.v });
    },
    scroll(hit: ScreenHit, dy: number): void {
      if (theirs(hit)) send(hit.id, { kind: 'scroll', u: hit.u, v: hit.v, dy });
    },

    /** The field of theirs that what we say is typed into. */
    target: (): TextTarget | null => edit?.target ?? null,

    /** Once a frame: ends their hold on a panel that is no longer shared, and tells them of their field. */
    update(): void {
      if (theirPanel !== null && !opts.shared.usable(theirPanel)) opts.field()?.edit({ kind: 'done' });
      if (theirPanel !== null || told !== null) tellEdit();
    },

    /** The friend is gone. */
    peerLeft(): void {
      opts.field()?.edit({ kind: 'done' });
      theirPanel = null;
      reset();
    },
    dispose(): void {
      keys?.removeEventListener('keydown', onKey, true);
    },
  };
}
export type PanelGuest = ReturnType<typeof createPanelGuest>;
