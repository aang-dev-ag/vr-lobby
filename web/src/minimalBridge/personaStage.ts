/**
 * What the personas (personas.ts) need of the rest of the page: conversations of the hosted agent to
 * stand in, what this computer can offer, and what it lends to the other player's personas. A persona
 * borrows no MCP tools here: the manifest does not say which endpoint speaks MCP, so none is offered.
 */
import type { Offers } from '../world/bridgeV2.ts';
import type { MinimalAcpHost } from './acp/slots.ts';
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

export function createPersonaStage({ acp, heard, lost }: PersonaStageOptions): PersonaStage {
  /** By persona. Null while its conversation is being opened. */
  const open = new Map<string, { convo: string | null }>();

  return {
    async start({ persona }, front) {
      const entry: { convo: string | null } = { convo: null };
      open.set(persona.id, entry);
      const convo = await acp.openPersona(
        persona.agent.offer,
        {
          name: persona.name,
          instructions: persona.instructions,
          model: persona.agent.model,
          autoApprove: persona.auto_approve === true,
        },
        front,
      );
      // Stopped, or started anew, while it was being opened.
      if (open.get(persona.id) !== entry) acp.closePersona(convo);
      else entry.convo = convo;
      return convo;
    },
    stop(personaId) {
      const entry = open.get(personaId);
      open.delete(personaId);
      if (entry?.convo) acp.closePersona(entry.convo);
    },
    say(personaId, text, from) {
      const convo = open.get(personaId)?.convo;
      if (!convo) return;
      const line = heard(convo, text, from);
      const note = `This was said by ${from}, the other player, not by your player. A question your tools raise is still put to your player.`;
      if (!acp.prompt(text, { convo, notes: [note] })) lost(line);
    },
  };
}

/** What this player's computer can offer a persona, from what the manifest has and the player chose. */
export function personaOffers(
  agents: readonly string[],
  prefs: MinimalBridgePrefs,
): Pick<Offers, 'agents' | 'voices' | 'mcp'> {
  const { tts, model } = prefs;
  return {
    agents: agents.map((id) => ({ id, name: id, models: id === prefs.agent && model !== undefined ? [model] : [] })),
    voices: tts ? [{ id: tts.source, name: tts.source, voices: tts.voice !== undefined ? [tts.voice] : [] }] : [],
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
      if (!tts || tts.source !== offer) throw new Error('that voice is not offered');
      return synthesize({ transport: options.transport, dsp: options.dsp, prefs: tts, text, voice: voice ?? tts.voice });
    },
    async tool() {
      throw new Error('no tools are offered here');
    },
  };
}
