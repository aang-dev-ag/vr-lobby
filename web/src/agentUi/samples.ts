/**
 * Panels and host states to look at and to test with. Used by the preview page and by the tests; nothing in the
 * app loads this.
 */
import { widgetFile, type PanelDoc } from './panelSchema.ts';
import type { Change, HostedAgent } from './types.ts';

/** The panel of these widgets, as an agent writes them; without `rows` each has a row of its own. */
export function panelFrom({ revision = 1, title = 't', rows, widgets }: {
  revision?: number;
  title?: string;
  rows?: string[][];
  widgets: Array<{ id: string; title?: string; root: unknown }>;
}): PanelDoc {
  return {
    revision,
    title,
    layout: { gap: 16, padding: 24, rows: rows ?? widgets.map(({ id }) => [id]) },
    widgets: widgets.map(({ id, ...file }) => {
      const { defaults: _, ...checked } = widgetFile.parse(file);
      return { id, ...checked };
    }),
  };
}

export const TIMER_PANEL = panelFrom({
  revision: 3,
  title: 'kitchen',
  rows: [['timer']],
  widgets: [
    {
      id: 'timer',
      title: 'Kitchen timer',
      root: {
        type: 'column',
        gap: 16,
        children: [
          {
            type: 'row',
            justify: 'between',
            children: [
              { type: 'label', text: 'Pasta' },
              { type: 'status', bind: 'timer.running', on_text: 'running', off_text: 'paused' },
            ],
          },
          { type: 'value', bind: 'timer.remaining', format: 'duration', align: 'center' },
          { type: 'progress', bind: 'timer.remaining', max: { bind: 'timer.total' }, tone: 'live' },
          {
            type: 'row',
            gap: 12,
            children: [
              { type: 'button', id: 'start', label: 'Start', tone: 'primary', grow: 1, action: { kind: 'timer.start', key: 'timer', seconds: 300 } },
              { type: 'button', id: 'pause', label: 'Pause', grow: 1, action: { kind: 'timer.pause', key: 'timer' } },
              { type: 'button', id: 'reset', label: 'Reset', tone: 'danger', grow: 1, action: { kind: 'timer.reset', key: 'timer' } },
            ],
          },
        ],
      },
    },
  ],
});
export const TIMER_STATE = { 'timer.running': true, 'timer.remaining': 187, 'timer.total': 300, 'timer.done': false };

export const COUNTER_PANEL = panelFrom({
  revision: 7,
  title: 'game night',
  rows: [['score', 'sound']],
  widgets: [
    {
      id: 'score',
      title: 'Score',
      root: {
        type: 'column',
        children: [
          { type: 'value', bind: 'score.count', format: 'integer', align: 'center', tone: 'live' },
          {
            type: 'row',
            gap: 12,
            children: [
              { type: 'button', id: 'minus', label: '−1', grow: 1, action: { kind: 'state.add', key: 'score.count', value: -1 } },
              { type: 'button', id: 'plus', label: '+1', tone: 'primary', grow: 1, action: { kind: 'state.add', key: 'score.count', value: 1 } },
            ],
          },
          { type: 'divider' },
          { type: 'row', justify: 'between', children: [{ type: 'text', text: 'Best of three' }, { type: 'badge', text: 'round 2', tone: 'warn' }] },
        ],
      },
    },
    {
      id: 'sound',
      title: 'Sound',
      root: {
        type: 'column',
        children: [
          { type: 'toggle', id: 'mute', bind: 'sound.muted', label: 'Mute effects' },
          { type: 'slider', id: 'volume', bind: 'sound.volume', min: 0, max: 1, step: 0.05, label: 'Volume', format: 'percent' },
          { type: 'text', text: 'Changes apply to the sounds your agent plays in the room.', tone: 'muted', lines: 3 },
        ],
      },
    },
  ],
});
export const COUNTER_STATE = { 'score.count': 12, 'sound.muted': false, 'sound.volume': 0.65 };

const LOREM =
  'A long note that the agent wrote for you, which goes on for rather longer than fits on a line or two and so has to be wrapped and, in the end, cut.';

export const LONG_PANEL = panelFrom({
  revision: 21,
  title: 'everything',
  rows: [['a', 'b'], ['c'], ['d', 'e', 'f'], ['g'], ['h']],
  widgets: [
    { id: 'a', title: 'Notes', root: { type: 'text', text: LOREM, lines: 4 } },
    {
      id: 'b',
      title: 'Styles',
      root: {
        type: 'column',
        children: [
          { type: 'text', text: 'Title text', style: 'title' },
          { type: 'text', text: 'Body text in the warn tone', tone: 'warn' },
          { type: 'text', text: 'a label', style: 'label' },
          { type: 'text', text: 'Centred, danger', tone: 'danger', align: 'center' },
        ],
      },
    },
    {
      id: 'c',
      title: 'Players',
      root: {
        type: 'row',
        gap: 24,
        children: [
          { type: 'column', grow: 1, children: [{ type: 'label', text: 'You' }, { type: 'value', bind: 'p.you', style: 'title' }] },
          { type: 'divider' },
          { type: 'column', grow: 1, children: [{ type: 'label', text: 'Friend' }, { type: 'value', bind: 'p.friend', style: 'title' }] },
          { type: 'divider' },
          { type: 'column', grow: 1, children: [{ type: 'label', text: 'Share' }, { type: 'value', bind: 'p.share', format: 'percent', style: 'title', tone: 'live' }] },
        ],
      },
    },
    { id: 'd', root: { type: 'column', children: [{ type: 'label', text: 'Loading' }, { type: 'progress', bind: 'p.share' }] } },
    { id: 'e', root: { type: 'column', align: 'center', children: [{ type: 'badge', text: 'beta' }, { type: 'status', bind: 'p.on' }] } },
    { id: 'f', root: { type: 'button', id: 'go', label: 'A button with a label too long', action: { kind: 'prompt', text: 'go' } } },
    {
      id: 'g',
      title: 'Soundboard',
      root: {
        type: 'column',
        children: [
          {
            type: 'row',
            gap: 12,
            children: ['Drum', 'Horn', 'Bell', 'Clap'].map((label, i) => ({ type: 'button', id: `s${i}`, label, grow: 1, action: { kind: 'prompt', text: label } })),
          },
          {
            type: 'row',
            gap: 12,
            children: ['Laugh', 'Boo', 'Cheer', 'Gong'].map((label, i) => ({ type: 'button', id: `t${i}`, label, grow: 1, action: { kind: 'prompt', text: label } })),
          },
          { type: 'slider', id: 'pitch', bind: 'p.pitch', min: -12, max: 12, step: 1, label: 'Pitch' },
          { type: 'toggle', id: 'loop', bind: 'p.on', label: 'Loop the last sound' },
        ],
      },
    },
    {
      id: 'h',
      title: 'More notes',
      root: {
        type: 'column',
        children: [
          { type: 'text', text: LOREM, lines: 8 },
          { type: 'spacer', size: 24 },
          { type: 'text', text: `First line\nSecond line\n${LOREM}`, lines: 3, tone: 'muted' },
          { type: 'row', justify: 'end', children: [{ type: 'button', id: 'done', label: 'Done', tone: 'primary', width: 220, action: { kind: 'agent.cancel' } }] },
        ],
      },
    },
  ],
});
export const LONG_STATE = { 'p.you': 3, 'p.friend': 5, 'p.share': 0.375, 'p.on': true, 'p.pitch': 2 };

export const PERMISSION_AGENT: HostedAgent & Required<Pick<HostedAgent, 'permission'>> = {
  name: 'Claude Code',
  status: 'waiting-permission',
  activity: 'Run a command',
  permission: {
    id: 'perm-1',
    title: 'Run `npm install left-pad` in the workspace',
    kind: 'execute',
    detail: ['npm install left-pad', 'Working directory: ~/.config/vr-lobby/agent', 'This reaches the network and writes outside ui/, which the panel does not need.'],
    options: [
      { id: 'allow', name: 'Allow once', kind: 'allow_once' },
      { id: 'always', name: 'Always allow', kind: 'allow_always' },
      { id: 'reject', name: 'Reject', kind: 'reject_once' },
    ],
  },
};

export const CHANGE: Change = { label: 'Added the timer widget', changes: [{ kind: 'added', what: 'widget', id: 'timer' }] };
