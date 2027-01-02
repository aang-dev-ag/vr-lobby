/** The services in Setup: what each side offers, by category, and the page of one service (docs/SERVICES.md). */
import { Button, Card, Item, Label, Text, type UiElement } from '../ui/elements.ts';
import type { Setting } from '../settings/registry.ts';
import { KINDS, type Service } from './catalog.ts';

export interface ServicesModel {
  list: readonly Service[];
  /** What is open: the `ref` of a service for its page, a `ServiceKind` for the list of those, `all` for every one. */
  open: string | null;
  friend: string | null;
}

/** Both sides of a category are this wide, in canvas pixels, and share what is spare. */
const COLUMN_W = 680;
const column = (children: readonly UiElement[]): UiElement => ({ type: 'Flex', direction: 'column', children, gap: 12, padding: 0, justify: 'start', align: 'stretch', sizing: { grow: 1, width: COLUMN_W } });
const columns = (children: readonly UiElement[]): UiElement => ({ type: 'Flex', direction: 'row', children, gap: 24, padding: 0, justify: 'start', align: 'start' });

const about = (service: Service, friend: string): string =>
  [
    service.side === 'friend' ? `Shared by ${friend}` : service.shared ? `Shared with ${friend}` : 'Only you',
    ...(service.isDefault ? ['★ Your default'] : []),
  ].join(' · ');

function overview(model: ServicesModel, show: (ref: string | null) => void): UiElement[] {
  const friend = model.friend ?? 'your friend';
  const one = KINDS.filter(({ kind }) => kind === model.open);
  return (one.length ? one : KINDS).map(({ kind, label, what }) => {
    const side = (mine: boolean): UiElement => {
      const found = model.list.filter((s) => s.kind === kind && (s.side === 'mine') === mine);
      const none = mine ? 'You have none' : model.friend ? `${model.friend} shares none` : 'Nobody is here';
      return column([
        Label(mine ? 'Yours' : model.friend ? `${model.friend}’s` : 'Your friend’s'),
        ...(found.length ? found.map((s): UiElement => Item(s.name, about(s, friend), () => show(s.ref))) : [Text(none, 'muted')]),
      ]);
    };
    return Card(`Services · ${label}: ${what}`, [columns([side(true), side(false)])]);
  });
}

/** `row` draws one setting as the other tabs do. */
export function servicesBody(model: ServicesModel, settings: readonly Setting[], show: (ref: string | null) => void, row: (setting: Setting) => UiElement): UiElement[] {
  const service = model.list.find((s) => s.ref === model.open);
  if (!service) return [Button('‹ Back to Setup', () => show(null)), ...overview(model, show)];
  const own = settings.filter((s) => s.service === service.ref);
  // The words of a speech server are kept for the one in use.
  const words = service.side === 'mine' && service.isDefault && (service.kind === 'stt' || service.kind === 'tts') ? settings.filter((s) => s.key.startsWith(`speech.${service.kind}.`)) : [];
  const groups = new Map<string, Setting[]>();
  for (const setting of [...own, ...words]) groups.set(setting.group, [...(groups.get(setting.group) ?? []), setting]);
  const whose = service.side === 'mine' ? 'Yours' : `${model.friend ?? 'Your friend'}’s`;
  const kind = KINDS.find((k) => k.kind === service.kind)!.label;
  return [
    Button(`‹ Back to ${kind}`, () => show(service.kind)),
    Card(`${service.name} · ${whose} · ${kind}`, [Text(about(service, model.friend ?? 'your friend'), 'muted')]),
    ...[...groups].map(([group, rows]) => Card(group, rows.map(row))),
  ];
}
