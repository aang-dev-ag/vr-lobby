/** What a conversation between personas is (personaTalk.ts): who is in it, whose turn it is and what each has not heard yet. */
import type { Speaker } from '../../persona/friendTalk.ts';
import type { PlayerSide } from '../../ui/guest.ts';

/** So many personas are in one conversation at most: each waits for its turn while the others speak. */
export const MAX_TOGETHER = 4;

/** Somebody to talk to. `name`: as the one that speaks calls it. */
export interface Listener {
  name: string;
  convo?: string;
  friend?: Speaker;
}

export interface Line {
  from: string;
  text: string;
  /** The conversation is over with it. */
  end: boolean;
  /** Who says it has nothing more to say, and the other may have. */
  closing: boolean;
  /** Whose doing it is, as far as it is known here. */
  player?: PlayerSide;
  /** One of the friend's personas said it. */
  theirs?: true;
}

export type Why = 'line' | 'over' | 'player' | 'silent' | 'late' | 'held';

export interface Side extends Listener {
  /** What was said and it has not been given yet: with more than two, it is given all of it when its turn comes. */
  unread: Line[];
  /** Its call that waits for the answer. */
  waiting: ((answer: Why) => void) | null;
  /** It was given a line as a request of its own, and has not answered yet. */
  asked: boolean;
  /** It was given one in its call, and has not answered yet. */
  took: boolean;
  /** How many lines there were when it last spoke: who has been silent for longest speaks next. */
  spoke: number;
  /** It told the other to hang on, and is back. */
  kept?: true;
  /** The last line it heard, in its chat. */
  heardAt?: number;
  /** Who brought it into the conversation, until it was told. */
  invitedBy?: string;
}

export interface Talk {
  id: string;
  /** Two, or more once one was invited. */
  sides: Side[];
  /** Whose turn it is; null: whoever has something to say. */
  next: Side | null;
  /** Who has nothing more to say, by its last line. It is over when the other says so too: what is asked last is answered. */
  leaving: Side | null;
  /** Who is in another conversation and comes back to this one: what was said to it waits. */
  held: Side | null;
  /** A line reached the other, who was free for it: the two are not kept apart any more. */
  going: boolean;
  /** One was invited at some time: the friend's page is told who is in it with every line. */
  grouped: boolean;
  lines: number;
  saidAtMs: number;
  over: boolean;
  /** It began on this page, whose player has the panel of it; the friend is shown that one. */
  ours: boolean;
  /** The lines that are to be said, one after the other. */
  saying: Promise<void>;
}

export const sideFrom = (listener: Listener): Side => ({ ...listener, unread: [], waiting: null, asked: false, took: false, spoke: -1 });

export const sideOf = (talk: Talk, convo: string): Side | undefined => talk.sides.find((s) => s.convo === convo);
export const othersOf = (talk: Talk, side: Side): Side[] => talk.sides.filter((s) => s !== side);
/** The other one of two. */
export const otherOf = (talk: Talk, side: Side): Side => othersOf(talk, side)[0]!;

/** An instance is not known before it has spoken. */
export const sameSpeaker = (a: Pick<Speaker, 'id' | 'instance'>, b: Pick<Speaker, 'id' | 'instance'>): boolean =>
  a.id === b.id && (a.instance === undefined || b.instance === undefined || a.instance === b.instance);
export const sameOne = (a: Listener, b: Listener): boolean => (a.friend && b.friend ? sameSpeaker(a.friend, b.friend) : a.convo !== undefined && a.convo === b.convo);

const silentLongest = (sides: readonly Side[]): Side | null => sides.reduce<Side | null>((first, s) => (first && first.spoke <= s.spoke ? first : s), null);
/** Who speaks after `side`. */
export const nextAfter = (talk: Talk, side: Side): Side | null => silentLongest(othersOf(talk, side));
/** Who speaks where `side` has nothing to say: one that has not had its turn since the last line. */
export const nextInsteadOf = (talk: Talk, side: Side): Side | null => silentLongest(othersOf(talk, side).filter((s) => s.unread.length > 0));

/** Something is there for it, and it is its turn. */
export const ready = (talk: Talk, side: Side): boolean => side.unread.length > 0 && (talk.over || talk.next === side || talk.next === null);

/** A line was said: nobody owes an answer to the one before. */
export const answered = (talk: Talk): void => {
  for (const side of talk.sides) {
    side.asked = false;
    side.took = false;
  }
};

/** Everything it has not heard yet, as one line; with who said what where there were several. */
export function takeUnread(side: Side): Line | null {
  const lines = side.unread;
  const last = lines.at(-1);
  if (!last) return null;
  side.unread = [];
  const several = new Set(lines.map((l) => l.from)).size > 1;
  const friends = lines.some((l) => l.player === 'friend');
  return {
    ...last,
    text: lines.map((l) => (several ? `${l.from}: ${l.text}` : l.text)).join('\n'),
    ...(friends ? { player: 'friend' as const } : {}),
    ...(lines.some((l) => l.theirs) ? { theirs: true as const } : {}),
  };
}

/** "Scout, Billy and Cook". */
export const listed = (names: readonly string[]): string => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);
