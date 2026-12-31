/**
 * Which voice each agent speaks in: the one it chose for itself (`lobby_voice`), else its persona's, else
 * the player's usual one. A choice is the agent's alone, changes no persona and lasts as long as the page.
 */
import type { AgentRef } from '../../world/agentChat.ts';
import type { MinimalBridgePrefs, SpeechCallbacks, SpeechHost } from '../contracts.ts';
import type { OfferCatalog } from '../offerCatalog.ts';
import { offerId } from '../personaStage.ts';
import type { MinimalPersonaHost } from '../personas.ts';
import { spokenText } from './spokenText.ts';

export interface AgentVoicesOptions {
  speech: Pick<SpeechHost, 'speak' | 'stopSpeaking'>;
  catalog: Pick<OfferCatalog, 'offers' | 'refresh'>;
  prefs: () => MinimalBridgePrefs;
  play: SpeechCallbacks['play'];
  /** Null for a page without personas. */
  personas: () => Pick<MinimalPersonaHost, 'speak' | 'voiceOffer'> | null;
  /** Shows the player a line of the agent's that is not spoken: why its voice is not heard. */
  tell?: (text: string, agent: AgentRef, convo?: string) => void;
}

export interface AgentVoices {
  aloud: (text: string, agent: AgentRef, convo?: string) => void;
  /**
   * Cuts it off (`key`: its conversation, or else its agent): what waits or is being made is not said. With
   * `untilTurn`, nor is anything further, until `unhush`: for a turn that is still winding down.
   */
  hush(key: string, untilTurn: boolean): void;
  unhush(key: string): void;
  /** The usual voice could not say something of this agent's: the player is shown why. */
  failed(error: unknown, about: { agent?: AgentRef; convo?: string }): void;
  /** Chooses `voice` for the caller ("": its usual one again; none: nothing changes) and says how it stands. */
  choose(caller: { id: string; convo?: string }, voice?: string): Promise<{ voice: string | null; voices: string[] }>;
}

const warn = (what: string) => (error: unknown): void => console.warn(`[vr-lobby] ${what}`, error);

/** A conversation keeps its choice whatever its agent is called; a program of its own has its id. */
const keyOf = (id: string, convo?: string): string => convo ?? id;

/** The same reason is not shown again so soon: a long answer fails once for each of its sentences. */
const SAME_REASON_MS = 60_000;

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/\p{Cc}+/gu, ' ').slice(0, 300);

export function createAgentVoices({ speech, catalog, prefs, play, personas, tell }: AgentVoicesOptions): AgentVoices {
  const told = new Map<string, { text: string; at: number }>();
  const show = (text: string, agent: AgentRef | undefined, convo?: string): void => {
    if (!agent || !tell) return;
    const key = keyOf(agent.id, convo);
    const last = told.get(key);
    if (last?.text === text && Date.now() - last.at < SAME_REASON_MS) return;
    told.set(key, { text, at: Date.now() });
    tell(text, agent, convo);
  };

  const chosen = new Map<string, string>();
  const hushed = new Set<string>();
  /** How often each was cut off: a sound asked for before the last time is not played. */
  const cuts = new Map<string, number>();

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
      cuts.set(key, (cuts.get(key) ?? 0) + 1);
      speech.stopSpeaking(key);
    },
    unhush: (key) => void hushed.delete(key),
    failed: (error, about) => show(`(You cannot hear me: ${reasonOf(error)})`, about.agent, about.convo),

    aloud: (text, agent, convo) => {
      const key = keyOf(agent.id, convo);
      if (hushed.has(key)) return;
      const cut = cuts.get(key);
      const voice = chosen.get(keyOf(agent.id, convo));
      const about = { agent, ...(convo !== undefined ? { convo } : {}) };
      const usually = (): void => void speech.speak(text, about, voice).catch(warn('it could not be spoken'));
      const host = personas();
      if (convo === undefined || !host) return usually();
      const spoken = spokenText(text);
      if (!spoken) return;
      const own = host.speak(convo, spoken, voice);
      if (!own) return usually();
      void own.then(
        async (sound) => {
          if (cuts.get(key) !== cut) return;
          if (sound.audio_b64 && sound.mime) await play({ audio_b64: sound.audio_b64, mime: sound.mime, agent, convo }).catch(warn('a persona could not be heard'));
        },
        // Its voice's source is gone or does not speak: heard in the usual voice rather than not at all.
        (error: unknown) => {
          warn('a persona’s own voice failed')(error);
          show(`(My own voice is not working, so you hear the usual one: ${reasonOf(error)})`, agent, convo);
          if (cuts.get(key) !== cut) return;
          void speech.speak(text, about).catch(warn('it could not be spoken'));
        },
      );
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
