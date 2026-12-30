/**
 * What the persona windows show, from the state alone: the reusable parts (ui/elements.ts) and what
 * pressing them asks for. Every string from a persona, an offer or the other player is drawn as text.
 */
import type { UiContent } from '../ui/elements.ts';
import { cleanUp } from './view/cleanUp.ts';
import { instance } from './view/instance.ts';
import { list } from './view/list.ts';
import type { PanelActions, PanelModel } from './view/model.ts';
import { persona } from './view/persona.ts';
import { ASSISTANT_ID } from './instances.ts';

export { approvalWindow } from './view/approval.ts';
export { wholeText, type CleanUp, type FieldId, type PanelActions, type PanelModel, type Screen, type Tab } from './view/model.ts';

/** The window for the screen the model is on; the list where what it was about is gone. */
export function personaPanel(m: PanelModel, a: PanelActions): UiContent {
  const at = m.screen;
  if (at.at === 'cleanup') return cleanUp(m, a, at);
  if (at.at === 'list') return list(m, a);
  const of = at.id === ASSISTANT_ID ? m.assistant : m.personas.find((p) => p.id === at.id);
  if (!of) return list(m, a);
  if (at.at === 'edit') return persona(m, a, of, at.tab ?? (at.id === ASSISTANT_ID ? 'brain' : 'who'), at.deleting === true);
  return instance(m, a, of, at) ?? persona(m, a, of, 'room', false);
}
