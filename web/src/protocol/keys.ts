/**
 * The keys that can be pressed for the player: in a text field of the room or of the friend's
 * (protocol/panel.ts), and on a shared computer. The PC helper and the bridge take any key, as Windows
 * virtual-key codes going down and up, so a new one is added here and nowhere else.
 */

export const KEY_NAMES = ['backspace', 'delete', 'enter', 'tab', 'escape', 'left', 'right', 'up', 'down', 'home', 'end', 'a', 'c', 'v', 'x', 'y', 'z'] as const;
export type KeyName = (typeof KEY_NAMES)[number];

/** One key going down and up again, with Ctrl and Shift held where asked. */
export interface KeyStroke {
  key: KeyName;
  ctrl?: boolean;
  shift?: boolean;
}

/** A key to press, or `sentence`: the last sentence before the caret is taken away. */
export type Edit = KeyStroke | 'sentence';

export const isKeyName = (v: unknown): v is KeyName => (KEY_NAMES as readonly unknown[]).includes(v);

/** Windows virtual-key codes, which the helper and the Moonlight protocol both speak. */
const VK: Readonly<Record<KeyName, number>> = {
  backspace: 0x08, tab: 0x09, enter: 0x0d, escape: 0x1b, end: 0x23, home: 0x24,
  left: 0x25, up: 0x26, right: 0x27, down: 0x28, delete: 0x2e,
  a: 0x41, c: 0x43, v: 0x56, x: 0x58, y: 0x59, z: 0x5a,
};
const VK_SHIFT = 0x10;
const VK_CONTROL = 0x11;

export interface KeyEvent {
  vk: number;
  down: boolean;
}

/** `stroke` as a computer is told of it: the key down and up, inside whatever is held with it. */
export function keyEvents({ key, ctrl, shift }: KeyStroke): KeyEvent[] {
  const keys = [...(ctrl ? [VK_CONTROL] : []), ...(shift ? [VK_SHIFT] : []), VK[key]];
  return [...keys.map((vk) => ({ vk, down: true })), ...[...keys].reverse().map((vk) => ({ vk, down: false }))];
}
