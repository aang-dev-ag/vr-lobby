import { describe, expect, it, vi } from 'vitest';
import { CLIP_RATE } from '../audio/clip.ts';
import { currentPace } from './paced.ts';
import { MAX_VOICE_SEC } from './voiceRelay.ts';
import { normalizePersonaColor } from './colors.ts';
import { fingerprintsOf, loadPersonKey, proofText, verifyProof, type KeyStorage, type PersonKey } from './identity.ts';
import { createPersonaPeer, PACED_CHUNK_CHARS, PERSONA_PROTOCOL, type PersonaChunk, type PersonaPeer } from './peer.ts';
import { PersonaStore, type Storage } from './store.ts';
import { downgradeOffersV1, downgradePersonaV1 } from './types.ts';
import { type PeerMessage, type Persona, readOffers, readPersona } from './messages.ts';
import { isControlMessage, PERSONA_CHUNK_CHARS } from '../protocol/controlMessages.ts';

const PRINTS = ['sha-256 aa:bb', 'sha-256 cc:dd'];

const newKey = (): Promise<PersonKey> => {
  let kept: CryptoKeyPair | undefined;
  const storage: KeyStorage = { load: async () => kept, save: async (pair) => void (kept = pair) };
  return loadPersonKey(storage);
};

/** Two pages with a connection between them. `page(at)` makes side `at` anew, as a renewed page does. */
async function twoPages(prints: [string[], string[]] = [PRINTS, [...PRINTS].reverse()]) {
  const keys = [await newKey(), await newKey()] as const;
  const peers: PersonaPeer[] = [];
  const proven: string[][] = [[], []];
  const got: PeerMessage[][] = [[], []];
  const wire: Array<() => Promise<void>> = [];
  const chunks: PersonaChunk[] = [];
  const page = (at: 0 | 1): PersonaPeer =>
    (peers[at] = createPersonaPeer({
      key: keys[at],
      send: (chunk) => {
        chunks.push(chunk);
        wire.push(() => peers[1 - at]!.receive(chunk));
      },
      fingerprints: () => prints[at],
      onProven: (friend) => proven[at]!.push(friend.key),
      onMessage: (message) => got[at]!.push(message),
    }));
  const settle = async (): Promise<void> => {
    while (wire.length > 0) await wire.shift()!();
  };
  page(0);
  page(1);
  return { keys, peers, proven, got, chunks, page, settle };
}

describe('the person key', () => {
  it('signs what only this connection asks for', async () => {
    const key = await newKey();
    const text = proofText('nonce', PRINTS, key.publicKey);
    const sig = await key.sign(text);
    expect(await verifyProof(key.publicKey, text, sig)).toBe(true);
    expect(await verifyProof(key.publicKey, proofText('nonce', ['sha-256 ee:ff'], key.publicKey), sig)).toBe(false);
    expect(await verifyProof((await newKey()).publicKey, text, sig)).toBe(false);
    expect(await verifyProof('not a key', text, sig)).toBe(false);
  });

  it('reads the fingerprints out of a session description', () => {
    expect(fingerprintsOf('v=0\r\na=fingerprint:sha-256 AB:CD\r\nm=application\r\n')).toEqual(['sha-256 ab:cd']);
  });
});

describe('two pages talking about personas', () => {
  it('each proves who they are, and then their messages count', async () => {
    const t = await twoPages();
    t.peers[0]!.hello();
    t.peers[1]!.hello();
    await t.settle();
    expect(t.proven).toEqual([[t.keys[1].id], [t.keys[0].id]]);
    // A long one goes in pieces, each of them a control message the other build accepts.
    const spoken: PeerMessage = { t: 'voice', req: 'v1', id: 'a', body: 'b', audio: 'x'.repeat(PERSONA_CHUNK_CHARS * 2) };
    t.peers[0]!.send(spoken);
    await t.settle();
    expect(t.got[1]).toEqual([spoken]);
    expect(t.chunks.every(isControlMessage)).toBe(true);
  });

  it('takes nothing from a side that signed for another connection', async () => {
    const t = await twoPages([PRINTS, ['sha-256 ee:ff']]);
    t.peers[0]!.hello();
    await t.settle();
    expect(t.proven).toEqual([[], []]);
    t.peers[0]!.send({ t: 'say', id: 'a', text: 'hi' });
    await t.settle();
    expect(t.got[1]).toEqual([]);
  });

  it('proves itself again to a page that was renewed', async () => {
    const t = await twoPages();
    t.peers[0]!.hello();
    await t.settle();
    t.page(1).hello();
    await t.settle();
    expect(t.proven[0]).toEqual([t.keys[1].id, t.keys[1].id]);
    expect(t.proven[1]).toEqual([t.keys[0].id, t.keys[0].id]);
  });
});

describe('the shared personas', () => {
  const persona = (name: string, rev = 0): Persona => ({ id: 'p1', rev, name, instructions: '', agent: { owner: 'o', offer: 'a' }, room_tools: [], mcp: [] });
  const memory = (): Storage => {
    const items = new Map<string, string>();
    return { getItem: (k) => items.get(k) ?? null, setItem: (k, v) => void items.set(k, v) };
  };

  it('keeps the higher revision, settles a tie alike on both sides, and does not revive a deleted one', () => {
    const storage = memory();
    const mine = new PersonaStore(storage);
    const theirs = new PersonaStore(null);
    mine.put(persona('mine'));
    theirs.put(persona('theirs'));
    const [a, b] = [mine.get('p1')!, theirs.get('p1')!];
    mine.merge(b);
    theirs.merge(a);
    expect(mine.get('p1')).toEqual(theirs.get('p1'));
    const gone = mine.remove('p1')!;
    expect(mine.merge(a)).toBe(false);
    expect(new PersonaStore(storage).list()).toEqual([]);
    theirs.merge(gone);
    expect(theirs.list()).toEqual([]);
  });
});

describe('persona protocol v2 and v1 compatibility', () => {
  it('negotiates down to v1 with an older peer and refuses versions below v1', async () => {
    const t = await twoPages();
    const versions: number[] = [];
    const peer0 = createPersonaPeer({
      key: t.keys[0],
      send: (chunk) => {
        if (chunk.part === 0) {
          const parsed = JSON.parse(chunk.data) as PeerMessage;
          if (parsed.t === 'hello') expect(parsed.v).toBe(PERSONA_PROTOCOL);
        }
        void t.peers[1]!.receive(chunk);
      },
      fingerprints: () => PRINTS,
      onProven: (friend) => versions.push(friend.version),
      onMessage: () => {},
    });
    t.peers[0] = peer0;
    peer0.hello();
    // Simulate a v1 peer replying with v: 1.
    const v1Hello: PeerMessage = { t: 'hello', v: 1, key: t.keys[1].publicKey, nonce: 'n1' };
    await peer0.receive({ type: 'persona', id: 1, part: 0, parts: 1, data: JSON.stringify(v1Hello) });
    expect(peer0.version).toBe(1);
    // Versions below N-1 are ignored.
    await peer0.receive({ type: 'persona', id: 2, part: 0, parts: 1, data: JSON.stringify({ t: 'hello', v: 0, key: t.keys[1].publicKey, nonce: 'n0' }) });
    expect(peer0.version).toBe(1);
  });

  it('drops the switch a recipe once had: the permission mode is on the owner’s approval', () => {
    const kept = { id: 'guppi', rev: 3, name: 'GUPPI', instructions: 'Hold station.', agent: { owner: 'o1', offer: 'claude' }, room_tools: [], mcp: [] };
    expect(readPersona({ ...kept, auto_approve: true })).toEqual(readPersona(kept));
    expect(readPersona({ ...kept, auto_approve: true })).not.toHaveProperty('auto_approve');
  });

  it('reads and downgrades effort, color, and efforts cleanly', () => {
    expect(normalizePersonaColor('#2EC4B6')).toBe('#2ec4b6');
    expect(normalizePersonaColor('teal')).toBeUndefined();
    const v2 = readPersona({
      id: 'guppi',
      rev: 3,
      name: 'GUPPI',
      instructions: 'Hold station.',
      agent: { owner: 'o1', offer: 'claude', model: 'sonnet', effort: 'high' },
      room_tools: ['world'],
      mcp: [],
      color: '#2EC4B6',
    });
    expect(v2?.agent.effort).toBe('high');
    expect(v2?.color).toBe('#2ec4b6');
    const v1 = downgradePersonaV1(v2!);
    expect('effort' in v1.agent).toBe(false);
    expect('color' in v1).toBe(false);

    const offers = readOffers({
      agents: [{ id: 'claude', name: 'Claude', models: ['sonnet'], efforts: ['low', 'high'] }],
      voices: [],
      mcp: [],
      room_tools: [],
    });
    expect(offers?.agents[0]?.efforts).toEqual(['low', 'high']);
    expect('efforts' in downgradeOffersV1(offers!).agents[0]!).toBe(false);
  });
});

describe('what is large goes in paced pieces', () => {
  /** A recording of the longest there can be, as its message. */
  const longest = (): PeerMessage => ({ t: 'voice', req: 'v1', id: 'a', body: 'b', audio: 'A'.repeat(Math.ceil((MAX_VOICE_SEC * CLIP_RATE * 2) / 3) * 4) });
  const fast = { ...currentPace(), bytesPerSec: 1e12 };

  /** Two proven pages, the first one with a line that `queued` answers for. */
  async function proven(queued: (sent: number) => number | null) {
    const t = await twoPages();
    const sent: PersonaChunk[] = [];
    const sender = createPersonaPeer({
      key: t.keys[0],
      send: (chunk) => {
        sent.push(chunk);
        void t.peers[1]!.receive(chunk);
      },
      fingerprints: () => PRINTS,
      onProven: () => undefined,
      onMessage: () => undefined,
      line: { queued: () => queued(sent.length), drained: () => new Promise<void>(() => undefined) },
      pace: fast,
    });
    t.peers[0] = sender;
    sender.hello();
    // Their answers come on the test's wire, which is drained until both have proven themselves.
    await vi.waitFor(async () => {
      await t.settle();
      expect(sender.proven && t.peers[1]!.proven).toBe(true);
    });
    sent.length = 0;
    return { t, sender, sent };
  }

  it('arrives whole, within what a receiver of any build takes, with other messages between', async () => {
    const { t, sender, sent } = await proven(() => 0);
    const message = longest();
    const going = sender.sendLarge(message);
    await Promise.resolve();
    sender.send({ t: 'say', id: 'a', text: 'x'.repeat(PERSONA_CHUNK_CHARS * 2) });
    await going;
    await vi.waitFor(() => expect(t.got[1]).toHaveLength(2));
    expect(t.got[1]).toContainEqual(message);
    const pieces = sent.filter((chunk) => chunk.id === sent[0]!.id);
    // A receiver takes no more than 8 MiB in pieces of 32 KiB.
    expect(pieces.length).toBeLessThanOrEqual(256);
    expect(pieces.every((chunk) => chunk.data.length <= PACED_CHUNK_CHARS && isControlMessage(chunk))).toBe(true);
  });

  it('given up part of the way, leaves the receiver nothing to keep', async () => {
    let open = true;
    const { t, sender, sent } = await proven((count) => (open && count < 5 ? 0 : open ? 1e9 : null));
    const gone = new AbortController();
    const going = sender.sendLarge(longest(), gone.signal);
    await vi.waitFor(() => expect(sent).toHaveLength(5));
    gone.abort();
    await expect(going).rejects.toThrow('cancelled');
    expect(sent).toHaveLength(sent[0]!.parts);
    expect(sent.slice(5).every((chunk) => chunk.data === '')).toBe(true);
    open = false;
    await expect(sender.sendLarge(longest())).rejects.toThrow('dropped');
    // The next one is not in its way, and nothing of the abandoned one is delivered.
    sender.send({ t: 'say', id: 'a', text: 'still here' });
    await vi.waitFor(() => expect(t.got[1]).toEqual([{ t: 'say', id: 'a', text: 'still here' }]));
  });

  it('sends what is made while it is sent in its order, in turn with what else is large, and nothing after a part that did not leave', async () => {
    let room = true;
    let open = true;
    const { t, sender, sent } = await proven(() => (!open ? null : room ? 0 : 1e9));
    const live = sender.sendLive(new AbortController().signal);
    const part = (n: number): PeerMessage => ({ t: 'voice-part', req: 'v1', id: 'a', body: 'b', n, audio: 'A'.repeat(10_668) });
    const first = [live.send(part(0)), live.send(part(1))];
    const whole = sender.sendLarge({ t: 'voice', req: 'v2', id: 'a', body: 'b', audio: 'A'.repeat(50_000) });
    const next = live.send(part(2));
    await Promise.all([...first, whole, next]);
    await vi.waitFor(() => expect(t.got[1]).toHaveLength(4));
    expect(t.got[1].map((m) => (m.t === 'voice-part' ? m.n : m.t))).toEqual([0, 1, 'voice', 2]);
    // Each part is one small message of the control channel.
    expect(sent.filter((chunk) => chunk.parts === 1)).toHaveLength(3);

    // The channel is full: a part waits here, and other messages are not behind it.
    room = false;
    sent.length = 0;
    const held = live.send(part(3));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent).toEqual([]);
    sender.send({ t: 'say', id: 'a', text: 'still here' });
    expect(sent).toHaveLength(1);
    open = false;
    await expect(held).rejects.toThrow('dropped');
    open = room = true;
    await expect(live.send(part(4))).rejects.toThrow('dropped');
    expect(sent).toHaveLength(1);
    // What is large and comes after it is not held up.
    await sender.sendLarge({ t: 'say', id: 'a', text: 'after' });
  });

  it('is refused before a friend has proven who they are', async () => {
    const t = await twoPages();
    await expect(t.peers[0]!.sendLarge(longest())).rejects.toThrow('dropped');
    expect(t.chunks).toEqual([]);
  });
});
