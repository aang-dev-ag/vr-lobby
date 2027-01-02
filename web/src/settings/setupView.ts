/** The Setup tab of the config window: every part of the setup with how it stands and one button, and the pages those lead to. */
import { Button, Card, Column, Label, Markdown, Text, type UiElement } from '../ui/elements.ts';
import type { Guide, SetupAct, SetupItem, SetupTone, SetupView } from './setupChecks.ts';
import { GUIDES } from './setupGuides.ts';

/** As wide at the least, in canvas pixels; what is spare goes to the words and the state alike. */
const WORDS_W = 620;
const STATE_W = 400;
const BUTTON_W = 260;

/** The sign before a state (ui/status.ts). What is merely not there gets a plain dot. */
const SIGN: Readonly<Record<SetupTone, string>> = { good: 'done', warn: 'needs-you', bad: 'problem', muted: '' };

const line = (children: readonly UiElement[]): UiElement => ({ type: 'Flex', direction: 'row', children, gap: 16, padding: 0, justify: 'start', align: 'center' });

function itemRow(item: SetupItem, act: (act: SetupAct) => void): UiElement {
  const { button } = item;
  return line([
    { ...Column([Text(item.name), Label(item.what)]), sizing: { width: WORDS_W, grow: 1 } },
    { type: 'Status', activity: SIGN[item.tone], word: item.state, detail: '', tone: item.tone, sizing: { width: STATE_W, grow: 1 } },
    button
      ? ({ ...Button(button.label, () => act(button.act), item.tone === 'bad' || item.tone === 'warn' ? 'primary' : 'normal'), key: `setup.${item.id}`, sizing: { width: BUTTON_W } } as UiElement)
      : { type: 'Spacer', size: BUTTON_W },
  ]);
}

/** `under`: what stands under a row while it is open there, as the field the pairing link is pasted into. */
export function setupRows(view: SetupView, act: (act: SetupAct) => void, under: (item: SetupItem) => readonly UiElement[]): UiElement[] {
  return [
    line([{ ...Text(view.intro), sizing: { grow: 1 } }, { ...Button('Check again', () => act('check')), key: 'setup.check', sizing: { width: BUTTON_W } } as UiElement]),
    ...view.groups.map((group) => Card(group.title, group.items.flatMap((item) => [itemRow(item, act), ...under(item)]))),
  ];
}

export function guidePage(id: Guide, back: () => void, read: (url: string) => void): UiElement[] {
  const { title, text, link } = GUIDES[id];
  return [Button('‹ Back to Setup', back), Card(title, [Markdown(text), Button(link.label, () => read(link.url), 'primary')])];
}
