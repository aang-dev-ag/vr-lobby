/**
 * What the Assistant runs on (docs/PERSONAS.md): the agent in use, with the model and effort its owner chose for
 * it on its page. They are kept in this browser with the other preferences, in the fields the agent in use
 * always had, so that Bridge ▸ Configure ▸ Agent shows and changes the same choice.
 */
import type { AgentOffer } from '../../messages.ts';
import type { MinimalBridgePrefs } from '../../../minimalBridge/contracts.ts';
import { offerId } from '../offerCatalog.ts';
import type { AssistantPick } from './template.ts';

/** `pick` without a model or effort that its agent does not offer: such a one would keep the Assistant from starting. */
export function offeredPick({ offer, model, effort }: AssistantPick, offers: readonly AgentOffer[]): AssistantPick {
  const on = offers.find((o) => o.id === offer);
  return {
    offer,
    ...(model !== undefined && on?.models.includes(model) ? { model } : {}),
    ...(effort !== undefined && on?.efforts?.includes(effort) ? { effort } : {}),
  };
}

/** The pick on the agent `agent`. A model or effort counts only where it was chosen for this agent and is still on offer. */
export function assistantPick(agent: string, prefs: Pick<MinimalBridgePrefs, 'agent' | 'model' | 'effort'>, offers: readonly AgentOffer[]): AssistantPick {
  const { model, effort } = prefs.agent === agent ? prefs : {};
  return offeredPick({ offer: offerId(agent), ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}) }, offers);
}

/** What choosing `pick` on the agent `agent` does to the preferences: a model and effort are of one agent alone. */
export function keepPick(agent: string, pick: AssistantPick): (prefs: MinimalBridgePrefs) => MinimalBridgePrefs {
  return ({ model: _model, effort: _effort, ...before }) => ({
    ...before,
    agent,
    ...(pick.model !== undefined ? { model: pick.model } : {}),
    ...(pick.effort !== undefined ? { effort: pick.effort } : {}),
  });
}
