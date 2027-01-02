/**
 * Which voice each agent speaks in: the one it chose for itself (`voice_set`), else its persona's, else
 * the player's usual one. A choice is the agent's alone, changes no persona and lasts as long as the page.
 */
import type { AgentRef } from '../../agents/agentChat.ts';
import type { MinimalBridgePrefs, SoundProducer, SpeechCallbacks, SpeechHost } from '../../minimalBridge/contracts.ts';
import type { OfferCatalog } from './offerCatalog.ts';
import { offerId } from './personaStage.ts';
import type { MinimalPersonaHost } from './personas.ts';
import { Sentences } from '../../speech/sentences.ts';

type PersonaVoices = Pick<MinimalPersonaHost, 'speak' | 'voiceOffer' | 'hasVoice'>;

export interface AgentVoicesOptions {
  speech: Pick<SpeechHost, 'speak' | 'answer' | 'stopSpeaking'>;
  catalog: Pick<OfferCatalog, 'offers' | 'refresh'>;
  prefs: () => MinimalBridgePrefs;
  /** Null for a page without personas. */
  personas: () => PersonaVoices | null;
  /** Leaves the player a line saying why a voice is not the one they expect (hosts.ts, `voiceNote`). */
  unspoken?: SpeechCallbacks['unspoken'];
  /** Tells the page that an agent's puppet is speaking, until what it gives back is called (world/puppets/puppetSpeech.ts). */
  saying?: SpeechCallbacks['saying'];
}

/** An answer that is said while it is being written. */
export interface SpokenTurn {
  push(piece: string): void;
  /** It is all written: the rest is said too. */
  finish(): void;
  /** Nothing more is to be said of it here, but what was. Gives how many units of what was written that is. */
  leave(): number;
  /** What is not heard yet is not said. */
  cancel(): void;
}

export interface AgentVoices {
  aloud: (text: string, agent: AgentRef, convo?: string) => void;
  /** An answer whose first sentence is heard while the rest is being written. Null where nothing speaks it. */
  beginStream(agent: AgentRef, convo: string): SpokenTurn | null;
  /**
   * Cuts it off (`key`: its conversation, or else its agent): what waits or is being made is not said. With
   * `untilTurn`, nor is anything further, until `unhush`: for a turn that is still winding down.
   */
  hush(key: string, untilTurn: boolean): void;
  unhush(key: string): void;
  /** Chooses `voice` for the caller ("": its usual one again; none: nothing changes) and says how it stands. */
  choose(caller: { id: string; convo?: string }, voice?: string): Promise<{ voice: string | null; voices: string[] }>;
}

const warn = (what: string) => (error: unknown): void => console.warn(`[vr-lobby] ${what}`, error);

/** A conversation keeps its choice whatever its agent is called; a program of its own has its id. */
const keyOf = (id: string, convo?: string): string => convo ?? id;

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/\p{Cc}+/gu, ' ');

export function createAgentVoices({ speech, catalog, prefs, personas, unspoken, saying }: AgentVoicesOptions): AgentVoices {
  /** Why each one's own voice last failed: said once, and again after it worked or the reason changed. */
  const ownFailed = new Map<string, string>();
  const chosen = new Map<string, string>();
  const hushed = new Set<string>();

  /** The persona's own voice, where it has one that takes the choice its agent made. */
  const ownVoice = (agent: AgentRef, convo: string | undefined): SoundProducer | undefined => {
    const host = personas();
    if (convo === undefined || !host?.hasVoice(convo, chosen.get(convo))) return undefined;
    return async (words) => {
      try {
        const sound = await (host.speak(convo, words, chosen.get(convo)) ?? 'usual');
        if (sound === 'usual') return sound;
        ownFailed.delete(convo);
        return sound.audio_b64 && sound.mime ? { audio_b64: sound.audio_b64, mime: sound.mime } : null;
      } catch (error: unknown) {
        // Its voice's source is gone or does not speak: heard in the usual voice rather than not at all.
        warn('a persona’s own voice failed')(error);
        const why = `Its own voice failed, so you hear the usual one (${reasonOf(error)}).`.slice(0, 300);
        if (ownFailed.get(convo) !== why) unspoken?.(why, { agent, convo });
        ownFailed.set(convo, why);
        return 'usual';
      }
    };
  };

  /** One that failed is not tried again for the rest of the same answer. */
  const untilItFails = (own: SoundProducer): SoundProducer => {
    let failed = false;
    return async (words) => {
      const sound = failed ? 'usual' : await own(words);
      failed ||= sound === 'usual';
      return sound;
    };
  };

  /** The voices of the source that speaks for this conversation; empty where the source lists none. */
  const listed = async (convo?: string): Promise<string[]> => {
    const own = convo === undefined ? null : (personas()?.voiceOffer(convo) ?? null);
    const usual = prefs().tts?.source;
    const offer = own ?? (usual === undefined ? null : offerId(usual));
    if (offer === null) throw Object.assign(new Error('nothing speaks here: your player has no voice set up'), { code: 'unavailable' });
    const find = (): string[] => catalog.offers([]).voices.find((v) => v.id === offer)?.voices ?? [];
    // One voice is the configured one: the server may not have been asked for the others yet.
    if (find().length < 2) await catalog.refresh({ voices: true, mcp: false });
    return find();
  };

  return {
    hush(key, untilTurn) {
      if (untilTurn) hushed.add(key);
      speech.stopSpeaking(key);
    },
    unhush: (key) => void hushed.delete(key),

    aloud(text, agent, convo) {
      const key = keyOf(agent.id, convo);
      if (hushed.has(key)) return;
      const about = { agent, ...(convo !== undefined ? { convo } : {}) };
      const own = ownVoice(agent, convo);
      const { parts } = Sentences.split(text);
      if (own && !parts.length) return;
      // Where no voice is chosen nothing speaks: it is only read over the puppet's head.
      const voiced = own !== undefined || prefs().tts !== undefined;
      const done = saying?.(text, about);
      void (own ? speech.answer(about).say(parts, undefined, untilItFails(own)) : speech.speak(text, about, chosen.get(key)))
        .catch(warn('it could not be spoken'))
        .finally(() => done?.(voiced));
    },

    beginStream(agent, convo) {
      const own = ownVoice(agent, convo);
      if (hushed.has(convo) || (!own && prefs().tts === undefined)) return null;
      const about = { agent, convo };
      const sentences = new Sentences();
      const answer = speech.answer(about);
      const produce = own && untilItFails(own);
      let closed = false;
      const say = (parts: readonly string[]): void => {
        if (!parts.length) return;
        const done = saying?.(parts.join(' '), about);
        void answer
          .say(parts, produce ? undefined : chosen.get(convo), produce)
          .catch(warn('it could not be spoken'))
          .finally(() => done?.(true));
      };
      return {
        push(piece) {
          if (!closed) say(sentences.pushChunks(piece));
        },
        finish() {
          if (!closed) say(sentences.flushChunks());
          closed = true;
        },
        leave() {
          closed = true;
          return sentences.taken;
        },
        cancel() {
          closed = true;
          answer.drop();
        },
      };
    },

    async choose(caller, voice) {
      const key = keyOf(caller.id, caller.convo);
      const voices = await listed(caller.convo);
      if (voice === '') chosen.delete(key);
      else if (voice !== undefined) {
        // A source that lists nothing is tried with any name.
        if (voices.length > 0 && !voices.includes(voice)) {
          throw Object.assign(new Error(`there is no voice "${voice}": the voices are ${voices.join(', ')}`), { code: 'invalid' });
        }
        chosen.set(key, voice);
      }
      return { voice: chosen.get(key) ?? null, voices };
    },
  };
}
