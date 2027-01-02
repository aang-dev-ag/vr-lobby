import { permissionChoice } from '../agentUi/permissionModes.ts';
import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { fieldTarget, type FieldElement } from '../audio/dictation.ts';
import { asGuest, guestActing } from '../ui/guest.ts';
import type { UiContent, UiElement } from '../ui/elements.ts';
import type { BridgeMessage, PageMessage, Prompt } from '../agents/linkFrames.ts';
import { createPersonaPeer } from './peer.ts';
import { loadPersonKey } from './identity.ts';
import type { StateMessage } from './instances.ts';
import { CHARACTER_OPENING } from './character.ts';
import { friendTalk } from './friendTalk.ts';
import { friendPhotos, takePhotos, type Photo } from '../photos/channel.ts';
import { createPersonas } from './controller.ts';
import { ARM_MS } from './prompt.ts';
import type { FieldInput, FieldOpenOptions } from './field.ts';

/** The windows without their canvases: what each one holds, to be pressed by hand. */
const MODES = [permissionChoice('default', 'Manual'), permissionChoice('acceptEdits', 'Accept edits'), permissionChoice('auto', 'Auto')];
const shown = vi.hoisted(() => new Map<string, { content: unknown; onClose?: () => void; onSelect?: () => void }>());
vi.mock('../ui/windows.ts', () => ({
  UiWindows: class {
    group = {};
    update(): void {}
    show(name: string, content: unknown, options: { onClose?: () => void; onSelect?: () => void }): void {
      shown.set(name, {
        content,
        ...(options.onClose ? { onClose: options.onClose } : {}),
        ...(options.onSelect ? { onSelect: options.onSelect } : {}),
      });
    }
    has = (name: string): boolean => shown.has(name);
    holds = (name: string): boolean => shown.has(name);
    close = (name: string): void => void shown.delete(name);
  },
}));

const buttons = (elements: readonly UiElement[]): Array<{ label: string; press?: (() => void) | undefined }> =>
  elements.flatMap((e) => (e.type === 'Button' ? [e] : 'children' in e ? buttons(e.children as UiElement[]) : []));
const fields = (elements: readonly UiElement[]): Array<Extract<UiElement, { type: 'Field' }>> =>
  elements.flatMap((e) => (e.type === 'Field' ? [e] : 'children' in e ? fields(e.children as UiElement[]) : []));
const press = (window: string, label: string): void => {
  const content = shown.get(window)!.content as UiContent;
  const button = [
    ...buttons([...(content.header ?? []), ...content.children, ...(content.footer ?? []), ...(content.dialog ?? [])]),
    ...(content.bar ?? []),
    ...(content.chips ?? []),
  ].find((b) => b.label === label);
  button?.press?.();
};
const tiles = (elements: readonly UiElement[]): Array<Extract<UiElement, { type: 'Tile' }>> =>
  elements.flatMap((e) => (e.type === 'Tile' ? [e] : 'children' in e ? tiles(e.children as UiElement[]) : []));
const newPersona = (from = 'Empty'): void => {
  press('personas', '+ New persona');
  press('personas', from === 'GUPPI' ? 'Create GUPPI' : 'Create empty');
};
const lit = (label: string): boolean =>
  (buttons((shown.get('personas')!.content as UiContent).children).find((b) => b.label === label) as { style?: string } | undefined)?.style === 'primary';
const items = (elements: readonly UiElement[]): Array<Extract<UiElement, { type: 'Item' }>> =>
  elements.flatMap((e) => (e.type === 'Item' ? [e] : 'children' in e ? items(e.children as UiElement[]) : []));
const item = (title: string) => items((shown.get('personas')!.content as UiContent).children).find((i) => i.title === title)!;
const fieldOf = (label: string) => fields((shown.get('personas')!.content as UiContent).children).find((f) => f.label === label)!;
const toggles = (elements: readonly UiElement[]): Array<Extract<UiElement, { type: 'Toggle' }>> =>
  elements.flatMap((e) => (e.type === 'Toggle' ? [e] : 'children' in e ? toggles(e.children as UiElement[]) : []));
const toggle = (label: string) => {
  const content = shown.get('personas')!.content as UiContent;
  return toggles([...content.children, ...(content.dialog ?? [])]).find((t) => t.label === label)!;
};

function fakeField(): { input: FieldInput; element: () => (FieldElement & { isConnected: boolean }) | null } {
  let active: (FieldElement & { isConnected: boolean }) | null = null;
  let openOpts: FieldOpenOptions | null = null;
  /** The label of the field while the friend holds it. */
  let guests: string | null = null;
  const clamp = (len: number, s: number, e: number): [number, number] => {
    const c = (n: number): number => Math.min(len, Math.max(0, Math.round(n)));
    const a = c(s);
    const b = c(e);
    return a <= b ? [a, b] : [b, a];
  };
  const input: FieldInput = {
    open(opts) {
      openOpts = opts;
      guests = guestActing() ? opts.label : null;
      const [s, e] = opts.selection ? clamp(opts.value.length, opts.selection[0], opts.selection[1]) : [opts.value.length, opts.value.length];
      const el = {
        value: opts.value,
        selectionStart: s,
        selectionEnd: e,
        maxLength: opts.max,
        isConnected: true,
        disabled: false,
        readOnly: false,
        setSelectionRange(start: number, end: number) {
          const [lo, hi] = clamp(el.value.length, start, end);
          el.selectionStart = lo;
          el.selectionEnd = hi;
        },
        dispatchEvent() {
          openOpts?.onChange(el.value, [el.selectionStart, el.selectionEnd]);
          return true;
        },
      };
      active = el;
    },
    setSelection(start, end) {
      active?.setSelectionRange(start, end);
    },
    clear() {
      if (!active) return;
      active.value = '';
      active.setSelectionRange(0, 0);
    },
    close() {
      if (active) active.isConnected = false;
      active = null;
      openOpts = null;
      guests = null;
    },
    element: () => active as HTMLTextAreaElement | null,
    guestLabel: () => guests,
    ownerBusy: () => false,
    guestIdle: () => false,
    edit: () => {},
  };
  return { input, element: () => active };
}

async function page(options: Partial<Parameters<typeof createPersonas>[0]> = {}) {
  shown.clear();
  const sent: PageMessage[] = [];
  const field = fakeField();
  let time = 0;
  const personas = createPersonas({
    scene: { add: () => {} } as unknown as THREE.Scene,
    head: () => ({ pos: new THREE.Vector3(), forward: new THREE.Vector3(0, 0, -1) }),
    key: Promise.resolve({ publicKey: 'k', id: 'me', sign: async () => '' }),
    storage: null,
    field: field.input,
    sendPeer: () => {},
    fingerprints: () => [],
    friendName: () => 'Ann',
    sendBridge: (frame) => sent.push(frame) > 0,
    say: () => {},
    friendAgentSays: () => {},
    now: () => time,
    ...options,
  });
  await personas.ready;
  personas.bridge(true);
  personas.frame({
    type: 'persona.offers',
    offers: { agents: [{ id: 'oc', name: 'OpenCode', models: [] }], voices: [], mcp: [], room_tools: [] },
  });
  return {
    personas,
    sent,
    field,
    pass: (ms: number): void => {
      time += ms;
      personas.update();
    },
  };
}

const PROMPT: Prompt = { id: 1, kind: 'persona', title: 'Allow Riddler?', lines: [], detail: '', warnings: [] };

describe('the persona windows', () => {
  it('keeps a new persona while there is no friend to send it to', async () => {
    const t = await page();
    t.personas.open();
    newPersona();
    expect(t.personas.store.list()).toHaveLength(1);
  });

  it('selects all of Name on tap so dictation replaces it, and keeps caret at end for Instructions', async () => {
    const t = await page();
    t.personas.open();
    newPersona();

    fieldOf('Name').press!();
    expect(fieldOf('Name').selection).toEqual([0, 11]);
    expect(fieldTarget(t.field.element()!, 'name').insert('Atlas')).toBe(true);
    expect(fieldOf('Name').value).toBe('Atlas');
    fieldOf('Name').onDone!();
    expect(t.personas.store.list()[0]!.name).toBe('Atlas');

    // Tapping an existing name selects all of it too.
    fieldOf('Name').press!();
    expect(fieldOf('Name').selection).toEqual([0, 5]);
    expect(fieldTarget(t.field.element()!, 'name').insert('Scout')).toBe(true);
    fieldOf('Name').onDone!();
    expect(t.personas.store.list()[0]!.name).toBe('Scout');

    // Instructions starts with caret at end.
    fieldOf('Instructions').press!();
    expect(fieldOf('Instructions').selection).toEqual([0, 0]);
    expect(fieldTarget(t.field.element()!, 'instructions').insert('Be concise.')).toBe(true);
    t.personas.blur();
    expect(t.personas.store.list()[0]!.instructions).toBe('Be concise.');
    fieldOf('Instructions').press!();
    expect(fieldOf('Instructions').selection).toEqual([11, 11]);
  });

  it('supports drag-selecting part of a persona name and replacing only that span by dictation', async () => {
    const t = await page();
    t.personas.open();
    newPersona();
    fieldOf('Name').press!();
    fieldTarget(t.field.element()!, 'name').insert('Kaylen');
    fieldOf('Name').onDone!();

    fieldOf('Name').onSelect!(1, 3);
    expect(fieldOf('Name').selection).toEqual([1, 3]);
    expect(fieldTarget(t.field.element()!, 'name').insert('ae')).toBe(true);
    expect(fieldOf('Name').value).toBe('Kaelen');
    fieldOf('Name').onDone!();
    expect(t.personas.store.list()[0]!.name).toBe('Kaelen');
  });

  it('clears, finishes, blurs, and commits on window background click', async () => {
    const t = await page();
    t.personas.open();
    newPersona();

    fieldOf('Name').press!();
    fieldOf('Name').onClear!();
    expect(fieldOf('Name').value).toBe('');
    expect(fieldTarget(t.field.element()!, 'name').insert('Mira')).toBe(true);
    shown.get('personas')!.onSelect!();
    expect(t.field.element()).toBeNull();
    expect(t.personas.store.list()[0]!.name).toBe('Mira');
  });

  it('writes the character before the instructions, and loses nothing typed when a choice is pressed meanwhile', async () => {
    const t = await page();
    t.personas.open();
    newPersona();
    const instructions = (): string => t.personas.store.list()[0]!.instructions;

    fieldOf('Instructions').press!();
    fieldTarget(t.field.element()!, 'instructions').insert('Keep the score.');
    // Pressed with the field still open.
    press('personas', 'Snarky');
    expect(instructions()).toBe(`${CHARACTER_OPENING}You are snarky: dry and teasing, never cruel.\n\nKeep the score.`);
    expect(lit('Snarky')).toBe(true);
    expect(fieldOf('Instructions').value).toBe('Keep the score.');

    fieldOf('In your own words').press!();
    fieldTarget(t.field.element()!, 'character').insert('You love puns.');
    press('personas', 'Snarky');
    press('personas', 'Snarky');
    expect(instructions()).toBe(`${CHARACTER_OPENING}You are snarky: dry and teasing, never cruel. You love puns.\n\nKeep the score.`);
    expect(fieldOf('In your own words').value).toBe('You love puns.');

    press('personas', 'Snarky');
    expect(instructions()).toBe(`${CHARACTER_OPENING}You love puns.\n\nKeep the score.`);
  });

  it('takes a yes only from its own button, and only once it has been on screen a moment', async () => {
    const t = await page();
    const answers = (): PageMessage[] => t.sent.filter((f) => f.type === 'persona.answer');
    t.personas.frame({ type: 'persona.prompt', prompt: PROMPT });
    const labels = buttons((shown.get('approval')!.content as UiContent).children).map((b) => b.label);
    for (const label of labels) press('approval', label);
    expect(answers()).toEqual([]);
    t.pass(ARM_MS);
    press('approval', labels.find((l) => l.startsWith('Allow'))!);
    expect(answers()).toEqual([expect.objectContaining({ id: 1, allow: true })]);
    expect(shown.has('approval')).toBe(false);
  });

  it('takes closing the question as a no', async () => {
    const t = await page();
    t.personas.frame({ type: 'persona.prompt', prompt: PROMPT });
    shown.get('approval')!.onClose!();
    expect(t.sent.filter((f) => f.type === 'persona.answer')).toEqual([expect.objectContaining({ id: 1, allow: false })]);
  });
});

describe('what the friend who is shown the window may not press', () => {
  const found = (elements: readonly UiElement[], label: string): UiElement | undefined => {
    for (const e of elements) {
      if ((e.type === 'Button' || e.type === 'Toggle') && e.label === label) return e;
      const inner = 'children' in e ? found(e.children as UiElement[], label) : undefined;
      if (inner) return inner;
    }
    return undefined;
  };
  const content = (): UiContent => shown.get('personas')!.content as UiContent;

  it('keeps to the owner what lets it run commands, and nothing else', async () => {
    const t = await page();
    t.personas.open();
    newPersona();
    const { id } = t.personas.store.list()[0]!;
    // Before anything was allowed there is no switch of the recipe's own: the permission mode is chosen on what was allowed.
    t.personas.actions.open({ at: 'edit', id, tab: 'permissions' });
    expect(found(content().children, 'Delete persona')!.ownerOnly).toBeUndefined();
    expect(found(content().children, 'Auto-approve')).toBeUndefined();
    expect(content().children.filter((e) => e.type === 'Toggle')).toEqual([]);
    t.personas.frame({
      type: 'persona.state',
      running: [],
      put_away: [],
      approvals: [{ persona_id: id, persona_name: 'New persona', rev: 1, digest: 'd', peer: 'self', peer_name: 'you', session: false } as never],
    } as StateMessage);
    t.personas.actions.open({ at: 'edit', id, tab: 'permissions' });
    expect(found(content().children, 'Take it back')!.ownerOnly).toBe(true);
    // Its permission mode is its owner's to choose.
    expect(found(content().children, 'Ask every time')!.ownerOnly).toBe(true);
    t.personas.actions.open({ at: 'list' });
    expect(found(content().footer!, '+ New persona')!.ownerOnly).toBeUndefined();
    // What goes between the page and the agents holds tokens.
    t.personas.actions.open({ at: 'activity', show: 'all', limit: 10 });
    expect(content().chips!.map((c) => c.ownerOnly === true)).toEqual([false, false, false, true]);
  });
});

describe('what is typed to the friend’s persona', () => {
  it('is signed by whoever pressed Send, also when that is the persona’s own player', async () => {
    const wire: Array<() => Promise<void>> = [];
    const prints = ['sha-256 aa:bb', 'sha-256 cc:dd'];
    const pages: Array<Awaited<ReturnType<typeof page>>> = [];
    for (const at of [0, 1]) {
      let kept: CryptoKeyPair | undefined;
      pages.push(await page({
        key: loadPersonKey({ load: async () => kept, save: async (pair) => void (kept = pair) }),
        sendPeer: (chunk) => wire.push(() => pages[1 - at]!.personas.receive(chunk)),
        fingerprints: () => (at === 0 ? prints : [...prints].reverse()),
      }));
    }
    const [host, friend] = pages as [Awaited<ReturnType<typeof page>>, Awaited<ReturnType<typeof page>>];
    const settle = async (): Promise<void> => {
      for (let quiet = 0; quiet < 5; quiet++) {
        while (wire.length > 0) {
          await wire.shift()!();
          quiet = 0;
        }
        await new Promise((done) => setTimeout(done, 5));
      }
    };
    host.personas.peerArrived();
    friend.personas.peerArrived();
    await settle();

    const send = (text: string): void => {
      host.personas.actions.field('say', text);
      host.personas.actions.send({ id: 'abcd1234' } as never);
    };
    send('from the host');
    host.personas.actions.field('say', 'from the friend');
    asGuest(() => host.personas.actions.send({ id: 'abcd1234' } as never));
    await settle();

    expect(friend.sent.filter((f) => f.type === 'persona.say')).toEqual([
      { type: 'persona.say', persona_id: 'abcd1234', text: 'from the host' },
      { type: 'persona.say', persona_id: 'abcd1234', text: 'from the friend', own: true },
    ]);
  });
  it('is handed on as what it says, not as a line of this page', async () => {
    const wire: Array<() => Promise<void> | void> = [];
    const prints = ['sha-256 aa:bb', 'sha-256 cc:dd'];
    const said: unknown[][] = [];
    const lines: string[] = [];
    let kept: CryptoKeyPair | undefined;
    const key = () => loadPersonKey({ load: async () => kept, save: async (pair) => void (kept = pair) });
    const theirs = createPersonaPeer({
      key: await key(),
      send: (chunk) => wire.push(() => t.personas.receive(chunk)),
      fingerprints: () => prints,
      onProven: () => {},
      onMessage: () => {},
    });
    kept = undefined;
    const t = await page({
      key: key(),
      sendPeer: (chunk) => wire.push(() => theirs.receive(chunk)),
      fingerprints: () => [...prints].reverse(),
      say: (text) => lines.push(text),
      friendAgentSays: (...what) => said.push(what),
    });
    const settle = async (): Promise<void> => {
      for (let quiet = 0; quiet < 5; quiet++) {
        while (wire.length > 0) {
          await wire.shift()!();
          quiet = 0;
        }
        await new Promise((done) => setTimeout(done, 5));
      }
    };
    theirs.hello();
    t.personas.peerArrived();
    await settle();

    theirs.send({ t: 'state', running: [{ id: 'abcd1234', name: 'Billy', rev: 1, bodies: ['b7'] }], granted: [] } as never);
    theirs.send({ t: 'line', id: 'abcd1234', name: 'Billy', text: 'Done.' });
    await settle();

    expect([said, lines]).toEqual([[['b7', 'Done.', 'Billy: Done.']], []]);
  });
});

describe('a photo for the other player, and words for a persona of theirs', () => {
  it('reaches them, and a persona of theirs as a frame of their own page', async () => {
    const wire: Array<() => Promise<void>> = [];
    const prints = ['sha-256 aa:bb', 'sha-256 cc:dd'];
    const pages: Array<Awaited<ReturnType<typeof page>>> = [];
    const got: Photo[] = [];
    takePhotos((photo) => got.push(photo));
    for (const at of [0, 1]) {
      let kept: CryptoKeyPair | undefined;
      pages.push(await page({
        key: loadPersonKey({ load: async () => kept, save: async (pair) => void (kept = pair) }),
        sendPeer: (chunk) => wire.push(() => pages[1 - at]!.personas.receive(chunk)),
        fingerprints: () => (at === 0 ? prints : [...prints].reverse()),
      }));
    }
    const [host, other] = pages as [Awaited<ReturnType<typeof page>>, Awaited<ReturnType<typeof page>>];
    const settle = async (): Promise<void> => {
      for (let quiet = 0; quiet < 5; quiet++) {
        while (wire.length > 0) {
          await wire.shift()!();
          quiet = 0;
        }
        await new Promise((done) => setTimeout(done, 5));
      }
    };
    host.personas.peerArrived();
    other.personas.peerArrived();
    await settle();

    // The page made last is the one whose way to the other is offered.
    const there = friendPhotos()!;
    expect(there.unavailable()).toBeNull();
    const photo = { mime: 'image/jpeg', data_b64: 'aGVsbG8=', from: 'Scout', note: 'look' };
    await there.send(photo);
    await there.send(photo, 'abcd1234');
    await settle();

    expect(got).toEqual([photo]);
    expect(host.sent.filter((f) => f.type === 'persona.photo')).toEqual([{ type: 'persona.photo', persona_id: 'abcd1234', photo }]);

    // By the same way, what one of their personas says to one of the other page's.
    const talk = friendTalk()!;
    expect(talk.unavailable()).toBeNull();
    const told = { from: { id: 'scout', instance: 'c2', name: 'Scout' }, text: 'Hello there' };
    expect(talk.tell({ id: 'abcd1234', instance: 'c1' }, told)).toBe(true);
    await settle();
    expect(host.sent.filter((f) => f.type === 'persona.told')).toEqual([{ type: 'persona.told', to: { id: 'abcd1234', instance: 'c1' }, told }]);

    // In a conversation of three, with who is in it.
    expect(talk.groups()).toBe(true);
    const group = { ...told, conversation: 'talk-1', members: [{ id: 'scout', instance: 'c2', name: 'Scout' }, { id: 'cook', name: 'Cook' }, { id: 'abcd1234', instance: 'c1', name: 'Billy', yours: true as const }], next: 2, joins: 2 };
    talk.tell({ id: 'abcd1234', instance: 'c1' }, group);
    await settle();
    expect(host.sent.filter((f) => f.type === 'persona.told').at(-1)).toMatchObject({ told: group });
  });
});

describe('a field on a shared persona window', () => {
  it('changes hands when the other of the two presses it', async () => {
    const t = await page();
    t.personas.open();
    newPersona();

    fieldOf('Name').press!();
    asGuest(() => fieldOf('Name').press!());
    expect(t.field.input.guestLabel()).toBe("the persona's name");

    // The owner leaving what they were at does not end the friend's field; pressing it takes it back.
    t.personas.blur();
    expect(t.field.input.guestLabel()).not.toBeNull();
    fieldOf('Name').press!();
    expect(t.field.input.guestLabel()).toBeNull();
    expect(fieldOf('Name').active).toBe(true);
  });
});

describe('several personas at once', () => {
  it('stops the one whose button is pressed', async () => {
    const t = await page();
    t.personas.open();
    newPersona();
    press('personas', '‹ All personas');
    newPersona();
    const [first, second] = t.personas.store.list();
    t.personas.frame({
      type: 'persona.state',
      running: [first!, second!].map((p, i) => ({ id: p.id, name: p.name, rev: p.rev, convo: `c${i}` })),
      approvals: [],
    });
    t.personas.actions.open({ at: 'edit', id: second!.id, tab: 'instances' });
    press('personas', 'Put away');
    expect(t.sent.filter((f) => f.type === 'persona.stop')).toEqual([{ type: 'persona.stop', persona_id: second!.id }]);
  });

  it('starts more of one, puts each away and brings one back, where the bridge knows instances', async () => {
    const t = await page();
    t.personas.open();
    newPersona();
    const [made] = t.personas.store.list();
    const { id, name, rev } = made!;
    const before = { ...made!, rev: rev - 1 };
    const state: StateMessage = {
      type: 'persona.state',
      running: [
        { id, name, rev, convo: 'c1' },
        { id, name: `${name} 2`, rev, convo: 'c2' },
      ],
      put_away: [{ instance: 'c7', persona: before, name: `${name} 3`, title: 'the north door' }],
      approvals: [],
    };
    t.personas.frame(state);
    t.personas.actions.open({ at: 'edit', id, tab: 'instances' });
    press('personas', '+ Spawn another');
    // The second of the two rows.
    const content = shown.get('personas')!.content as UiContent;
    buttons(content.children).filter((x) => x.label === 'Put away')[1]!.press!();
    press('personas', 'Bring back');
    expect(t.sent.filter((f) => f.type === 'persona.start' || f.type === 'persona.stop')).toEqual([
      { type: 'persona.start', persona: made, fresh: true },
      { type: 'persona.stop', persona_id: id, instance: 'c2' },
      // As it was made, not as the persona is now.
      { type: 'persona.start', persona: before, instance: 'c7' },
    ]);
  });
});

describe('outdated instances and their notes', () => {
  it('marks one made from an earlier version, and refreshes it with what the player picks', async () => {
    const t = await page();
    t.personas.open();
    newPersona();
    const [made] = t.personas.store.list();
    const { id, name, rev } = made!;
    const state: StateMessage = {
      type: 'persona.state',
      running: [
        { id, name, rev: rev - 1, convo: 'c1' },
        { id, name: `${name} 2`, rev, convo: 'c2' },
      ],
      put_away: [],
      approvals: [],
    };
    t.personas.frame(state);
    expect([t.personas.outdated('c1'), t.personas.outdated('c2'), t.personas.outdated('c3'), t.personas.outdated(undefined)]).toEqual([true, false, false, false]);
    t.personas.actions.open({ at: 'edit', id, tab: 'instances' });
    press('personas', 'Refresh…');
    toggle('Keep chat transcript (last 100 lines)').set!(true);
    press('personas', `Refresh ${name} now`);
    expect(t.sent.filter((f) => f.type === 'persona.start')).toEqual([
      { type: 'persona.start', persona: made, refresh: 'c1', bring: { memory: true, history: true } },
    ]);
  });

  it('shows what an instance remembers, and deletes a note', async () => {
    const t = await page();
    t.personas.open();
    newPersona();
    const { id, rev } = t.personas.store.list()[0]!;
    t.personas.frame({
      type: 'persona.state',
      running: [{ id, name: 'Scout', rev, convo: 'c1' }],
      put_away: [],
      approvals: [],
      memories: [{ instance: 'c1', name: 'Scout', notes: [{ name: 'games', about: 'how they went', text: 'I won' }] }],
    } as StateMessage);
    t.personas.refreshFor('c1');
    t.personas.actions.open({ at: 'instance', id, convo: 'c1', bring: { memory: true, history: false } });
    press('personas', 'Delete');
    expect(t.sent.at(-1)).toEqual({ type: 'persona.forget', instance: 'c1', note: 'games' });
  });

  it('deletes an instance, or all of them, only after a second press', async () => {
    const t = await page();
    t.personas.open();
    newPersona();
    const [made] = t.personas.store.list();
    const { id, name, rev } = made!;
    t.personas.frame({
      type: 'persona.state',
      running: [{ id, name, rev, convo: 'c1' }],
      put_away: [],
      approvals: [],
    } as StateMessage);
    t.personas.actions.open({ at: 'edit', id, tab: 'instances' });
    press('personas', 'Delete');
    expect(t.sent.filter((f) => f.type.startsWith('persona.delete'))).toEqual([]);
    press('personas', `Yes, delete ${name}`);
    expect(t.sent.at(-1)).toEqual({ type: 'persona.delete', instance: 'c1' });
    t.personas.actions.open({ at: 'cleanup', keepTemplates: true });
    press('personas', 'Start from scratch');
    press('personas', 'Yes: start from scratch');
    expect(t.sent.at(-1)).toEqual({ type: 'persona.reset' });
  });

  it('cleans up only after a second press, and can spare what came from a template', async () => {
    const t = await page();
    t.personas.open();
    newPersona();
    press('personas', '‹ All personas');
    newPersona('GUPPI');
    press('personas', '‹ All personas');
    press('personas', 'Clean up');
    press('personas', 'Delete personas (1)');
    expect(t.personas.store.list()).toHaveLength(2);
    press('personas', 'Yes: delete personas');
    expect(t.personas.store.list().map((p) => p.name)).toEqual(['GUPPI']);
  });
});

describe('step 7 UI controls on minimal bridge', () => {
  it('shows effort and colour choices, and the permission modes on the approval and on what was allowed', async () => {
    const t = await page();
    t.personas.frame({
      type: 'persona.offers',
      offers: { agents: [{ id: 'oc', name: 'OpenCode', models: ['m1'], efforts: ['low', 'high'] } as never], voices: [], mcp: [], room_tools: [] },
    });
    t.personas.frame({
      type: 'persona.state',
      running: [],
      put_away: [],
      approvals: [
        { persona_id: 'p1', persona_name: 'GUPPI', rev: 1, digest: 'd1', peer: 'self', peer_name: 'you', session: false, mode: 'auto' } as never,
      ],
      modes: { oc: MODES },
    } as StateMessage);
    t.personas.open();
    newPersona();
    tiles((shown.get('personas')!.content as UiContent).children).find((x) => x.label === 'Teal')!.press!();
    t.personas.actions.open({ at: 'edit', id: t.personas.store.list()[0]!.id, tab: 'brain' });
    press('personas', 'high');
    const saved = t.personas.store.list()[0]! as { agent: { effort?: string }; color?: string };
    expect(saved.agent.effort).toBe('high');
    expect(saved.color).toBe('#2ec4b6');

    // The armed approval window lets the owner choose a permission mode of its agent right in the prompt.
    t.personas.frame({
      type: 'persona.prompt',
      prompt: { id: 9, kind: 'persona', title: 'Allow GUPPI?', lines: [], detail: '', warnings: [], can_choose_mode: true, modes: MODES } as Prompt,
    });
    t.pass(ARM_MS);
    expect(buttons((shown.get('approval')!.content as UiContent).children).map((b) => b.label)).toEqual(expect.arrayContaining(['Manual', 'Accept edits', 'Auto']));
    press('approval', 'Auto');
    press('approval', 'Allow until I revoke it');
    expect(t.sent.filter((f) => f.type === 'persona.answer').at(-1)).toEqual({
      type: 'persona.answer',
      id: 9,
      allow: true,
      session: false,
      mode: 'auto',
    });
    // The mode that asks is no mode: the next approval is answered without one.
    t.personas.frame({
      type: 'persona.prompt',
      prompt: { id: 10, kind: 'persona', title: 'Allow GUPPI?', lines: [], detail: '', warnings: [], can_choose_mode: true, modes: MODES } as Prompt,
    });
    t.pass(ARM_MS);
    press('approval', 'Auto');
    press('approval', 'Manual');
    press('approval', 'Allow until I revoke it');
    expect(t.sent.filter((f) => f.type === 'persona.answer').at(-1)).toEqual({ type: 'persona.answer', id: 10, allow: true, session: false });

    // What was allowed is under the persona it is for, and can be turned down there.
    const id = t.personas.store.list()[0]!.id;
    t.personas.frame({
      type: 'persona.state',
      running: [],
      put_away: [],
      approvals: [{ persona_id: id, persona_name: 'New persona', rev: 1, digest: 'd1', peer: 'self', peer_name: 'you', session: false, mode: 'auto' } as never],
      modes: { oc: MODES },
    } as StateMessage);
    t.personas.actions.open({ at: 'edit', id, tab: 'permissions' });
    press('personas', 'Accept edits');
    expect(t.sent.at(-1)).toEqual({ type: 'persona.permissions', persona_id: id, digest: 'd1', peer: 'self', on: true, mode: 'acceptEdits', offer: 'oc' });
  });

  it('creates a valid GUPPI persona from the template button and opens the editor', async () => {
    const t = await page();
    t.personas.frame({
      type: 'persona.offers',
      offers: {
        agents: [{ id: 'oc', name: 'OpenCode', models: [] }],
        voices: [{ id: 'kokoro-tts', name: 'kokoro-tts', voices: ['af_heart', 'bm_george', 'am_onyx', 'am_fenrir'] }],
        mcp: [],
        room_tools: [],
      },
    });
    t.personas.open();
    newPersona('GUPPI');
    const [created] = t.personas.store.list() as Array<{
      name: string;
      color?: string;
      voice?: { owner: string; offer: string; voice?: string };
      instructions: string;
    }>;
    expect(created?.name).toBe('GUPPI');
    expect(created?.color).toBe('#2ec4b6');
    expect(created?.voice).toEqual({ owner: created?.voice?.owner, offer: 'kokoro-tts', voice: 'bm_george' });
    expect(created?.instructions).toContain(CHARACTER_OPENING);
    expect((shown.get('personas')!.content as UiContent).title).toBe('GUPPI');
  });

  it('updates an existing GUPPI persona in place and surfaces Refresh at the top', async () => {
    const t = await page();
    t.personas.frame({
      type: 'persona.offers',
      offers: {
        agents: [{ id: 'oc', name: 'OpenCode', models: ['m1'], efforts: ['high'] }],
        voices: [{ id: 'kokoro-tts', name: 'kokoro-tts', voices: ['af_heart', 'bm_george', 'am_onyx', 'am_fenrir'] }],
        mcp: [],
        room_tools: [{ id: 'panel', label: 'Its panel' }],
      },
    } as never);
    const stored = t.personas.store.put({
      id: 'guppi-old',
      rev: 0,
      name: 'GUPPI',
      instructions: 'Old instructions',
      agent: { owner: 'me', offer: 'oc', model: 'm1', effort: 'high' },
      voice: { owner: 'me', offer: 'kokoro-tts', voice: 'af_heart' },
      room_tools: ['panel'],
      mcp: [{ owner: 'me', offer: 't3', tools: ['t3_thread_list'] }],
    } as never);
    t.personas.frame({
      type: 'persona.state',
      running: [{ id: stored.id, name: 'GUPPI', rev: stored.rev, convo: 'c1' }],
      put_away: [],
      approvals: [],
    } as StateMessage);
    t.personas.actions.open({ at: 'edit', id: stored.id });
    t.personas.open();
    press('personas', 'Update from GUPPI template');

    const updated = t.personas.store.get(stored.id) as {
      id: string;
      rev: number;
      agent: { owner: string; offer: string; model?: string; effort?: string };
      voice?: { owner: string; offer: string; voice?: string };
      mcp: Array<{ owner: string; offer: string; tools: string[] }>;
      color?: string;
    };
    expect(updated.id).toBe('guppi-old');
    expect(updated.rev).toBe(stored.rev + 1);
    expect(updated.agent).toEqual({ owner: 'me', offer: 'oc', model: 'm1', effort: 'high' });
    expect(updated.voice).toEqual({ owner: 'me', offer: 'kokoro-tts', voice: 'bm_george' });
    expect(updated.mcp).toEqual([{ owner: 'me', offer: 't3', tools: ['t3_thread_list'] }]);
    expect(updated.color).toBe('#2ec4b6');

    t.personas.refreshFor('c1');
    expect(buttons((shown.get('personas')!.content as UiContent).dialog ?? []).map((x) => x.label)).toContain('Refresh GUPPI now');
    t.personas.actions.closeRefresh();
    t.personas.actions.open({ at: 'edit', id: stored.id });

    const revAfterUpdate = updated.rev;
    press('personas', 'Update from GUPPI template');
    expect(t.personas.store.get(stored.id)?.rev).toBe(revAfterUpdate);
  });

  it('exposes personaOf, editFor, instancesFor, and refreshFor for running instances including Assistant', async () => {
    const t = await page();
    const stored = t.personas.store.put({
      id: 'guppi-1',
      rev: 0,
      name: 'GUPPI',
      instructions: 'Be brief.',
      agent: { owner: 'me', offer: 'oc' },
      room_tools: [],
      mcp: [],
    });
    t.personas.frame({
      type: 'persona.state',
      running: [
        { id: stored.id, name: 'GUPPI', rev: stored.rev, convo: 'c1' },
        { id: 'player-assistant', name: 'Assistant', rev: 1, convo: 'c2' },
      ],
      put_away: [],
      approvals: [],
      assistant: { id: 'player-assistant', rev: 1, name: 'Assistant', instructions: 'The lobby’s.', agent: { owner: 'self', offer: 'oc' }, room_tools: [], mcp: [] },
    } as StateMessage);

    expect(t.personas.personaOf(undefined)).toBeNull();
    expect(t.personas.personaOf('missing')).toBeNull();
    expect(t.personas.personaOf('c2')).toEqual({ id: 'player-assistant', name: 'Assistant', outdated: false, canRefresh: true });
    expect(t.personas.personaOf('c1')).toEqual({ id: 'guppi-1', name: 'GUPPI', outdated: false, canRefresh: true });

    // Up-to-date instances can still open the inline Refresh dialog.
    t.personas.refreshFor('c1');
    expect(buttons((shown.get('personas')!.content as UiContent).dialog ?? []).map((x) => x.label)).toContain('Refresh GUPPI now');
    t.personas.actions.closeRefresh();

    t.personas.editFor('c1');
    expect((shown.get('personas')!.content as UiContent).title).toBe('GUPPI');

    t.personas.instancesFor('c1');
    expect((shown.get('personas')!.content as UiContent).chips?.find((c) => c.on)?.id).toBe('instances');

    t.personas.store.put({ ...stored, name: 'GUPPI', instructions: 'Updated.' });
    expect(t.personas.personaOf('c1')).toEqual({ id: 'guppi-1', name: 'GUPPI', outdated: true, canRefresh: true });

    t.personas.refreshFor('c1');
    expect((shown.get('personas')!.content as UiContent).title).toBe('GUPPI');
    expect((shown.get('personas')!.content as UiContent).dialog).toBeDefined();
  });
});

describe('conversations from before there were only personas', () => {
  it('become instances of a persona called Helper, once', async () => {
    const t = await page();
    const state = { type: 'persona.state', running: [], put_away: [], approvals: [], plain: ['oc'] } as unknown as StateMessage;
    t.personas.frame(state);
    t.personas.frame(state);
    expect(t.personas.store.list().map((p) => p.name)).toEqual(['Helper']);
    expect(t.sent.filter((f) => (f.type as string) === 'persona.adopt')).toHaveLength(1);
  });
});

describe('instances that were in the room when the page was left', () => {
  const stood = (instance: string) => ({ instance, persona: { id: 'scout', rev: 0, name: 'Scout', instructions: '', agent: { owner: 'me', offer: 'oc' }, room_tools: [], mcp: [] }, name: 'Scout', title: '', live: true });
  const state = { type: 'persona.state', running: [], put_away: [stood('c12'), stood('c3')], approvals: [] } as unknown as StateMessage;
  const starts = (sent: PageMessage[]) => sent.filter((f) => f.type === 'persona.start').map((f) => (f as { instance?: string }).instance);

  it('are asked for once the link is up, in the order they were made', async () => {
    const t = await page();
    // The host tells of them while the link is still coming up.
    t.personas.bridge(false);
    t.personas.frame(state);
    expect(starts(t.sent)).toEqual([]);
    t.personas.bridge(true);
    t.personas.frame(state);
    t.personas.frame(state);
    expect(starts(t.sent)).toEqual(['c3', 'c12']);
  });

  it('are asked for once more when what they run on comes on offer only later', async () => {
    const t = await page();
    const offers = (...ids: string[]) =>
      ({ type: 'persona.offers', offers: { agents: ids.map((id) => ({ id, name: id, models: [] })), voices: [], mcp: [], room_tools: [] } }) as unknown as BridgeMessage;
    t.personas.bridge(true);
    // The page's own bridge is there; the one that has the agent is not reached yet.
    t.personas.frame(offers());
    t.personas.frame(state);
    expect(starts(t.sent)).toEqual(['c3', 'c12']);
    // Its offer alone is enough: the host tells the instances again only when they changed.
    t.personas.frame(offers('oc'));
    expect(starts(t.sent)).toEqual(['c3', 'c12', 'c3', 'c12']);
    t.personas.frame(offers('oc'));
    t.personas.frame(state);
    expect(starts(t.sent)).toHaveLength(4);
  });
});

describe('the Assistant’s own page', () => {
  const assistant = { id: 'player-assistant', rev: 1, name: 'Assistant', instructions: 'The lobby’s.', agent: { owner: 'self', offer: 'oc' }, room_tools: [], mcp: [] };

  it('opens from the list, and sends what is chosen there to the page’s own host alone', async () => {
    const sendPeer = vi.fn();
    const t = await page({ sendPeer });
    t.personas.frame({
      type: 'persona.offers',
      offers: { agents: [{ id: 'oc', name: 'OpenCode', models: ['m1', 'm2'], efforts: ['low', 'high'] } as never], voices: [], mcp: [], room_tools: [] },
    });
    t.personas.frame({ type: 'persona.state', running: [], put_away: [], approvals: [], assistant, assistant_mode: 'auto', modes: { oc: MODES } } as StateMessage);
    t.personas.open();
    press('personas', 'Edit');
    await vi.waitFor(() => expect((shown.get('personas')!.content as UiContent).title).toBe('Persona: Assistant'));
    const before = sendPeer.mock.calls.length;
    press('personas', 'high');
    item('m2').press!();
    t.personas.actions.open({ at: 'edit', id: assistant.id, tab: 'permissions' });
    expect(buttons((shown.get('personas')!.content as UiContent).children).filter((b) => (b as { style?: string }).style === 'primary').map((b) => b.label)).toContain('Auto');
    press('personas', 'Manual');
    expect(t.sent.slice(-3)).toEqual([
      { type: 'persona.assistant', agent: { offer: 'oc', effort: 'high' } },
      { type: 'persona.assistant', agent: { offer: 'oc', model: 'm2' } },
      { type: 'persona.permissions', persona_id: 'player-assistant', digest: '', peer: 'self', on: true, mode: 'default', offer: 'oc' },
    ]);
    // It is not one of the shared personas: nothing is kept with them, and the other player is told nothing.
    expect(t.personas.store.list()).toEqual([]);
    expect(sendPeer.mock.calls.length).toBe(before);
  });

  it('calls it from the list with a button of its own', async () => {
    const t = await page();
    t.personas.frame({ type: 'persona.state', running: [], put_away: [], approvals: [], assistant } as StateMessage);
    t.personas.open();
    press('personas', 'Call');
    expect(t.sent.at(-1)).toMatchObject({ type: 'persona.start', persona: { id: 'player-assistant' } });
  });
});
