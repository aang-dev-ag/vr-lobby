import { describe, expect, it } from 'vitest';
import { schemaFile } from '../protocol/schemaFile.testhelper.ts';
import { PERSONA_PARTS, PERSONA_SCHEMAS, readEntry, readOffers, readPeerMessage, type PeerMessage, type Persona } from './messages.ts';

const persona: Persona = {
  id: 'guppi',
  rev: 3,
  name: 'GUPPI',
  instructions: 'Hold station.\nSay so.',
  agent: { owner: 'o1', offer: 'claude', model: 'sonnet', effort: 'high' },
  room_tools: ['world'],
  mcp: [{ owner: 'o1', offer: 'files', tools: ['read'] }],
  color: '#2ec4b6',
  voice: { owner: 'o2', offer: 'tts', voice: 'amy' },
};
const offers = {
  agents: [{ id: 'claude', name: 'Claude', models: ['sonnet'], efforts: ['low', 'high'] }],
  voices: [{ id: 'tts', name: 'Speech', voices: ['amy'] }],
  mcp: [{ id: 'files', name: 'Files', tools: [{ name: 'read', description: 'Reads.', input_schema: { type: 'object' } }], error: 'slow' }],
  room_tools: [{ id: 'world', label: 'The room' }],
};
const spoken = { req: 'v1', id: 'guppi', body: 'p1', audio: 'AAAA' };

/** A full one of every message, by its name in the schema. */
const MESSAGES: Record<keyof typeof PERSONA_SCHEMAS, PeerMessage> = {
  PersonaHello: { t: 'hello', v: 2, key: 'k', nonce: 'n' },
  PersonaProof: { t: 'proof', sig: 's' },
  PersonaOffers: { t: 'offers', offers },
  PersonaServices: { t: 'services', stt: [{ id: 'w', name: 'Whisper' }] },
  PersonaDef: { t: 'def', persona },
  PersonaState: {
    t: 'state',
    running: [{ id: 'guest:t3', name: 'GUPPI', rev: 3, bodies: ['p1'] }],
    granted: [{ id: 'guppi', rev: 3 }],
    yours: [{ id: 'guppi', convo: 'c1', name: 'GUPPI 2', away: true }],
    parts: true,
    photos: true,
    tells: true,
  },
  PersonaInstance: { t: 'instance', op: 'add', persona, convo: 'c1' },
  PersonaChat: { t: 'chat', convo: 'c1', lines: [{ from: 'agent', text: 'Done.' }], state: 'ready' },
  PersonaAsk: { t: 'ask', persona },
  PersonaSay: { t: 'say', id: 'guppi', text: 'Hi\nthere', own: true, instance: 'c1' },
  PersonaVoice: { t: 'voice', ...spoken },
  PersonaVoicePart: { t: 'voice-part', ...spoken, n: 2, end: 'said' },
  PersonaHeard: { t: 'heard', req: 'v1', text: 'hi', error: 'no', again: true },
  PersonaLine: { t: 'line', id: 'guppi', name: 'GUPPI', text: 'Hi.' },
  PersonaPhoto: { t: 'photo', mime: 'image/png', data: 'AAAA', from: 'GUPPI', note: 'Look', persona: 'guppi' },
  PersonaTell: { t: 'tell', id: 'guppi', instance: 'c1', from: { id: 'scout', instance: 'c2', name: 'Scout 2' }, text: 'Hi.', conversation: 'talk-1', end: true },
  PersonaBorrow: { t: 'borrow', req: 'b1', persona, call: { kind: 'tool', offer: 'files', tool: 'read', args: { a: 1 } } },
  PersonaLent: { t: 'lent', req: 'b1', ok: true, audio_b64: 'AAAA', mime: 'audio/wav', text: 'x', error: 'y' },
};
const ALL = Object.entries(MESSAGES).map(([name, message]) => ({ name, message }));

describe('the messages about personas', () => {
  it.each(ALL)('$name arrives as it was sent, without the fields that only a newer build knows', ({ message }) => {
    // As text, for the order of a persona's fields counts where two copies of it are compared.
    expect(JSON.stringify(readPeerMessage(message))).toBe(JSON.stringify(message));
    expect(readPeerMessage({ ...message, added_later: { a: 1 } })).toEqual(message);
  });

  it('knows no others', () => {
    for (const other of [null, 7, [], {}, { t: 'later' }, { t: 'say', id: 7, text: 'x' }, { t: 'voice-part', ...spoken, n: 0.5 }, { t: 'line', id: 'a', text: 'x' }]) {
      expect(readPeerMessage(other), JSON.stringify(other)).toBeNull();
    }
  });

  it('leaves out what is only a wish and cannot be read, and the entries of a list that cannot', () => {
    const sent = { t: 'state', running: [7, { id: 'a', name: 'A\nB', rev: 1, bodies: ['p', 7] }], granted: 'all', yours: [{ id: 'a' }], parts: 1 };
    expect(readPeerMessage(sent)).toStrictEqual({ t: 'state', running: [{ id: 'a', name: 'A B', rev: 1, bodies: ['p'] }], granted: [], yours: [] });
    expect(readOffers({ agents: [{ id: 'claude', name: 'Claude', efforts: ['', 7] }, { id: 'no spaces', name: 'x' }] })).toStrictEqual({
      agents: [{ id: 'claude', name: 'Claude', models: [] }],
      voices: [],
      mcp: [],
      room_tools: [],
    });
  });

  it('cuts text to its length', () => {
    const said = readPeerMessage({ t: 'say', id: 'x'.repeat(30), text: 'y'.repeat(5000) });
    expect(said).toEqual({ t: 'say', id: 'x'.repeat(24), text: 'y'.repeat(4000) });
    const lines = Array.from({ length: 40 }, (_, i) => ({ from: 'someone', text: `${i}` }));
    expect(readPeerMessage({ t: 'chat', convo: 'c1', lines })).toMatchObject({ lines: lines.slice(-30).map(({ text }) => ({ from: 'player', text })) });
  });

  it('takes a deleted persona by its id, which has to be one that is stored', () => {
    expect(readEntry({ ...persona, deleted: true })).toEqual({ id: 'guppi', rev: 3, deleted: true });
    expect(readEntry({ ...persona, id: 'GUPPI' })).toBeNull();
  });
});

it('protocol/persona-messages.schema.json is what the page checks by', async () => {
  const head = {
    id: 'persona-messages.schema.json',
    title: 'VR Lobby messages about personas',
    description: 'What the two pages say to each other about personas (docs/PERSONAS.md §5). Generated from web/src/persona/messages.ts by `pnpm protocol:schema`.',
  };
  await expect(schemaFile(head, { PersonaMessage: PERSONA_SCHEMAS }, PERSONA_PARTS)).toMatchFileSnapshot('../../../protocol/persona-messages.schema.json');
});
