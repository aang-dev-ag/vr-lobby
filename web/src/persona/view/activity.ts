/** Everything every agent of this page was asked, said, did and was asked leave for, the newest first. */
import { Button, Transcript, Window, type BarButton, type TranscriptLine, type UiContent, type UiElement } from '../../ui/elements.ts';
import type { ActivityKind } from '../agentSetup.ts';
import type { ActivityShow, PanelActions, PanelModel, Screen } from './model.ts';

export const ACTIVITY_PAGE = 40;

const SHOWN: Record<Exclude<ActivityShow, 'wire'>, readonly ActivityKind[]> = {
  all: ['asked', 'said', 'did', 'permission'],
  talk: ['asked', 'said'],
  did: ['did', 'permission'],
};
const VERB: Record<ActivityKind, string> = { asked: 'was asked', said: 'said', did: 'did', permission: 'asked you' };

const clock = (at: number): string => new Date(at).toLocaleTimeString([], { hour12: false });

export function activityView(m: PanelModel, a: PanelActions, at: Extract<Screen, { at: 'activity' }>): UiContent {
  const chip = (id: ActivityShow, label: string): BarButton => ({
    id, label, on: at.show === id, ...(at.show === id ? { style: 'primary' as const } : {}), press: () => a.open({ ...at, show: id }),
  });
  const lines: TranscriptLine[] = [];
  let shown = 0;
  let more = false;
  if (at.show === 'wire') {
    const newest = [...m.wire].reverse();
    more = newest.length > at.limit;
    for (const l of newest.slice(0, at.limit)) {
      lines.push({ kind: 'who', text: `${clock(l.at_ms)}  ${l.to ? '→' : '←'} ${l.who}`, tone: l.to ? 'user' : 'agent' }, { kind: 'log', text: l.text });
    }
    shown = lines.length;
  } else {
    const kinds = SHOWN[at.show];
    const of = m.activity.filter((l) => kinds.includes(l.what));
    more = of.length > at.limit || m.activityMore;
    for (const l of of.slice(0, at.limit)) {
      lines.push(
        { kind: 'who', text: `${clock(l.at_ms)}  ${l.who} ${VERB[l.what]}`, tone: l.what === 'asked' ? 'user' : l.what === 'permission' ? 'warn' : 'agent' },
        { kind: l.what === 'did' || l.what === 'permission' ? 'log' : 'text', text: l.text },
      );
    }
    shown = lines.length;
  }
  const out: UiElement[] = [Transcript(lines, 'Nothing has happened yet.')];
  if (more && shown > 0) out.push(Button('Show older', () => a.open({ ...at, limit: at.limit + ACTIVITY_PAGE })));
  return {
    ...Window('Activity', out),
    subtitle: at.show === 'wire' ? 'Raw ACP messages since the page was loaded' : 'All your personas, the newest first',
    bar: [{ id: 'back', label: '‹ All', press: () => a.open({ at: 'list' }) }],
    chips: [chip('all', 'Everything'), chip('talk', 'Talk'), chip('did', 'Tools and asks'), { ...chip('wire', 'Raw ACP'), ownerOnly: true as const }],
  };
}
