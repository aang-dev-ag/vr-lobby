import { describe, expect, it } from 'vitest';
import type { VoiceState } from '../linkFrames.ts';
import { MAX_VOICE_CHOICES, readChoices, syncVoices, withChoice, type Choices, type VoiceBody } from './choices.ts';

const state = (puppets: Record<string, string> = {}, voices: string[] = ['amy', 'alan', 'alba']): VoiceState => ({ available: true, voices, usual: 'amy', puppets });
const scout: VoiceBody = { puppet: 'p1', home: 'convo:abc', name: 'Scout' };
const builder: VoiceBody = { puppet: 'p2', home: 'agent:Builder', name: 'Builder' };
const none = new Map<string, string | null>();

describe('the voices the player chose', () => {
  it('reads only what is sound, and keeps the newest', () => {
    expect(readChoices(null)).toEqual({});
    expect(readChoices('[1]')).toEqual({});
    expect(readChoices(JSON.stringify({ 'convo:a': 'alan', 'convo:b': '../x', 'convo:c': 5, '': 'alan' }))).toEqual({ 'convo:a': 'alan' });
    let choices: Choices = {};
    for (let i = 0; i < MAX_VOICE_CHOICES + 3; i++) choices = withChoice(choices, `h${i}`, 'alan');
    expect(Object.keys(choices)).toHaveLength(MAX_VOICE_CHOICES);
    expect(choices.h0).toBeUndefined();
    expect(withChoice({ a: 'alan' }, 'a', null)).toEqual({});
  });

  it('tells a new bridge or a new body the choice again', () => {
    const first = syncVoices({ state: state(), bodies: [scout, builder], choices: { 'convo:abc': 'alan' }, agreed: none, settling: false });
    expect(first.send).toEqual([{ puppet: 'p1', voice: 'alan' }]);
    expect(first.agreed).toEqual(new Map([['p1', 'alan'], ['p2', null]]));
    // The bridge has it now: nothing more is sent.
    const again = syncVoices({ state: state({ p1: 'alan' }), bodies: [scout, builder], choices: first.choices, agreed: first.agreed, settling: false });
    expect(again.send).toEqual([]);
    expect(again.choices).toEqual({ 'convo:abc': 'alan' });
  });

  it('does not mistake its own unanswered word for an agent’s choice', () => {
    const agreed = new Map<string, string | null>([['p1', 'alan']]);
    const early = syncVoices({ state: state(), bodies: [scout], choices: { 'convo:abc': 'alan' }, agreed, settling: true });
    expect(early.choices).toEqual({ 'convo:abc': 'alan' });
    expect(early.send).toEqual([]);
  });

  it('takes over what an agent chose with puppet_voice, and its going back to the usual voice', () => {
    const agreed = new Map<string, string | null>([['p1', 'alan']]);
    const changed = syncVoices({ state: state({ p1: 'alba' }), bodies: [scout], choices: { 'convo:abc': 'alan' }, agreed, settling: false });
    expect(changed.choices).toEqual({ 'convo:abc': 'alba' });
    expect(changed.send).toEqual([]);
    const back = syncVoices({ state: state(), bodies: [scout], choices: changed.choices, agreed: changed.agreed, settling: false });
    expect(back.choices).toEqual({});
    // A voice an agent gave before the page had any choice is kept from then on.
    const found = syncVoices({ state: state({ p2: 'alba' }), bodies: [builder], choices: {}, agreed: none, settling: false });
    expect(found.choices).toEqual({ 'agent:Builder': 'alba' });
    expect(found.send).toEqual([]);
  });

  it('keeps a choice whose body is away, and one the bridge does not list now', () => {
    const agreed = new Map<string, string | null>([['p1', 'alan']]);
    // The body left: the bridge dropped its voice, and that is no choice of anybody's.
    const away = syncVoices({ state: state(), bodies: [], choices: { 'convo:abc': 'alan' }, agreed, settling: false });
    expect(away.choices).toEqual({ 'convo:abc': 'alan' });
    expect(away.agreed.size).toBe(0);
    const backAgain = syncVoices({ state: state(), bodies: [{ ...scout, puppet: 'p9' }], choices: away.choices, agreed: away.agreed, settling: false });
    expect(backAgain.send).toEqual([{ puppet: 'p9', voice: 'alan' }]);
    const unlisted = syncVoices({ state: state({}, ['amy']), bodies: [scout], choices: { 'convo:abc': 'alan' }, agreed: none, settling: false });
    expect(unlisted.send).toEqual([]);
    expect(unlisted.choices).toEqual({ 'convo:abc': 'alan' });
    // A bridge that lists nothing tries any name.
    expect(syncVoices({ state: state({}, []), bodies: [scout], choices: { 'convo:abc': 'alan' }, agreed: none, settling: false }).send).toHaveLength(1);
  });
});
