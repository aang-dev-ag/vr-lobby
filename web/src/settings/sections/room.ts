/** Room: who the two are, how the place looks, and what of one's own the other gets. */
import { BACKDROPS } from '../../scene/backdrops.ts';
import { SHARED_KINDS, setShares, shares, type SharedKind } from '../../store/sharing.ts';
import type { Setting } from '../registry.ts';

export interface RoomAccess {
  /** The page's own control of this id, pressed or filled in as the player would. */
  el: (id: string) => HTMLElement;
  background: () => string;
  thumbnails: ReadonlyMap<string, HTMLCanvasElement>;
  setBackground: (id: string) => void;
  fireworks: () => boolean;
  setFireworks: (on: boolean) => void;
  /** Opens the ideas repository; null without a bridge that reads it. */
  ideas: () => (() => void) | null;
  inVR: () => boolean;
}

/** Fills a field of the page as typing into it does. */
export function fill(el: HTMLElement, value: string): void {
  (el as HTMLInputElement).value = value;
  el.dispatchEvent(new Event('change'));
}

const value = (el: HTMLElement): string => (el as HTMLInputElement).value;
const usable = (el: HTMLElement): boolean => !(el as HTMLButtonElement).disabled;

const SHARED: Readonly<Record<SharedKind, readonly [label: string, keywords: string]>> = {
  room: ['Share room objects', 'sync things builds built same copy'],
  placement: ['Share where things are placed', 'sync layout positions placement arrangement stand same copy'],
  persona: ['Share your persona list', 'sync AI agents characters same copy'],
  plugin: ['Share your plugins', 'sync addons mods extensions rooms same copy'],
};

export function roomSettings(page: RoomAccess): Setting[] {
  const at = (key: string, group: string, label: string, keywords: string, help?: string) => ({ key, section: 'room' as const, group, label, keywords, ...(help ? { help } : {}) });
  const ideas = page.ideas();
  return [
    { ...at('profile.name', 'You', 'Your name', 'nickname username rename profile called call me who', 'What your friend and personas call you'), kind: 'text', max: 32, get: () => value(page.el('display-name')), set: (name) => fill(page.el('display-name'), name) },
    // There is a link to copy once there is a lobby.
    ...(usable(page.el('btn-copy-invite'))
      ? [{ ...at('room.invite', 'You', 'Copy invite link', 'lobby join send address friend come url code', 'Send it to your friend: it opens this room'), kind: 'action' as const, button: () => 'Copy', run: () => page.el('btn-copy-invite').click() }]
      : []),
    {
      ...at('room.background', 'Look', 'Room background', 'scenery scene sky space wallpaper environment theme picture world backdrop look', 'Changes for both of you'),
      kind: 'choice',
      options: () => BACKDROPS.map((b) => ({ value: b.id, name: b.name, look: { swatch: b.swatch, picture: page.thumbnails.get(b.id) } })),
      get: page.background,
      set: page.setBackground,
    },
    { ...at('room.fireworks', 'Look', 'Fireworks show', 'firework new year eve celebrate celebration party rockets sky show finale midnight happy', 'Five minutes in the sky ahead, for both of you'), kind: 'toggle', get: page.fireworks, set: page.setFireworks },
    { ...at('room.plugins', 'Plugins', 'Plugins', 'addon add-on mod extension extra new rooms places install url tv', 'New places for your lobby, from a web address'), kind: 'action', button: () => 'Open', run: () => page.el('btn-plugins').click() },
    { ...at('room.files', 'Shared with your friend', 'Share a file', 'send files picture document video music upload download transfer give drop attach', 'Your friend is asked whether to download it'), kind: 'action', button: () => 'Open', run: () => page.el('btn-files').click() },
    ...SHARED_KINDS.map(
      (kind): Setting => ({
        ...at(`share.${kind}`, 'Shared with your friend', SHARED[kind][0], SHARED[kind][1], 'Combined with their copy when you meet'),
        kind: 'toggle',
        get: () => shares(kind),
        set: (on) => {
          setShares(kind, on);
          (page.el(`share-${kind}`) as HTMLInputElement).checked = on;
        },
      }),
    ),
    ...(ideas ? [{ ...at('room.ideas', 'Ideas', 'Ideas for the room', 'notes suggestions backlog list read', 'Read them together'), kind: 'action' as const, button: () => 'Open', run: ideas }] : []),
    ...(page.inVR() ? [{ ...at('room.leave_vr', 'Leaving', 'Leave VR', 'exit quit out stop end close headset done desktop', 'Back to the page on your screen'), kind: 'action' as const, twice: true as const, button: () => 'Leave', run: () => page.el('btn-enter-vr').click() }] : []),
  ];
}
