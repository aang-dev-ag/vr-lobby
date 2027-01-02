import { describe, expect, it } from 'vitest';
import { WorldError, type WorldEvent } from '../types.ts';
import { matchEvent, parseRules, parseVars, runRule, type RuleEvent } from './tableRules.ts';
import type { Scalar } from './types.ts';

const at = (event: WorldEvent, tags: string[] = [], otherTags: string[] = []): RuleEvent => ({ event, tags, otherTags });
const START = { event: 'start' };

/** The message a table is refused with; '' if it is accepted. */
function refusal(rule: unknown, vars: Record<string, Scalar> = {}): string {
  try {
    parseRules([rule], parseVars(vars));
    return '';
  } catch (err) {
    if (!(err instanceof WorldError)) throw err;
    return err.message;
  }
}

/** Runs the one rule and returns what it did. */
function fire(rule: unknown, vars: Record<string, Scalar>, event: WorldEvent | null = null) {
  const map = parseVars(vars);
  const [parsed] = parseRules([rule], map);
  const acts: Array<[string, unknown]> = [];
  const log: string[] = [];
  runRule(parsed, 0, event, { vars: map, act: (op, args) => acts.push([op, args]), log: (l) => log.push(l) });
  return { vars: Object.fromEntries(map), acts, log };
}

describe('checking a table', () => {
  it.each<[string, unknown, RegExp]>([
    ['no list of actions', { when: START }, /rules\[0\]\.do: must be a list/],
    ['no actions', { when: START, do: [] }, /rules\[0\]\.do: is empty/],
    ['a typo in a rule', { when: START, then: [] }, /rules\[0\]: unknown field "then"; allowed: when, if, do/],
    ['a typo in when', { when: { event: 'enter', ID: 'a' }, do: [{ say: 'x' }] }, /when: unknown field "ID"/],
    ['no event', { when: {}, do: [{ say: 'x' }] }, /when\.event: must be/],
    ['a fast timer', { when: { event: 'timer', every_s: 0.05 }, do: [{ say: 'x' }] }, /every_s: must be .* from 0\.1/],
    ['a timer without a time', { when: { event: 'timer' }, do: [{ say: 'x' }] }, /every_s/],
    ['a time without a timer', { when: { event: 'enter', every_s: 1 }, do: [{ say: 'x' }] }, /only goes with/],
    ['an entity at the start', { when: { event: 'start', id: 'a' }, do: [{ say: 'x' }] }, /has no entity/],
    ['a second entity in a grab', { when: { event: 'grab', other: 'a' }, do: [{ say: 'x' }] }, /no other entity/],
    ['a player in a contact', { when: { event: 'contact', peer_id: 0 }, do: [{ say: 'x' }] }, /has no player/],
    ['a third player', { when: { event: 'grab', peer_id: 2 }, do: [{ say: 'x' }] }, /0 \(the host\) or 1/],
    ['tick', { when: { event: 'tick' }, do: [{ say: 'x' }] }, /for scripts/],
    ['an unknown variable', { when: START, do: [{ add: { points: 1 } }] }, /rules\[0\]\.do\[0\]\.add: no variable "points"; declare it .*there are score/],
    ['an unknown variable in a text', { when: START, do: [{ say: 'Hi {name}' }] }, /do\[0\]\.say: no variable "name"/],
    ['an unknown operator', { when: START, if: [{ var: 'score', op: '=', value: 1 }], do: [{ say: 'x' }] }, /if\[0\]\.op: must be one of ==/],
    ['an order on text', { when: START, if: [{ var: 'score', op: '<', value: 'a' }], do: [{ say: 'x' }] }, /must be a number for "<"/],
    ['two actions in one', { when: START, do: [{ say: 'x', remove: 'a' }] }, /exactly one of .*got "say", "remove"/],
    ['an unknown action', { when: START, do: [{ teleport: 'a' }] }, /got "teleport"/],
    ['a bad patch', { when: START, do: [{ update: { id: 'a', patch: { material: { color: 'red' } } } }] }, /do\[0\]\.update: patch\.material\.color: must be a lower-case/],
    ['a bad patch with a template in it', { when: START, do: [{ update: { id: 'a', patch: { label: { text: '{score}', size: 9 } } } }] }, /patch\.label\.size/],
    ['a number as a template', { when: START, do: [{ spawn: { scale: '{score}' } }] }, /entity\.scale: must be a number/],
    ['a bad spawn', { when: START, do: [{ spawn: { body: { type: 'dynamic' } } }] }, /has a body but no shape/],
    ['a built-in event made up', { when: START, do: [{ emit: { name: 'grab', id: 'a' } }] }, /emit: event\.name: "grab" is a built-in/],
    ['the entity where there is none', { when: START, do: [{ remove: '{id}' }] }, /\{id\} is not there in a "start" event/],
    ['the other in a release', { when: { event: 'release' }, do: [{ remove: '{other}' }] }, /\{other\} is not there/],
    ['an id that is not one', { when: START, do: [{ remove: 'The Ball' }] }, /remove: id: must be 1-48/],
    ['a long text', { when: START, do: [{ say: 'x'.repeat(501) }] }, /1 to 500/],
  ])('refuses %s', (_, rule, message) => expect(refusal(rule, { score: 0 })).toMatch(message));

  it('accepts audio_zone_enter and audio_zone_leave with id, tag and peer_id', () => {
    expect(refusal({ when: { event: 'audio_zone_enter', id: 'quiet', peer_id: 0 }, do: [{ say: 'in' }] })).toBe('');
    expect(refusal({ when: { event: 'audio_zone_leave', tag: 'audio-zone', peer_id: 1 }, do: [{ say: 'out' }] })).toBe('');
    expect(refusal({ when: { event: 'audio_zone_enter', other: 'a' }, do: [{ say: 'x' }] })).toMatch(/no other entity/);
    expect(refusal({ when: { event: 'audio_zone_leave' }, do: [{ say: '{other}' }] })).toMatch(/\{other\} is not there/);
    expect(refusal({ when: START, do: [{ emit: { name: 'audio_zone_enter', id: 'a' } }] })).toMatch(/built-in/);
  });

  it('refuses too much, and nothing', () => {
    const rule = { when: START, do: [{ say: 'x' }] };
    const none = parseVars({});
    expect(() => parseRules(Array(65).fill(rule), none)).toThrow(/has 65 rules, at most 64/);
    expect(() => parseRules([], none)).toThrow(/is empty/);
    expect(() => parseRules('x', none)).toThrow(/must be a list/);
    expect(() => parseRules([{ when: START, do: Array(17).fill({ say: 'x' }) }], none)).toThrow(/at most 16/);
    expect(() => parseRules(Array(64).fill({ when: START, do: Array(16).fill({ say: 'x'.repeat(400) }) }), none)).toThrow(/bytes of JSON/);
    expect(() => parseVars(Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`v${i}`, 0])))).toThrow(/at most 64/);
    expect(() => parseVars({ a: 'x'.repeat(201) })).toThrow(/vars\.a/);
    expect(() => parseVars({ a: { b: 1 } })).toThrow(/vars\.a/);
    expect(() => parseVars({ id: 1 })).toThrow(/taken/);
    expect(() => parseVars({ 'a-b': 1 })).toThrow(/not a valid name/);
    expect(() => parseVars(JSON.parse('{"__proto__":1}'))).toThrow(/not a valid name/);
  });

  it('accepts templates in ids, colours and texts, whatever the variables start as', () => {
    expect(
      refusal(
        {
          when: { event: 'enter', id: 'goal' },
          do: [
            { update: { id: 'light-{n}', patch: { material: { color: '{color}' }, label: { text: '{note}' }, tags: ['{note}'] } } },
            { remove: '{other}' },
            { emit: { name: 'scored-{n}', id: '{id}' } },
          ],
        },
        { n: 1, color: '', note: '' },
      ),
    ).toBe('');
  });
});

describe('matching', () => {
  const enter = at({ name: 'enter', id: 'goal', other: 'ball' }, ['goal'], ['ball', 'red']);
  it.each<[object, boolean]>([
    [{ event: 'enter' }, true],
    [{ event: 'leave' }, false],
    [{ event: 'enter', id: 'goal' }, true],
    [{ event: 'enter', id: 'ball' }, false],
    [{ event: 'enter', other: 'ball' }, true],
    [{ event: 'enter', tag: 'goal', other_tag: 'red' }, true],
    [{ event: 'enter', other_tag: 'blue' }, false],
  ])('%j', (when, yes) => expect(matchEvent(when as never, enter) !== null).toBe(yes));

  it('looks at a contact from both sides, and turns it round for the rule', () => {
    const touch = at({ name: 'contact', id: 'block', other: 'ball' }, ['block'], ['ball']);
    expect(matchEvent({ event: 'contact', id: 'ball' }, touch)?.event).toMatchObject({ id: 'ball', other: 'block' });
    expect(matchEvent({ event: 'contact', tag: 'ball', other_tag: 'block' }, touch)?.event.id).toBe('ball');
    expect(matchEvent({ event: 'contact' }, touch)?.event.id).toBe('block');
    expect(matchEvent({ event: 'contact', id: 'wall' }, touch)).toBeNull();
  });

  it('tells the players apart', () => {
    const grab = at({ name: 'grab', id: 'ball', peer_id: 1 });
    expect(matchEvent({ event: 'grab', peer_id: 1 }, grab)).not.toBeNull();
    expect(matchEvent({ event: 'grab', peer_id: 0 }, grab)).toBeNull();
  });
});

describe('running a rule', () => {
  it.each<[string, Scalar, Scalar, boolean]>([
    ['==', 2, 2, true], ['==', 2, '2', false], ['!=', 2, 3, true], ['<', 2, 3, true], ['<', 3, 3, false],
    ['<=', 3, 3, true], ['>', 4, 3, true], ['>=', 3, 3, true], ['==', true, true, true], ['==', 'red', 'red', true],
  ])('if v %s: %j against %j is %j', (op, have, value, yes) => {
    const { acts } = fire({ when: START, if: [{ var: 'v', op, value }], do: [{ say: 'yes' }] }, { v: have });
    expect(acts.length === 1).toBe(yes);
  });

  it('needs every condition, and compares text with a number to false', () => {
    const rule = { when: START, if: [{ var: 'a', op: '==', value: 1 }, { var: 'b', op: '==', value: 1 }], do: [{ say: 'x' }] };
    expect(fire(rule, { a: 1, b: 2 }).acts).toEqual([]);
    expect(fire({ when: START, if: [{ var: 'a', op: '>', value: 1 }], do: [{ say: 'x' }] }, { a: 'zzz' }).acts).toEqual([]);
  });

  it('carries out its actions in order, each with what the ones before it set', () => {
    const { vars, acts } = fire(
      {
        when: { event: 'enter' },
        do: [
          { add: { score: 1 } },
          { set: { last: '{other}' } },
          { update: { id: 'board', patch: { label: { text: '{score} ({last})', size: 0.2 } } } },
          { remove: '{other}' },
          { physics: { engine: 'none', gravity: [0, 0, 0] } },
        ],
      },
      { score: 1, last: '' },
      { name: 'enter', id: 'goal', other: 'ball' },
    );
    expect(vars).toEqual({ score: 2, last: 'ball' });
    expect(acts).toEqual([
      ['update', { id: 'board', patch: { label: { text: '2 (ball)', size: 0.2 } } }],
      ['remove', 'ball'],
      ['physics', { engine: 'none', gravity: [0, 0, 0] }],
    ]);
  });

  it('puts text in as text: once, and never as code', () => {
    const { acts } = fire({ when: START, do: [{ say: '{a} ${1+1} {b}' }] }, { a: '{b}', b: '$& ${alert(1)}' });
    expect(acts).toEqual([['say', '{b} ${1+1} $& ${alert(1)}']]);
    // Names every object has are not variables.
    expect(refusal({ when: START, do: [{ say: '{constructor}' }] })).toMatch(/no variable "constructor"/);
  });

  it('writes numbers as a person would', () => {
    expect(fire({ when: START, do: [{ add: { n: 0.2 } }, { say: '{n}' }] }, { n: 0.1 }).acts).toEqual([['say', '0.3']]);
  });

  it('says so when a variable cannot take a value', () => {
    const long = fire({ when: START, do: [{ set: { a: '{a}{a}' } }] }, { a: 'x'.repeat(150) });
    expect(long.log[0]).toMatch(/longer than 200/);
    const text = fire({ when: START, do: [{ set: { n: 'two' } }, { add: { n: 1 } }] }, { n: 1 });
    expect(text.log[0]).toMatch(/rules\[0\]\.do\[1\]\.add: "n" is "two"/);
    const huge = fire({ when: START, do: [{ add: { n: 1e308 } }] }, { n: 1.7e308 });
    expect(huge.vars.n).toBe(1.7e308);
  });
});
