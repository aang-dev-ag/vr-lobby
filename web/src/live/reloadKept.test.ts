import { describe, expect, it } from 'vitest';
import { MIC_MUTED_KEY, SHOWN_KEY, createReloadKept } from './reloadKept.ts';

function storage(entries: Record<string, string> = {}) {
  const data = new Map(Object.entries(entries));
  return { data, getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, value) };
}

const refuses = { getItem: (): string => { throw new Error('refused'); }, setItem: (): void => { throw new Error('refused'); } };

describe('what a reload of the page gives back', () => {
  it('the microphone that was switched off is off in the page that follows, in this browser', () => {
    const keys = storage();
    const before = createReloadKept(keys, storage);
    expect(before.micMuted()).toBe(false);
    before.setMicMuted(true);
    expect(createReloadKept(keys, storage).micMuted()).toBe(true);
    before.setMicMuted(false);
    expect(createReloadKept(keys, storage).micMuted()).toBe(false);
    expect(keys.data.get(MIC_MUTED_KEY)).toBe('off');
  });

  it('the screens of the bridge and the agent\'s panel that were showing, in this tab', () => {
    const tab = storage();
    const place = { head: [0, 1.5, 2] as [number, number, number], forward: [0, 0, -1] as [number, number, number] };
    createReloadKept(storage(), () => tab).keepShown({ panel: place, videos: ['desktop', 'desktop', 'second'] });
    expect(createReloadKept(storage(), () => tab).shown()).toEqual({ panel: place, videos: ['desktop', 'second'] });
    // Another tab, or the browser opened another day, starts with nothing in the room.
    expect(createReloadKept(storage(), storage).shown()).toEqual({ panel: null, videos: [] });
    createReloadKept(storage(), () => tab).keepShown({ panel: null, videos: [] });
    expect(createReloadKept(storage(), () => tab).shown()).toEqual({ panel: null, videos: [] });
  });

  it('nothing where what was kept cannot be read, and never throws', () => {
    const read = (text: string) => createReloadKept(storage(), () => storage({ [SHOWN_KEY]: text })).shown();
    expect(read('{')).toEqual({ panel: null, videos: [] });
    expect(read('null')).toEqual({ panel: null, videos: [] });
    expect(read('{"panel":{"head":[1,2],"forward":[0,0,1]},"videos":"desktop"}')).toEqual({ panel: null, videos: [] });
    expect(read('{"panel":{"head":[1,2,null],"forward":[0,0,1]},"videos":[1,"a",{}]}')).toEqual({ panel: null, videos: ['a'] });
    const closed = createReloadKept(refuses, () => { throw new Error('no session storage'); });
    expect(closed.micMuted()).toBe(false);
    expect(closed.shown()).toEqual({ panel: null, videos: [] });
    expect(() => { closed.setMicMuted(true); closed.keepShown({ panel: null, videos: ['a'] }); }).not.toThrow();
  });
});

/**
 * What a live update hands over is what the page has only in memory. Each of it is in this list with what a
 * reload does about it, so that a new field is decided on when it is added and not found out in VR.
 */
const ON_RELOAD: Readonly<Record<string, string>> = {
  role: 'not kept: the connection is made anew, and decides it',
  localPeerId: 'not kept: the connection decides it',
  remotePeerId: 'not kept: the connection decides it',
  localDisplayName: 'kept: vr-lobby.displayName',
  remoteDisplayName: 'not kept: the friend says it',
  remoteMuted: 'not kept: the friend says it',
  remoteSharing: 'not kept: the friend says it',
  micMuted: 'kept: vr-lobby.micMuted (live/reloadKept.ts)',
  gameVoice: 'not kept: the desktop helper says which games run',
  backdrop: 'kept: vr-lobby.backdrop',
  avatarSeq: 'not kept: a counter of the connection',
  agentWanted: 'kept: vr-lobby.gameShelf and vr-lobby.helperOptIn',
  statusText: 'not kept: a status line',
  games: 'kept: vr-lobby.gameShelf and its choices; the lists are read again from the helper and the friend',
  autoJoinPending: 'not kept: the link in the address asks again',
  world: 'kept: the room kind (world/savedRoom.ts); where things were flying is not',
  aiAgent: 'kept: on and pairing in vr-lobby.ai.on and vr-lobby.agent, bodies in vr-lobby.ai.bodyPlaces, the conversations\' windows in vr-lobby.windows.chats (live/keptWindows.ts), panel and videos for the tab (live/reloadKept.ts); the agent chosen from the list is not, its id is the connection\'s',
  worldAssets: 'kept: the asset kind; sounds that were playing are not',
  rules: 'kept: the ruleSet kind (world/rules/keptRules.ts)',
};

const sources = import.meta.glob<string>(['../**/*.ts', '!../**/*.test.ts'], { query: '?raw', import: 'default' });
const fieldsOf = (body: string): string[] => [...body.matchAll(/^ +([A-Za-z]+)\??:/gm)].map((m) => m[1]);

/** The fields of a type that the hand-over is made of, read where the type is declared. */
async function importedFields(handoff: string, type: string): Promise<string[]> {
  const from = new RegExp(`import (?:type )?\\{[^}]*\\b${type}\\b[^}]*\\} from '(\\.\\./[^']+)'`).exec(handoff)?.[1];
  const source = await sources[from ?? '']?.();
  const body = new RegExp(`export interface ${type} \\{\\r?\\n([\\s\\S]*?)\\n\\}`).exec(source ?? '')?.[1];
  if (body === undefined) throw new Error(`the fields of ${type} were not found`);
  // Of the interface itself, not of an object inside it.
  return fieldsOf(body.replace(/^ {4,}.*$/gm, ''));
}

describe('what a live update hands over', () => {
  it('is each accounted for over a reload of the page', async () => {
    const handoff = await sources['./pageHandoff.ts']();
    const [, parts, own] = /export interface AppHandoff [^{]*\{\r?\n {2}state: ([A-Za-z& ]*)\{\r?\n([\s\S]*?)\n {2}\};/.exec(handoff) ?? ['', '', ''];
    const types = parts.split('&').map((name) => name.trim()).filter(Boolean);
    const imported = await Promise.all(types.map((type) => importedFields(handoff, type)));
    const fields = [...imported.flat(), ...fieldsOf(own.replace(/^ {6,}.*$/gm, ''))];
    expect(fields.length).toBeGreaterThan(10);
    expect(fields.filter((field) => !(field in ON_RELOAD))).toEqual([]);
    expect(Object.keys(ON_RELOAD).filter((field) => !fields.includes(field))).toEqual([]);
  });
});
