/**
 * The written answers of the agents the page hosts, said while they are being written. Which turns are said so, and
 * where an answer was when its agent said something for itself, so that the rest of it can be looked at once it is whole.
 */
import type { SpokenTurn } from '../../persona/host/agentVoices.ts';
import { MAX_SAY_CHARS } from '../agentLink.ts';
import type { AgentRef } from '../agentChat.ts';

export interface ReplyVoiceOptions {
  /** Null where nothing speaks it. */
  begin: (agent: AgentRef, convo: string) => SpokenTurn | null;
  /** Whether what this one writes now is for the players to hear, whatever follows it. */
  atOnce: (convo: string) => boolean;
}

interface Reply {
  /** None: the answer is said once it is whole, as far as it was not `heard`. */
  stream: SpokenTurn | null;
  /** So many units of it were given to the voice. */
  heard: number;
  /** So many were written. */
  written: number;
}

export function createReplyVoice({ begin, atOnce }: ReplyVoiceOptions) {
  const replies = new Map<string, Reply>();

  const drop = (convo: string): void => {
    replies.get(convo)?.stream?.cancel();
    replies.delete(convo);
  };

  return {
    piece(convo: string, piece: string, agent: AgentRef, again?: true): void {
      let reply = replies.get(convo);
      if (!reply) {
        // How much was heard before the page was loaded again is not known: all of it is said at the end, rather than some of it never.
        reply = { stream: !again && atOnce(convo) ? begin(agent, convo) : null, heard: 0, written: 0 };
        replies.set(convo, reply);
      }
      // As much as of one that is said at once, and without the space before it, as that is counted.
      const next = (reply.written === 0 ? piece.trimStart() : piece).slice(0, MAX_SAY_CHARS - reply.written);
      reply.written += next.length;
      if (next) reply.stream?.push(next);
    },

    /** Its agent says something for itself: what follows in the answer may only repeat that. */
    leave(convo: string): void {
      const reply = replies.get(convo);
      if (!reply) replies.set(convo, { stream: null, heard: 0, written: 0 });
      else if (reply.stream) {
        reply.heard = reply.stream.leave();
        reply.stream = null;
      }
    },

    /** The answer is whole. */
    take(convo: string): Pick<Reply, 'stream' | 'heard'> {
      const reply = replies.get(convo);
      replies.delete(convo);
      return reply ?? { stream: null, heard: 0 };
    },

    /** What is not heard of it yet is not said. */
    drop,

    dropAll(): void {
      for (const convo of [...replies.keys()]) drop(convo);
    },
  };
}
