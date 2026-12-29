/**
 * What the personas (personas.ts) need of the rest of the page: conversations of the hosted agent to
 * stand in, what this computer can offer, and what it lends to the other player's personas. A persona
 * borrows no MCP tools here: the manifest does not say which endpoint speaks MCP, so none is offered.
 */
import { ASSISTANT_ID } from '../persona/instances.ts';
import type { Offers } from '../world/bridgeV2.ts';
import type { MinimalAcpHost } from './acp/slots.ts';
import { ASSISTANT_GREETING } from './assistant/template.ts';
import type { MinimalBridgePrefs, MinimalTransport } from './contracts.ts';
import type { PersonaLender, PersonaStage } from './personas.ts';
import type { SpeechDsp } from './speech/dsp.ts';
import { synthesize } from './speech/ttsClient.ts';

export interface PersonaStageOptions {
  acp: MinimalAcpHost;
  /** The friend's words were given to a persona: they are a line of its conversation. */
  heard: (convo: string, text: string, from: string) => number;
  /** That line was not delivered. */
  lost: (line: number) => void;
}

/**
 * The id a persona names an agent or a voice by. Personas take letters, digits, - and _, at most 24
 * (persona/types.ts, here and on the other player's page), and those of another computer are
 * `mac-bridge/opencode`: they go by their end and a hash of the whole.
 */
export function offerId(source: string): string {
  if (/^[A-Za-z0-9_-]{1,24}$/.test(source)) return source;
  // FNV-1a.
  let hash = 0x811c9dc5;
  for (let i = 0; i < source.length; i++) hash = Math.imul(hash ^ source.charCodeAt(i), 0x01000193) >>> 0;
  return `${source.replace(/[^A-Za-z0-9_-]+/g, '-').slice(-15)}-${hash.toString(16).padStart(8, '0')}`;
}

export function createPersonaStage({ acp, heard, lost }: PersonaStageOptions): PersonaStage {
  return {
    async start({ persona, digest }, front, wish) {
      const { offer } = persona.agent;
      const convo = await acp.openPersona(
        acp.providers.providers.find((p) => offerId(p.id) === offer)?.id ?? offer,
        {
          id: persona.id,
          version: digest,
          name: persona.name,
          instructions: persona.instructions,
          model: persona.agent.model,
          autoApprove: persona.auto_approve === true,
          recipe: persona,
        },
        front,
        wish,
      );
      if (persona.id === ASSISTANT_ID) acp.prompt(ASSISTANT_GREETING, { convo });
      return convo;
    },
    stop: (convo) => acp.closePersona(convo),
    say(convo, text, from) {
      const line = heard(convo, text, from);
      const note = `This was said by ${from}, the other player, not by your player. A question your tools raise is still put to your player.`;
      if (!acp.prompt(text, { convo, notes: [note] })) lost(line);
    },
    nameOf: (convo) => acp.agentOf(convo)?.name,
    putAway: () => acp.putAway(),
  };
}

/** What this player's computer can offer a persona, from what the manifest has and the player chose. */
export function personaOffers(
  agents: readonly string[],
  prefs: MinimalBridgePrefs,
): Pick<Offers, 'agents' | 'voices' | 'mcp'> {
  const { tts, model } = prefs;
  return {
    agents: agents.map((id) => ({ id: offerId(id), name: id, models: id === prefs.agent && model !== undefined ? [model] : [] })),
    voices: tts ? [{ id: offerId(tts.source), name: tts.source, voices: tts.voice !== undefined ? [tts.voice] : [] }] : [],
    mcp: [],
  };
}

export function createPersonaLender(options: {
  transport: MinimalTransport;
  dsp: SpeechDsp;
  prefs: () => MinimalBridgePrefs;
}): PersonaLender {
  return {
    async speak(offer, voice, text) {
      const { tts } = options.prefs();
      if (!tts || offerId(tts.source) !== offer) throw new Error('that voice is not offered');
      return synthesize({ transport: options.transport, dsp: options.dsp, prefs: tts, text, voice: voice ?? tts.voice });
    },
    async tool() {
      throw new Error('no tools are offered here');
    },
  };
}
