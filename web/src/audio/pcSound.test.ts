import { describe, expect, it, vi } from 'vitest';
import {
  CUT_MAX_MS,
  pcSoundReport,
  pcSoundTrouble,
  type PcSoundState,
  CAPTURE_MS,
  DUCK_DOWN_S,
  DUCK_UP_S,
  echoDuck,
  echoTailMs,
  fade,
  holdsPcSound,
  PcSoundTurn,
  pcSoundLine,
  TAIL_MAX_MS,
  TAIL_MIN_MS,
  TAIL_MS,
  type AtStore,
} from './pcSound.ts';

/** A tab's memory, which a reload keeps. */
const memory = (): AtStore & { at: number } => {
  const store = { at: 0, read: () => store.at, write: (at: number) => void (store.at = at) };
  return store;
};

/** Two pages that tell each other every change, as the `screens` message does. */
function pair() {
  const stores = { host: memory(), guest: memory() };
  const pages = { host: new PcSoundTurn(stores.host), guest: new PcSoundTurn(stores.guest) };
  const tell = (): void => {
    pages.guest.hear(pages.host.claim);
    pages.host.hear(pages.guest.claim);
  };
  const holder = (): string => {
    const [host, guest] = [pages.host.holds(true), pages.guest.holds(false)];
    // Never both, once each has heard the other.
    expect(host && guest).toBe(false);
    return host ? 'host' : guest ? 'guest' : 'none';
  };
  return { ...pages, stores, tell, holder };
}

describe('whose PC is heard in the room', () => {
  it('is the one that wants it, when only one does', () => {
    const t = pair();
    t.tell();
    expect(t.holder()).toBe('none');
    t.guest.setWant(true);
    t.tell();
    expect(t.holder()).toBe('guest');
    expect(t.host.of(true, true)).toBe('theirs');
    expect(t.guest.of(false, false)).toBe('mine');
  });

  it('is both, only when each page says its sound has nothing of the lobby in it', () => {
    const t = pair();
    t.host.setWant(true, true);
    t.guest.setWant(true);
    t.tell();
    // One is a capture of all its PC plays: one at a time, on both pages alike.
    expect([t.host.both, t.guest.both]).toEqual([false, false]);
    expect(t.holder()).toBe('host');
    t.guest.setWant(true, true);
    t.tell();
    expect([t.host.both, t.guest.both]).toEqual([true, true]);
    expect([t.host.of(true, false), t.guest.of(false, false)]).toEqual(['both', 'both']);
    // One stops sharing: the other is heard, and no longer both.
    t.guest.setWant(false);
    t.tell();
    expect([t.host.both, t.guest.both]).toEqual([false, false]);
    expect(t.host.of(true, false)).toBe('mine');
    expect(t.guest.claim.clean).toBeUndefined();
  });

  it('is the host’s when both turn it on at once, on both pages alike', () => {
    const t = pair();
    for (const page of [t.host, t.guest]) {
      page.setWant(true);
      page.take();
    }
    // Before either has heard the other, each takes itself for the one: each sends and plays none of the other's.
    expect([t.host.holds(true), t.guest.holds(false)]).toEqual([true, true]);
    t.tell();
    expect(t.holder()).toBe('host');
    expect(t.guest.of(false, true)).toBe('theirs');
  });

  it('goes to the one who chose last, however often, and back when that one leaves it', () => {
    const t = pair();
    t.host.setWant(true);
    t.host.take();
    t.tell();
    expect(t.holder()).toBe('host');
    t.guest.setWant(true);
    t.tell();
    // Wanting it is not taking it: the one who is heard stays.
    expect(t.holder()).toBe('host');
    t.guest.take();
    t.tell();
    expect(t.holder()).toBe('guest');
    t.host.take();
    t.tell();
    expect(t.holder()).toBe('host');
    t.guest.take();
    t.tell();
    expect(t.holder()).toBe('guest');
    // The guest turns its sound off, or closes its screen: the host's is heard again, without a press.
    t.guest.setWant(false);
    t.tell();
    expect(t.holder()).toBe('host');
    // And the guest's when it comes back, since it chose last.
    t.guest.setWant(true);
    t.tell();
    expect(t.holder()).toBe('guest');
  });

  it('is this page’s when the friend leaves, and agreed again when they are back', () => {
    const t = pair();
    for (const page of [t.host, t.guest]) page.setWant(true);
    t.guest.take();
    t.tell();
    expect(t.holder()).toBe('guest');
    t.host.hear(null);
    expect(t.host.holds(true)).toBe(true);
    expect(t.host.friendAgrees).toBe(false);
    t.tell();
    expect(t.holder()).toBe('guest');
  });

  it('is the same after a reload or a live update of either page', () => {
    const t = pair();
    for (const page of [t.host, t.guest]) page.setWant(true);
    t.guest.take();
    t.tell();
    // A new page in the same tab, whose screens come back a moment later.
    const again = new PcSoundTurn(t.stores.guest);
    t.host.hear(again.claim);
    expect(t.host.holds(true)).toBe(true);
    again.hear(t.host.claim);
    again.setWant(true);
    t.host.hear(again.claim);
    expect([t.host.holds(true), again.holds(false)]).toEqual([false, true]);
    // The host's page anew: it does not take the sound back by starting.
    const host = new PcSoundTurn(t.stores.host);
    host.setWant(true);
    host.hear(again.claim);
    again.hear(host.claim);
    expect([host.holds(true), again.holds(false)]).toEqual([false, true]);
  });

  it('never lets a page both send and play, with an older page that says nothing on the other side', () => {
    const page = new PcSoundTurn(memory());
    // The older page sends its PC's sound and says nothing. This page does not share: it plays theirs.
    expect(page.holds(false)).toBe(false);
    expect(page.of(false, true)).toBe('theirs');
    // It shares with sound: it sends, and from then plays none of theirs.
    page.setWant(true);
    expect(page.holds(false)).toBe(true);
    expect(page.of(false, true)).toBe('mine');
    expect(page.friendAgrees).toBe(false);
    page.setWant(false);
    expect(page.of(false, false)).toBe('none');
  });

  it('is decided by the two claims alone', () => {
    expect(holdsPcSound({ want: false, at: 9 }, { want: true, at: 0 }, true)).toBe(false);
    expect(holdsPcSound({ want: true, at: 0 }, null, false)).toBe(true);
    expect(holdsPcSound({ want: true, at: 0 }, { want: false, at: 9 }, false)).toBe(true);
    expect(holdsPcSound({ want: true, at: 2 }, { want: true, at: 1 }, false)).toBe(true);
    expect(holdsPcSound({ want: true, at: 1 }, { want: true, at: 2 }, true)).toBe(false);
    expect(holdsPcSound({ want: true, at: 2 }, { want: true, at: 2 }, true)).toBe(true);
    expect(holdsPcSound({ want: true, at: 2 }, { want: true, at: 2 }, false)).toBe(false);
  });

  it('is said in one line, with how to take it', () => {
    expect(pcSoundLine('mine', true)).toEqual({ line: 'Your PC’s sound is live: your friend hears it.', take: false });
    expect(pcSoundLine('theirs', true)).toEqual({ line: 'Your friend’s PC sound is live. Yours waits: press Take.', take: true });
    expect(pcSoundLine('theirs', false)).toEqual({ line: 'Your friend’s PC sound is live.', take: false });
    expect(pcSoundLine('theirs', false, 'your voice').line).toBe('Your friend’s PC sound is live, and quieter while your voice is heard.');
    expect(pcSoundLine('none', true).take).toBe(false);
    expect(pcSoundLine('both', true)).toEqual({ line: 'Both PCs are heard at once: your friend hears yours, and you hear theirs.', take: false });
    expect(pcSoundLine('both', true, null, 'quiet').line).toBe('Both PCs are heard at once, but nothing sounds from yours now.');
  });
});

describe('why a PC’s sound is or is not heard', () => {
  const state = (over: Partial<PcSoundState> = {}): PcSoundState => ({
    of: 'mine',
    ours: 'sent',
    sentForMs: 60_000,
    sentQuietMs: 0,
    sentFlows: true,
    sentCut: false,
    friendAgrees: true,
    friendHeard: true,
    theirs: 'none',
    gotQuietMs: 0,
    gotFlows: null,
    low: null,
    spent: false,
    build: 'new1',
    friendBuild: 'new1',
    ...over,
  });

  it('says of the one who sends: that it is sent, sounds, is carried, and heard over there', () => {
    expect(pcSoundReport(state())).toEqual([
      'Your PC is the one heard in the room.',
      'Your PC’s sound is sent to your friend, and it sounds now. The connection carries it.',
      'Your friend’s page says it arrives there and sounds.',
      'No sound of your friend’s PC arrives here.',
      'This page is build new1; your friend’s is build new1.',
    ]);
    expect(pcSoundTrouble(state())).toBeUndefined();
  });

  it('says when the capture is silent, when nothing is carried, and when the friend’s page hears nothing', () => {
    const quiet = pcSoundReport(state({ sentQuietMs: 12_400, friendHeard: false }));
    expect(quiet[1]).toBe('Your PC’s sound is sent to your friend, and it has been silent for 12 s. The connection carries it.');
    expect(quiet[2]).toMatch(/^Silent means that nothing plays on your PC/);
    expect(quiet[3]).toBe('Your friend’s page says that nothing of it sounds there.');
    expect(pcSoundTrouble(state({ sentQuietMs: 12_400 }))).toBe('quiet');
    expect(pcSoundReport(state({ sentFlows: false }))[1]).toMatch(/The connection carries none of it\.$/);
    // Ours sounds here and not there. Not said in the first moments, before their page can know.
    expect(pcSoundTrouble(state({ friendHeard: false }))).toBe('unheard');
    expect(pcSoundTrouble(state({ friendHeard: false, sentForMs: 500 }))).toBeUndefined();
    expect(pcSoundLine('mine', true, null, 'unheard').line).toBe('Your PC is the one heard, but your friend’s page says nothing of it sounds there.');
    expect(pcSoundLine('mine', true, null, 'quiet').line).toBe('Your PC is the one heard, but nothing sounds from it now.');
  });

  it('says of an older page on the other side that it is cut while somebody talks, and that its build is not known', () => {
    const lines = pcSoundReport(state({ friendAgrees: false, friendHeard: undefined, friendBuild: undefined, sentCut: true }));
    expect(lines[2]).toBe('Your friend’s page does not say whose PC is heard (an older build, or it has not answered), so yours is cut while somebody talks, as it is now.');
    expect(lines.at(-1)).toBe('This page is build new1; your friend’s page does not say its build: it is older, or not connected.');
  });

  it('says of the one who receives: that it arrives, how loud it is played, and what turns it down', () => {
    const theirs = (over: Partial<PcSoundState> = {}) => state({ of: 'theirs', ours: 'waits', theirs: 'played', gotFlows: true, friendHeard: undefined, ...over });
    expect(pcSoundReport(theirs()).slice(0, 4)).toEqual([
      'Your friend’s PC is the one heard in the room.',
      'Your PC’s sound is not sent, because your friend’s is the one heard: “Make your PC the one heard” changes that.',
      'Your friend’s PC sound arrives here, and it sounds now. The connection carries it.',
      'It plays as loud as it is.',
    ]);
    expect(pcSoundReport(theirs({ low: 'your voice' }))[3]).toBe('It is turned down now, while your voice is heard.');
    expect(pcSoundReport(theirs({ spent: true }))[3]).toMatch(/over 10 s without a break/);
    expect(pcSoundReport(theirs({ gotQuietMs: 5000, gotFlows: false }))[2]).toBe('Your friend’s PC sound arrives here, and it has been silent for 5 s. The connection carries none of it.');
    expect(pcSoundTrouble(theirs({ gotQuietMs: 5000 }))).toBe('quiet');
    expect(pcSoundLine('theirs', false, null, 'quiet').line).toBe('Your friend’s PC is the one heard, but nothing sounds from it now.');
    // Their page says it shares its PC's sound, and no track of it is here.
    expect(pcSoundReport(theirs({ ours: 'none', theirs: 'said' })).slice(1, 3)).toEqual([
      'This page has no sound of your PC to send: no screen of your PC that has sound is shown to your friend.',
      'Your friend’s page says it shares its PC’s sound, but none arrives here.',
    ]);
    expect(pcSoundTrouble(theirs({ theirs: 'said' }))).toBe('missing');
    expect(pcSoundLine('theirs', true, null, 'missing')).toEqual({ line: 'Your friend’s PC is the one heard, but no sound of it arrives here. Yours waits: press Take.', take: true });
    expect(pcSoundReport(state({ theirs: 'unplayed' }))[3]).toBe('Your friend’s PC sound arrives here and is not played, because yours is the one heard.');
    expect(pcSoundReport(state({ of: 'none', ours: 'none' }))[0]).toBe('No PC’s sound is in the room.');
  });
});

describe('what would be heard twice', () => {
  it('is turned down for ten seconds at most, and again only after the room has been quiet', () => {
    const duck = echoDuck();
    let at = 0;
    // Something sounds without a break: a stuck source, a long piece of music, a microphone in a noisy room.
    for (; at < CUT_MAX_MS; at += 50) expect(duck.cut(true, 700, at)).toBe(true);
    expect(duck.cut(true, 700, at)).toBe(false);
    expect(duck.spent).toBe(true);
    for (; at < 60_000; at += 50) expect(duck.cut(true, 700, at)).toBe(false);
    // A break shorter than the way back is no break.
    expect(duck.cut(false, 700, at + 300)).toBe(false);
    expect(duck.cut(true, 700, at + 350)).toBe(false);
    // Quiet for that long: the next sound is turned down again.
    expect(duck.cut(false, 700, at + 1100)).toBe(false);
    expect(duck.spent).toBe(false);
    expect(duck.cut(true, 700, at + 1200)).toBe(true);
  });

  it('is low while the room sounds and for the way back after, then heard again', () => {
    const duck = echoDuck();
    expect(duck.cut(false, 700, 0)).toBe(false);
    expect(duck.cut(true, 700, 100)).toBe(true);
    expect(duck.cut(false, 700, 799)).toBe(true);
    expect(duck.cut(false, 700, 800)).toBe(false);
    // The room sounds again before the tail is over: it starts anew.
    expect(duck.cut(true, 700, 900)).toBe(true);
    expect(duck.cut(true, 700, 1500)).toBe(true);
    expect(duck.cut(false, 700, 2199)).toBe(true);
    expect(duck.cut(false, 700, 2200)).toBe(false);
  });

  it('takes the way back from the connection, within sane bounds', () => {
    expect(echoTailMs(null)).toBe(TAIL_MS);
    expect(echoTailMs({ rttMs: null, bufferMs: 80 })).toBe(TAIL_MS);
    expect(echoTailMs({ rttMs: 60, bufferMs: 80 })).toBe(60 + 160 + CAPTURE_MS);
    expect(echoTailMs({ rttMs: 200, bufferMs: null })).toBe(200 + 200 + CAPTURE_MS);
    expect(echoTailMs({ rttMs: 0, bufferMs: 0 })).toBe(TAIL_MIN_MS);
    expect(echoTailMs({ rttMs: 5000, bufferMs: 900 })).toBe(TAIL_MAX_MS);
  });

  it('is faded out and in, not switched', () => {
    const gain = { setTargetAtTime: vi.fn(), cancelScheduledValues: vi.fn() };
    fade(gain, true, 2);
    expect(gain.setTargetAtTime).toHaveBeenLastCalledWith(0.1, 2, DUCK_DOWN_S);
    fade(gain, false, 3);
    expect(gain.setTargetAtTime).toHaveBeenLastCalledWith(1, 3, DUCK_UP_S);
    expect(DUCK_DOWN_S).toBeGreaterThan(0);
    expect(DUCK_UP_S).toBeGreaterThan(DUCK_DOWN_S);
  });
});
