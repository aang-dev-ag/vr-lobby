/**
 * What the persona windows show, from the state alone: the reusable parts (ui/elements.ts) and what
 * pressing them asks for. Every string from a persona, an offer or the other player is drawn as text.
 */
import type { UiContent } from '../ui/elements.ts';
import { activityView } from './view/activity.ts';
import { cleanUp } from './view/cleanUp.ts';
import { inspectView } from './view/inspect.ts';
import { instance } from './view/instance.ts';
import { list, newPersona } from './view/list.ts';
import type { PanelActions, PanelModel } from './view/model.ts';
import { persona } from './view/persona.ts';
import { withRefreshDialog } from './view/refreshDialog.ts';
import { theirs } from './view/theirs.ts';

/** The Assistant's own page, fetched when it is first opened: the first chunk of the page has no room for it. */
let assistantPage: typeof import('./view/assistant.ts').assistantPage | undefined;
export const loadAssistantPage = async (): Promise<void> => {
  assistantPage ??= (await import('./view/assistant.ts')).assistantPage;
};

export { approvalWindow } from './view/approval.ts';
export { wholeText, type CleanUp, type FieldId, type PanelActions, type PanelModel, type Screen, type Tab } from './view/model.ts';

/** The window for the screen the model is on, wrapped with the inline Refresh dialog whenever one is open. */
export function personaPanel(m: PanelModel, a: PanelActions): UiContent {
  return withRefreshDialog(screenContent(m, a), m.refreshDialog, a);
}

function screenContent(m: PanelModel, a: PanelActions): UiContent {
  const at = m.screen;
  if (at.at === 'cleanup') return cleanUp(m, a, at);
  if (at.at === 'activity') return activityView(m, a, at);
  if (at.at === 'list') return list(m, a);
  if (at.at === 'new') return newPersona(a);
  const own = m.assistant?.id === at.id ? m.assistant : undefined;
  const of = own ?? m.personas.find((p) => p.id === at.id);
  if (!of) return list(m, a);
  // The assistant is the lobby's own wording: only what it runs on is chosen, on a page of its own.
  if (own && at.at === 'edit') return assistantPage?.(m, a, own, at) ?? list(m, a);
  if (at.at === 'inspect') return inspectView(m, a, of, at);
  if (at.at === 'edit') return persona(m, a, of, at.tab ?? 'identity', at.deleting === true, at.removing);
  if (at.at === 'theirs') return theirs(m, a, of, at) ?? persona(m, a, of, 'instances', false);
  return instance(m, a, of, at) ?? (own ? list(m, a) : persona(m, a, of, 'instances', false));
}
