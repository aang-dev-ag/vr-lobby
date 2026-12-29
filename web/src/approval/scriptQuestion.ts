/**
 * The question about a script that is not sandboxed and did not come from this computer
 * (docs/BRIDGE-EXTENSIONS.md, "Which scripts run"): the player's own bridge asks, and only a press on one
 * of this window's two buttons answers.
 *
 * It is part of the page. What it says is worded here from a few plain facts of the bridge; no extension,
 * pack, script or agent has a say in it. Its window is in a set of its own, which no window op of an agent
 * reaches, with the frame only such a set can have, drawn over everything else and asked first by the
 * pointer. The function that sends the answer is not exported and is called from the two buttons alone,
 * which the player's ray, pinch or mouse presses: rule scripts run in a worker without the page, agents'
 * panels and windows are data that this page draws, and neither has a way to it.
 */
import * as THREE from 'three';
import { Button, Divider, Text, Title, Window, type UiContent } from '../ui/elements.ts';
import { UiWindows } from '../ui/windows.ts';
import type { ScriptAnswer, ScriptPrompt } from '../world/bridgeV2.ts';

/** The buttons work only after this long, so that a press that was on its way does nothing. */
export const ARM_MS = 1200;
const ID = 'script';
const HASH = /^[0-9a-f]{64}$/;
const QUESTION_ID = /^[0-9a-f]{32}$/;

export interface ScriptQuestionOptions {
  scene: THREE.Scene;
  head: () => { pos: THREE.Vector3; forward: THREE.Vector3 };
  /** To the own bridge; false when it is not connected or does not know the question. */
  send: (answer: ScriptAnswer) => boolean;
  /** Words for this player: a caption, also in VR. */
  say: (text: string) => void;
  now?: () => number;
}

/** Whether a character is one that is drawn: no control, no invisible mark, nothing that turns text around. */
function drawn(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return false;
  if (code >= 0x200b && code <= 0x200f) return false;
  if (code >= 0x2028 && code <= 0x202e) return false;
  return !(code >= 0x2066 && code <= 0x2069);
}

/** One line of the bridge's, as plain text of a bounded length. */
function plain(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return [...value]
    .map((char) => (drawn(char) ? char : ' '))
    .join('')
    .trim()
    .slice(0, max);
}

/** What the bridge asked, checked: a question that is not whole is not shown. */
export function readScriptPrompt(value: unknown): ScriptPrompt | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== 'string' || !QUESTION_ID.test(v.id) || typeof v.hash !== 'string' || !HASH.test(v.hash)) return null;
  const name = plain(v.name, 160);
  const extension = plain(v.extension, 80);
  const origin = plain(v.origin, 160);
  const runtime = plain(v.runtime, 40);
  if (!name || !extension || !origin || !runtime || runtime !== v.runtime) return null;
  const waiting = typeof v.waiting === 'number' && Number.isFinite(v.waiting) ? Math.max(0, Math.min(99, Math.floor(v.waiting))) : 0;
  return { id: v.id, name, extension, origin, runtime, hash: v.hash, waiting };
}

/** The first eight characters of the hash, as the bridge names them too (`scripts blocked`). */
export const fingerprint = (hash: string): string => `${hash.slice(0, 4)} ${hash.slice(4, 8)}`;

/** The window. `answer` is absent while the buttons are not yet armed. */
export function scriptQuestionWindow(prompt: ScriptPrompt, answer?: (run: boolean) => void): UiContent {
  const press = (run: boolean): (() => void) | undefined => (answer ? () => answer(run) : undefined);
  return Window('Your approval', [
    Title('Let this script run on your computer?', 'warn'),
    Text(`Script: ${prompt.name}`),
    Text(`Extension: ${prompt.extension}`),
    Text(`It came from: ${prompt.origin}`),
    Text(`Fingerprint: ${fingerprint(prompt.hash)} (${prompt.runtime})`),
    Text('It is NOT sandboxed. It can do on this computer whatever your lobby bridge can do: read and change your files, start programs, use the network and your accounts.', 'warn'),
    Button('Do not run it', press(false), 'primary'),
    Button('Run it', press(true), 'danger'),
    Divider(),
    Text('Run it only if you know what it does and trust whoever it came from. Only you can answer; close this window to decide later.', 'muted'),
    ...(prompt.waiting > 0 ? [Text(prompt.waiting === 1 ? 'One more script waits after this one.' : `${prompt.waiting} more scripts wait after this one.`, 'muted')] : []),
  ]);
}

export function createScriptQuestion(opts: ScriptQuestionOptions) {
  const now = opts.now ?? (() => performance.now());
  /** A set of its own: no agent's window op reaches it, and it takes the pointer first. */
  const windows = new UiWindows(undefined, undefined, { frame: 'approval' });
  opts.scene.add(windows.group);

  let prompt: ScriptPrompt | null = null;
  let armedAt = Infinity;
  /** Another question of the player's own is up (a persona's): this one waits its turn. */
  let held = false;
  /** The question the player closed to decide later: not shown again on this connection. */
  let later: string | null = null;

  const headNow = () => {
    const { pos, forward } = opts.head();
    return { head: pos, forward };
  };

  const visible = (): boolean => prompt !== null && !held && prompt.id !== later;

  const render = (fresh = false): void => {
    if (!prompt || !visible()) return void windows.close(ID);
    const shown = prompt;
    const armed = now() >= armedAt;
    windows.show(ID, scriptQuestionWindow(shown, armed ? (run) => answer(shown, run) : undefined), {
      ...headNow(),
      ...(fresh ? { place: 'front' as const } : {}),
      onClose: () => {
        if (prompt?.id === shown.id) later = shown.id;
      },
    });
  };

  /** From a press on one of the two buttons, and from nowhere else. */
  const answer = (to: ScriptPrompt, run: boolean): void => {
    if (prompt?.id !== to.id || !visible()) return;
    // A no does no harm, but the buttons are not there before they are armed anyway.
    if (now() < armedAt) return;
    prompt = null;
    windows.close(ID);
    opts.send({ id: to.id, hash: to.hash, runtime: to.runtime, run });
  };

  /** Puts the question up as new: where the player looks, with buttons that arm in a moment. */
  const raise = (): void => {
    armedAt = now() + ARM_MS;
    render(true);
  };

  return {
    /** The window, which the scene points at before anything else (scene/panelStack.ts). */
    question: windows,
    /** What an agent's picture of the room leaves out. */
    group: windows.group,
    /** Whether the question is on screen. */
    asking: visible,
    /** `script.prompt` of the bridge: a question, or none. */
    prompt(value: unknown): void {
      const next = readScriptPrompt(value);
      const fresh = next !== null && next.id !== prompt?.id;
      const before = prompt;
      prompt = next;
      if (!next) return void windows.close(ID);
      if (fresh) {
        if (visible()) {
          opts.say('Your approval is asked: a script that is not sandboxed wants to run.');
          raise();
        } else render();
        return;
      }
      // The same question again: made again only if it says something new, as that drops a press under way.
      if (before && before.waiting !== next.waiting) render();
    },
    /** Another question of the player's own came up, or went: one is asked at a time. */
    hold(on: boolean): void {
      if (held === on) return;
      held = on;
      if (visible()) raise();
      else windows.close(ID);
    },
    /** The bridge is gone, and its question with it. */
    gone(): void {
      prompt = null;
      later = null;
      windows.close(ID);
    },
    update(): void {
      if (!prompt || !windows.has(ID)) return;
      // The buttons arm: the window is made again once. Every making drops a press that is under way.
      if (Number.isFinite(armedAt) && now() >= armedAt) {
        armedAt = -Infinity;
        render();
      }
      windows.update(opts.head().pos);
    },
    dispose(): void {
      windows.dispose();
    },
  };
}
export type ScriptQuestion = ReturnType<typeof createScriptQuestion>;
