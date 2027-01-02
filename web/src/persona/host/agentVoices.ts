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

type PersonaVoices = Pick<MinimalPersonaHost, 'speak' | 'voiceOffer'> & {
  hasVoice?: (convo: string, voice?: string) => boolean;
};

export interface AgentVoicesOptions {
  speech: Pick<SpeechHost, 'speak' | 'speakChunks' | 'stopSpeaking'>;
  catalog: Pick<OfferCatalog, 'offers' | 'refresh'>;
  prefs: () => MinimalBridgePrefs;
  /** Null for a page without personas. */
  personas: () => PersonaVoices | null;
  /** Leaves the player a line saying why a voice is not the one they expect (hosts.ts, `voiceNote`). */
  unspoken?: SpeechCallbacks['unspoken'];
  /** Tells the page that an agent's puppet is speaking, until what it gives back is called (world/puppets/puppetSpeech.ts). */
  saying?: SpeechCallbacks['saying'];
}

export interface SpokenTurn {
  push(piece: string): void;
  finish(): void;
  cancel(): void;
}

export interface AgentVoices {
  aloud: (text: string, agent: AgentRef, convo?: string) => void;
  /** Starts an incremental spoken turn so sentence 1 starts playing while the reply is still streaming. */
  beginStream(agent: AgentRef, convo: string): SpokenTurn;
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

const NOOP_TURN: SpokenTurn = { push() {}, finish() {}, cancel() {} };

export function createAgentVoices({ speech, catalog, prefs, personas, unspoken, saying }: AgentVoicesOptions): AgentVoices {
  /** Why each one's own voice last failed: said once, and again after it worked or the reason changed. */
  const ownFailed = new Map<string, string>();
  const chosen = new Map<string, string>();
  const hushed = new Set<string>();
  /** How often each was cut off: a sound asked for before the last time is not played. */
  const cuts = new Map<string, number>();
  /** Active streaming turns, cancelled when hushed. */
  const activeStreams = new Map<string, () => void>();

  const hasOwn = (host: PersonaVoices | null, convo: string | undefined, voice: string | undefined): boolean =>
    convo !== undefined && host !== null && (host.hasVoice ? host.hasVoice(convo, voice) : host.voiceOffer(convo) !== null);

  const makeProducer = (
    host: PersonaVoices,
    convo: string,
    key: string,
    about: { agent: AgentRef; convo: string },
    voice: string | undefined,
    cut: number | undefined,
  ): SoundProducer => {
    let fellBack = false;
    return async (words) => {
      if (cuts.get(key) !== cut) return null;
      if (fellBack) return 'usual';
      const own = host.speak(convo, words, voice);
      if (!own) {
        fellBack = true;
        return 'usual';
      }
      try {
        const sound = await own;
        ownFailed.delete(key);
        if (cuts.get(key) !== cut) return null;
        return sound.audio_b64 && sound.mime ? { audio_b64: sound.audio_b64, mime: sound.mime } : null;
      } catch (error: unknown) {
        warn('a persona’s own voice failed')(error);
        const why = `Its own voice failed, so you hear the usual one (${reasonOf(error)}).`.slice(0, 300);
        if (ownFailed.get(key) !== why) unspoken?.(why, about);
        ownFailed.set(key, why);
        fellBack = true;
        return cuts.get(key) === cut ? 'usual' : null;
      }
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

  const aloud: AgentVoices['aloud'] = (text, agent, convo) => {
    const key = keyOf(agent.id, convo);
    if (hushed.has(key)) return;
    const cut = cuts.get(key);
    const voice = chosen.get(key);
    const about = { agent, ...(convo !== undefined ? { convo } : {}) };
    const { id, parts } = Sentences.split(text);
    if (!parts.length) return;
    const host = personas();
    if (convo !== undefined && host && hasOwn(host, convo, voice)) {
      const producer = makeProducer(host, convo, key, { agent, convo }, voice, cut);
      const done = saying?.(text, about);
      void speech
        .speakChunks(id, parts, about, undefined, producer)
        .catch(warn('it could not be spoken'))
        .finally(() => done?.(true));
      return;
    }
    // Where no voice is chosen nothing speaks: it is only read over the puppet's head.
    const voiced = prefs().tts !== undefined;
    const done = saying?.(text, about);
    void speech
      .speak(text, about, voice)
      .catch(warn('it could not be spoken'))
      .finally(() => done?.(voiced));
  };

  return {
    hush(key, untilTurn) {
      if (untilTurn) hushed.add(key);
      cuts.set(key, (cuts.get(key) ?? 0) + 1);
      activeStreams.get(key)?.();
      activeStreams.delete(key);
      speech.stopSpeaking(key);
    },
    unhush: (key) => void hushed.delete(key),

    aloud,

    beginStream(agent, convo) {
      if (hushed.has(convo)) return NOOP_TURN;
      activeStreams.get(convo)?.();
      const cut = cuts.get(convo);
      const voice = chosen.get(convo);
      const about = { agent, convo };
      const host = personas();
      const own = Boolean(host && hasOwn(host, convo, voice));
      const hasUsual = prefs().tts !== undefined;
      if (!own && !hasUsual) {
        let raw = '';
        let closed = false;
        const cancel = (): void => {
          if (closed) return;
          closed = true;
          if (activeStreams.get(convo) === cancel) activeStreams.delete(convo);
          raw = '';
        };
        activeStreams.set(convo, cancel);
        return {
          push(piece) {
            if (closed || hushed.has(convo) || cuts.get(convo) !== cut) return;
            raw += piece;
          },
          finish() {
            if (closed) return;
            closed = true;
            if (activeStreams.get(convo) === cancel) activeStreams.delete(convo);
            if (!hushed.has(convo) && cuts.get(convo) === cut && raw.trim()) aloud(raw, agent, convo);
          },
          cancel,
        };
      }

      const sentences = new Sentences();
      const producer = own && host ? makeProducer(host, convo, convo, about, voice, cut) : undefined;
      let closed = false;
      const inFlight: Array<Promise<void>> = [];
      let sayingDone: ((voiced: boolean) => void) | null = null;
      let sayingReleased = false;
      let fullText = '';

      const releaseSaying = (): void => {
        if (sayingReleased || !sayingDone) return;
        sayingReleased = true;
        sayingDone(true);
      };

      const enqueue = (parts: readonly string[]): void => {
        if (!parts.length || closed || cuts.get(convo) !== cut) return;
        sayingDone ??= saying?.(fullText || parts.join(' '), about) ?? null;
        inFlight.push(
          speech
            .speakChunks(sentences.id, parts, about, producer ? undefined : voice, producer)
            .catch(warn('it could not be spoken')),
        );
      };

      const cancel = (): void => {
        if (closed) return;
        closed = true;
        if (activeStreams.get(convo) === cancel) activeStreams.delete(convo);
        releaseSaying();
      };
      activeStreams.set(convo, cancel);

      return {
        push(piece) {
          if (closed || hushed.has(convo) || cuts.get(convo) !== cut) return;
          fullText += piece;
          enqueue(sentences.pushChunks(piece));
        },
        finish() {
          if (closed) return;
          if (!hushed.has(convo) && cuts.get(convo) === cut) enqueue(sentences.flushChunks());
          closed = true;
          if (activeStreams.get(convo) === cancel) activeStreams.delete(convo);
          if (inFlight.length === 0) releaseSaying();
          else void Promise.all(inFlight).finally(releaseSaying);
        },
        cancel,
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
