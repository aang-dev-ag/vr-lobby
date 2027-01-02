import { describe, expect, it } from 'vitest';
import type { AgentInfo } from '../agentChat.ts';
import { TALK_CONE_DEG, TALK_RANGE_M, chooseTalk, facedPuppet, friendsAgentText, heardOf, listenerName, litBody, nextTalkPick, readTalkPick, talkChoiceOf, type AimCandidate } from './talkAim.ts';
import type { Vec3Tuple } from '../../protocol/packets.ts';
import { getSeatAnchor, rotateY } from '../../avatar/spatialTemplate.ts';
import { freeSpot, surroundingsOf } from '../body/agentBodies.ts';

const HEAD: Vec3Tuple = [0, 1.5, 0];
/** A puppet `dist` metres away, `deg` to the right of straight ahead (-Z). */
const at = (id: string, deg: number, dist: number, own = true, dy = 0): AimCandidate => {
  const a = (deg * Math.PI) / 180;
  return { id, own, pos: [HEAD[0] + Math.sin(a) * dist, HEAD[1] + dy, HEAD[2] - Math.cos(a) * dist] };
};
/** A point given from a player's seat, in the room. */
const inSeat = (seat: number, pos: Vec3Tuple): Vec3Tuple => {
  const { position, yawRad } = getSeatAnchor(seat);
  const turned = rotateY(pos, yawRad);
  return [turned[0] + position[0], turned[1] + position[1], turned[2] + position[2]];
};
const AHEAD: Vec3Tuple = [0, 0, -1];

describe('facedPuppet', () => {
  it('is nobody in an empty room, and nobody when all are behind or far to the side', () => {
    expect(facedPuppet(HEAD, AHEAD, [])).toBeNull();
    expect(facedPuppet(HEAD, AHEAD, [at('p1', 180, 1), at('p2', 90, 1.5), at('p3', TALK_CONE_DEG + 3, 1.5)])).toBeNull();
    expect(facedPuppet(HEAD, [0, 0, 0], [at('p1', 0, 1)])).toBeNull();
  });

  it('is the one puppet within the cone, a little above or below the line of sight too', () => {
    expect(facedPuppet(HEAD, AHEAD, [at('p1', TALK_CONE_DEG - 3, 1.5)])).toMatchObject({ id: 'p1', own: true });
    expect(facedPuppet(HEAD, AHEAD, [at('p1', 0, 1.2, true, -0.3)])?.id).toBe('p1');
    expect(facedPuppet(HEAD, [0, 0, -5], [at('p1', 0, 1.2)])?.id).toBe('p1');
  });

  it('is nobody beyond the range', () => {
    expect(facedPuppet(HEAD, AHEAD, [at('p1', 0, TALK_RANGE_M + 0.1)])).toBeNull();
    expect(facedPuppet(HEAD, AHEAD, [at('p1', 0, TALK_RANGE_M - 0.1)])?.id).toBe('p1');
  });

  it('reaches every place where a new body of either player stands, from both seats', () => {
    const eyes = [0, 1].map((seat) => inSeat(seat, [0, 0, 0]));
    for (const owner of [0, 1]) {
      const taken: Vec3Tuple[] = [];
      for (let i = 0; i < 12; i++) {
        const spot = freeSpot(surroundingsOf(owner, inSeat, [eyes[owner]!, eyes[1 - owner]!], taken));
        taken.push(spot);
        for (const from of eyes) {
          const forward: Vec3Tuple = [spot[0] - from[0], spot[1] - from[1], spot[2] - from[2]];
          expect(facedPuppet(from, forward, [{ id: 'p1', own: false, pos: spot }])?.id).toBe('p1');
        }
      }
    }
  });

  it('is the one nearest the middle of two that stand side by side', () => {
    // As two bodies stand beside their owner: some 30 degrees apart.
    const two = [at('left', -18, 1.1), at('right', 12, 1.1)];
    expect(facedPuppet(HEAD, AHEAD, two)?.id).toBe('right');
    const turned: Vec3Tuple = [-Math.sin(0.3), 0, -Math.cos(0.3)];
    expect(facedPuppet(HEAD, turned, two)?.id).toBe('left');
  });

  it('is the nearer of two that are equally in the middle', () => {
    expect(facedPuppet(HEAD, AHEAD, [at('far', 2, 3), at('near', -5, 1)])?.id).toBe('near');
    // Clearly more in the middle beats nearer.
    expect(facedPuppet(HEAD, AHEAD, [at('far', 2, 3), at('near', -15, 1)])?.id).toBe('far');
  });

  it('takes a puppet right before the player for faced, though its eyes are well off the line', () => {
    expect(facedPuppet(HEAD, AHEAD, [at('p1', 40, 0.4)])?.id).toBe('p1');
    expect(facedPuppet(HEAD, AHEAD, [at('p1', 40, 1.5)])).toBeNull();
  });

  it('says whose the faced puppet is', () => {
    expect(facedPuppet(HEAD, AHEAD, [at('p1', 3, 2, false), at('p1', 20, 1, true)])).toMatchObject({ id: 'p1', own: false });
  });
});

describe('chooseTalk', () => {
  const keyOf = (puppet: string): string | undefined => ({ p1: 'a1', p2: 'c2' })[puppet];

  it('is the faced puppet\'s agent', () => {
    expect(chooseTalk('puppet', null, { id: 'p2', own: true }, keyOf)).toEqual({ kind: 'faced', key: 'c2' });
  });

  it('is the agent talked to before when nobody is faced, or a puppet that is nobody\'s body', () => {
    expect(chooseTalk('puppet', null, null, keyOf)).toEqual({ kind: 'last' });
    expect(chooseTalk('puppet', null, { id: 'p9', own: true }, keyOf)).toEqual({ kind: 'last' });
  });

  it('is nobody when the friend\'s agent is faced', () => {
    // The friend's `p1` is not this player's `p1`.
    expect(chooseTalk('puppet', null, { id: 'p1', own: false }, keyOf)).toEqual({ kind: 'friends', puppet: 'p1' });
  });

  it('is the one pointed at with the hand before the one that is faced', () => {
    expect(chooseTalk('puppet', 'p1', { id: 'p2', own: true }, keyOf)).toEqual({ kind: 'pointed', key: 'a1' });
    expect(chooseTalk('puppet', 'p1', { id: 'p1', own: false }, keyOf)).toEqual({ kind: 'pointed', key: 'a1' });
  });

  it('leaves it to the list when the player chose that, whichever of their own is faced', () => {
    expect(chooseTalk('list', null, { id: 'p2', own: true }, keyOf)).toEqual({ kind: 'list' });
    // The friend's are not in the list: facing is the only way to them.
    expect(chooseTalk('list', null, { id: 'p1', own: false }, keyOf)).toEqual({ kind: 'friends', puppet: 'p1' });
    // Pointing at a body with the hand worked before puppets chose, and still does.
    expect(chooseTalk('list', 'p2', null, keyOf)).toEqual({ kind: 'pointed', key: 'c2' });
  });
});

describe('the wrist menu\'s button', () => {
  const agents: AgentInfo[] = [{ id: 'acp', name: 'Lobby assistant', listening: true }, { id: 'a1', name: 'Builder', listening: true }];

  it('faces puppets unless the list was chosen', () => {
    expect(readTalkPick(null)).toBe('puppet');
    expect(readTalkPick('')).toBe('puppet');
    expect(readTalkPick('list')).toBe('list');
  });

  it('goes from facing through the list as before, and back to facing', () => {
    const seen: string[] = [];
    let state: { pick: 'puppet' | 'list'; target: string | null } = { pick: 'puppet', target: 'a1' };
    for (let i = 0; i < 5; i++) {
      state = nextTalkPick(state.pick, agents, state.target);
      seen.push(`${state.pick}:${state.target}`);
    }
    expect(seen).toEqual(['list:null', 'list:acp', 'list:a1', 'puppet:null', 'list:null']);
  });

  it('goes back to facing from "any agent" when there are no agents, and on from one that has left', () => {
    expect(nextTalkPick('list', [], null)).toEqual({ pick: 'puppet', target: null });
    expect(nextTalkPick('list', agents, 'a7')).toEqual({ pick: 'list', target: 'acp' });
  });
});

describe('a press of the talk control', () => {
  const shown = [
    { actor: { id: 'p1', name: 'Builder', pos: at('', -15, 1.1).pos, agent: true as const }, own: true },
    { actor: { id: 'p2', name: 'Painter', pos: at('', 15, 1.1).pos, agent: true as const }, own: true },
    // A puppet that a script moves is nobody to talk to, though it stands right in front.
    { actor: { id: 'p3', name: 'ball boy', pos: at('', 0, 0.8).pos }, own: true },
    { actor: { id: 'p1', name: 'Scout', pos: at('', 60, 1.5).pos, agent: true as const }, own: false },
  ];
  const keyOf = (puppet: string): string | undefined => ({ p1: 'a1', p2: 'a2' })[puppet];
  const look = (deg: number): { head: Vec3Tuple; forward: Vec3Tuple } => ({ head: HEAD, forward: [Math.sin((deg * Math.PI) / 180), 0, -Math.cos((deg * Math.PI) / 180)] });

  it('is for the agent whose puppet is faced, of two side by side', () => {
    expect(talkChoiceOf('puppet', look(-10), shown, null, keyOf)).toEqual({ kind: 'faced', key: 'a1' });
    expect(talkChoiceOf('puppet', look(12), shown, null, keyOf)).toEqual({ kind: 'faced', key: 'a2' });
  });

  it('is for the agent talked to last when the player faces none, or is not in VR', () => {
    expect(talkChoiceOf('puppet', look(170), shown, null, keyOf)).toEqual({ kind: 'last' });
    expect(talkChoiceOf('puppet', null, shown, null, keyOf)).toEqual({ kind: 'last' });
  });

  it('is for the friend\'s agent when that is faced, and says so where their page cannot pass it on', () => {
    const choice = talkChoiceOf('puppet', look(58), shown, null, keyOf);
    expect(choice).toEqual({ kind: 'friends', puppet: 'p1' });
    expect(friendsAgentText(choice, shown, 'Robin')).toBe('Scout is Robin\'s agent, and their lobby does not pass on what you say to it. It may be an older version.');
    expect(friendsAgentText({ kind: 'friends', puppet: 'p8' }, shown, '')).toBe('That agent is your friend\'s agent, and their lobby does not pass on what you say to it. It may be an older version.');
    expect(friendsAgentText({ kind: 'last' }, shown, 'Robin')).toBeNull();
    expect(friendsAgentText({ kind: 'faced', key: 'a1' }, shown, 'Robin')).toBeNull();
  });

  it('is for the list\'s choice when the player went back to the list, unless the friend\'s is faced', () => {
    expect(talkChoiceOf('list', look(-10), shown, null, keyOf)).toEqual({ kind: 'list' });
    expect(talkChoiceOf('list', look(170), shown, null, keyOf)).toEqual({ kind: 'list' });
    expect(talkChoiceOf('list', null, shown, null, keyOf)).toEqual({ kind: 'list' });
    expect(talkChoiceOf('list', look(58), shown, null, keyOf)).toEqual({ kind: 'friends', puppet: 'p1' });
  });

  it('knows who hears: the agent the press chose, or else the one talked to before', () => {
    expect(heardOf({ kind: 'faced', key: 'a1' }, { name: 'Builder' }, 'Painter')).toEqual({ name: 'Builder', how: 'faced' });
    expect(heardOf({ kind: 'pointed', key: 'a1' }, { name: 'Builder' }, 'Painter')).toEqual({ name: 'Builder', how: 'pointed' });
    expect(heardOf({ kind: 'last' }, null, 'Painter')).toEqual({ name: 'Painter', how: 'last' });
    expect(heardOf({ kind: 'list' }, null, 'any agent')).toEqual({ name: 'any agent', how: 'list' });
    // The faced agent left between the look and the press.
    expect(heardOf({ kind: 'faced', key: 'a1' }, null, 'Painter')).toEqual({ name: 'Painter', how: 'last' });
  });

  it('names who hears, and says when that is not a puppet the player faced', () => {
    expect(listenerName('Builder', 'faced', true)).toBe('Builder');
    expect(listenerName('Builder', 'last', true)).toBe('No puppet faced: Builder');
    expect(listenerName('Builder', 'last', false)).toBe('Builder');
    expect(listenerName('Builder', 'list', true)).toBe('Builder');
  });
});

describe('litBody', () => {
  const idle = { heardBody: null, heardTheirs: false };
  const none = (): null => null;
  it('lights this player’s puppet that the friend is speaking to, unless this player is speaking themselves', () => {
    expect(litBody(idle, null, () => undefined, none, 'p1')).toEqual(['p1', true, false]);
    expect(litBody(idle, { kind: 'faced', key: 'a' }, () => 'p2', none, 'p1')).toEqual(['p1', true, false]);
    expect(litBody({ heardBody: 'p2', heardTheirs: false }, null, () => undefined, none, 'p1')).toEqual(['p2', true, false]);
    expect(litBody(idle, { kind: 'faced', key: 'a' }, () => 'p2', none, null)).toEqual(['p2', false, false]);
    expect(litBody(idle, null, () => undefined, none)).toEqual([null, false, false]);
  });
});
