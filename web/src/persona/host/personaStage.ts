/**
 * What the personas (personas.ts) need of the rest of the page: conversations of the hosted agent to
 * stand in, what this computer can offer, and what it lends to the other player's personas. A persona
 * borrows no MCP tools here: the manifest does not say which endpoint speaks MCP, so none is offered.
 */
import { ASSISTANT_ID } from '../instances.ts';
import type { Offers } from '../messages.ts';
import type { MinimalAcpHost } from '../../agents/host/acp/hostContract.ts';
import { ASSISTANT_GREETING } from './assistant/template.ts';
import type { MinimalBridgePrefs, MinimalTransport } from '../../minimalBridge/contracts.ts';
import { offerId, type OfferCatalog } from './offerCatalog.ts';
export { offerId };
import type { PersonaLender, PersonaStage } from './personas.ts';
import type { SpeechDsp } from '../../speech/dsp.ts';
import { synthesize } from '../../speech/ttsClient.ts';

export interface PersonaStageOptions {
  acp: MinimalAcpHost;
  /** Words from the friend's page were given to a persona: they are a line of its conversation. */
  heard: (convo: string, text: string, from?: string) => number;
  /** The lines of this conversation. */
  history?: PersonaStage['history'];
  /** The turn about to begin in this conversation is its greeting. */
  greeting?: (convo: string) => void;
  /** That line was not delivered. */
  lost: (line: number) => void;
  /** The permission mode the owner's approvals allow this running instance now; null: it asks. */
  modeOf?: (convo: string) => string | null;
  /** Deletes an instance, or all of them (forget.ts). */
  forget?: (convo?: string) => void;
  /** Called once a started instance is registered and state has been published. */
  onReady?: (convo: string) => void;
}

export function createPersonaStage({ acp, heard, lost, modeOf, forget, greeting, history, onReady }: PersonaStageOptions): PersonaStage {
  return {
    async start({ persona, digest }, front, wish) {
      const { offer } = persona.agent;
      let activeConvo: string | undefined;
      const convo = await acp.openPersona(
        acp.providers.providers.find((p) => offerId(p.id) === offer)?.id ?? offer,
        {
          id: persona.id,
          version: digest,
          name: persona.name,
          instructions: persona.instructions,
          model: persona.agent.model,
          effort: persona.agent.effort,
          color: persona.color,
          mode: () => (activeConvo === undefined ? null : (modeOf?.(activeConvo) ?? null)),
          recipe: persona,
        },
        front,
        wish,
      );
      activeConvo = convo;
      // It says it is there when the player adds or calls it, not each time one comes back.
      if (persona.id === ASSISTANT_ID && wish.instance === undefined && wish.refresh === undefined && !wish.summoned) {
        greeting?.(convo);
        acp.prompt(ASSISTANT_GREETING, { convo });
      }
      return convo;
    },
    stop: (convo) => acp.closePersona(convo),
    say(convo, text, from) {
      const line = heard(convo, text, from);
      // The prompt says who it is from, as every other one does (acp/prompts.ts).
      if (!acp.prompt(text, { convo, said: true, player: from === undefined ? 'mine' : 'friend' })) lost(line);
    },
    nameOf: (convo) => acp.agentOf(convo)?.name,
    putAway: () => acp.putAway(),
    ...(history ? { history } : {}),
    state: (convo) => acp.stateOfConvo(convo),
    rename: (convo, name) => acp.rename(convo, name),
    syncModes: () => acp.syncModes(),
    retune: (convo, pick) => acp.retune(convo, pick),
    plain: () => acp.plain().map(offerId),
    adopt: (offer, persona, digest) => {
      const source = acp.plain().find((s) => offerId(s) === offer);
      if (source !== undefined) acp.adopt(source, { id: persona.id, version: digest, recipe: persona });
    },
    ...(forget ? { forget } : {}),
    ...(onReady ? { ready: onReady } : {}),
  };
}

/** What this player's computer can offer a persona, from what the manifest has and the player chose. */
export function personaOffers(
  agents: readonly string[],
  prefs: MinimalBridgePrefs,
  catalog?: OfferCatalog,
): Pick<Offers, 'agents' | 'voices' | 'mcp'> {
  if (catalog) return catalog.offers(agents);
  const { tts, model, effort } = prefs;
  return {
    agents: agents.map((id) => ({
      id: offerId(id),
      name: id,
      models: id === prefs.agent && model !== undefined ? [model] : [],
      ...(id === prefs.agent && effort !== undefined ? { efforts: [effort] } : {}),
    })),
    voices: tts ? [{ id: offerId(tts.source), name: tts.source, voices: tts.voice !== undefined ? [tts.voice] : [] }] : [],
    mcp: [],
  };
}

export function createPersonaLender(options: {
  transport: MinimalTransport;
  dsp: SpeechDsp;
  prefs: () => MinimalBridgePrefs;
  catalog?: OfferCatalog;
}): PersonaLender {
  return {
    async speak(offer, voice, text) {
      const fromCatalog = options.catalog?.voicePrefs(offer);
      const { tts } = options.prefs();
      const target = fromCatalog ?? (tts && offerId(tts.source) === offer ? tts : null);
      if (!target) throw new Error('that voice is not offered');
      return synthesize({ transport: options.transport, dsp: options.dsp, prefs: target, text, voice: voice ?? target.voice });
    },
    async tool(offer, tool, args) {
      if (!options.catalog) throw new Error('no tools are offered here');
      return options.catalog.callMcpTool(offer, tool, args);
    },
  };
}
