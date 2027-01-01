import { describe, expect, it } from 'vitest';
import type { FromHelperOf } from '../screen/helperMessages.ts';
import { createOwnGames } from './ownGames.ts';
import { FIRST_PROGRAM_ID } from './library.ts';

const PROGRAM = FIRST_PROGRAM_ID + 7;
const library = (over: Partial<FromHelperOf<'library'>> = {}): FromHelperOf<'library'> => ({
  t: 'library',
  steam: true,
  games: [{ id: 620980, name: 'Beat Saber' }, { id: 546560, name: 'Half-Life: Alyx' }],
  programs: [],
  problem: '',
  hidden: 1,
  ...over,
});

function setup(kept: Record<string, string> = {}, handed?: Parameters<typeof createOwnGames>[1]) {
  const values = new Map(Object.entries(kept));
  const own = createOwnGames({ read: (key) => values.get(key) ?? '', write: (key, value) => void values.set(key, value) }, handed);
  return { own, values };
}
const ids = (games: ReadonlyArray<{ appId: number }> | null) => games?.map((g) => g.appId);

describe('the games of this PC', () => {
  it('are held back until the player has answered for each', () => {
    const { own } = setup();
    own.switchOn();
    expect(own.takeLibrary(library())).toBe(true);
    own.offer();
    expect(own.offered).toEqual([]);
    expect(own.undecided).toBe(2);
    own.remember([[620980, true], [546560, false]]);
    own.offer();
    expect(ids(own.offered)).toEqual([620980]);
    expect(own.undecided).toBe(0);
  });

  it('are offered again on the next visit as they were answered for', () => {
    const first = setup();
    first.own.switchOn();
    first.own.remember([[620980, true]]);
    const { own } = setup(Object.fromEntries(first.values));
    expect(own.wanted).toBe(true);
    own.takeLibrary(library());
    own.offer();
    expect(ids(own.offered)).toEqual([620980]);
  });

  it('leave out everything of Steam when it is not known what is hidden there', () => {
    const { own } = setup();
    expect(own.takeLibrary(library({ problem: 'hidden' }))).toBe(false);
    expect(own).toMatchObject({ candidates: null, offered: null, problem: 'Could not check your hidden games' });
    // Programs the player picked by hand are still theirs to offer.
    expect(own.takeLibrary(library({ problem: 'hidden', programs: [{ id: PROGRAM, name: 'Emulator' }] }))).toBe(true);
    expect(ids(own.candidates)).toEqual([PROGRAM]);
  });

  it('take a program that was just added as a yes', () => {
    const { own } = setup();
    own.takeLibrary(library());
    expect(own.takePrograms({ t: 'programs', programs: [{ id: PROGRAM, name: 'Emulator' }], added: PROGRAM, message: '' })?.name).toBe('Emulator');
    own.offer();
    expect(ids(own.offered)).toEqual([PROGRAM]);
    expect(own.takePrograms({ t: 'programs', programs: [], added: 0, message: '' })).toBeUndefined();
  });

  it('are gone from the friend’s side when the shelf is switched off', () => {
    const { own, values } = setup({ 'vr-lobby.gameShelf': '1', 'vr-lobby.gameShelfChoices2': '{"620980":true}' });
    own.takeLibrary(library());
    own.offer();
    own.switchOff();
    expect(own).toMatchObject({ wanted: false, offered: null, candidates: null });
    expect(values.get('vr-lobby.gameShelf')).toBe('0');
  });

  it('are taken over from the build before, but only where the player has answered here', () => {
    const handed = { wanted: true, local: [{ appId: 620980, name: 'Beat Saber' }] };
    expect(setup({}, handed).own.offered).toBeNull();
    expect(ids(setup({ 'vr-lobby.gameShelfChoices2': '{"620980":true}' }, handed).own.offered)).toEqual([620980]);
  });
});
