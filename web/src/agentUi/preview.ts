import * as THREE from 'three';
import { AgentPanel } from './agentPanel.ts';
import { CHANGE, COUNTER_PANEL, COUNTER_STATE, LONG_PANEL, LONG_STATE, PERMISSION_AGENT, TIMER_PANEL, TIMER_STATE } from './samples.ts';
import { readAgent, readChange } from './types.ts';

/** Samples of the agent panel, each on a canvas that answers to the mouse. Only for looking at; the app does not load this. */

interface Sample {
  name: string;
  setup(panel: AgentPanel): void;
}

const PERMISSIONS = {
  current: 'auto',
  options: [
    { value: 'default', name: 'Manual', note: 'asks every time' },
    { value: 'auto', name: 'Auto', note: 'decides routine things itself, asks about the rest' },
  ],
};

const SAMPLES: Sample[] = [
  {
    name: 'timer',
    setup: ({ model }) => {
      model.applyUi({ revision: 3, panel: TIMER_PANEL, state: TIMER_STATE, errors: [] });
      model.setAgent(readAgent({ name: 'Claude Code', status: 'idle' }));
      model.agentReply({ turn: 1, text: 'I added a five-minute kitchen timer. Press Start to run it.', done: true });
    },
  },
  {
    name: 'counter',
    setup: ({ model }) => {
      model.applyUi({ revision: 7, panel: COUNTER_PANEL, state: COUNTER_STATE, errors: [] });
      model.setAgent(readAgent({ name: 'Claude Code', status: 'working', activity: 'Editing ui/widgets/sound.json' }));
    },
  },
  {
    name: 'conversation-named',
    setup: ({ model }) => {
      model.applyUi({ revision: 3, panel: TIMER_PANEL, state: TIMER_STATE, errors: [] });
      model.setAgent(readAgent({ name: 'Claude Code', status: 'idle' }));
      model.setSessions({ items: [{ id: 'a', title: 'Message queuing for verbal commands' }, { id: 'b', title: 'Kitchen timer panel', mark: 'working' }, { id: 'c', title: '' }], current: 'a' });
    },
  },
  {
    name: 'conversation-list',
    setup: ({ model }) => {
      model.applyUi({ revision: 3, panel: TIMER_PANEL, state: TIMER_STATE, errors: [] });
      model.setAgent(readAgent({ name: 'Claude Code', status: 'idle' }));
      model.setSessions({ items: [{ id: 'a', title: 'Message queuing for verbal commands' }, { id: 'b', title: 'Kitchen timer panel', mark: 'working' }, { id: 'c', title: '' }], current: 'a', archived: [{ id: 'd', title: 'Red ball spawn' }, { id: 'e', title: 'Old experiments' }] });
      model.showSessions(true);
    },
  },
  {
    name: 'long',
    setup: ({ model }) => {
      model.applyUi({ revision: 21, panel: LONG_PANEL, state: LONG_STATE, errors: [] });
      model.setAgent(readAgent({ name: 'Gemini', status: 'idle' }));
    },
  },
  {
    name: 'long-scrolled',
    setup: (panel) => {
      panel.model.applyUi({ revision: 21, panel: LONG_PANEL, state: LONG_STATE, errors: [] });
      panel.model.setAgent(readAgent({ name: 'Gemini', status: 'idle' }));
      void panel.load().then(() => panel.scroll(100000));
    },
  },
  {
    name: 'working',
    setup: ({ model }) => {
      model.applyUi({ revision: 3, panel: TIMER_PANEL, state: { ...TIMER_STATE, 'timer.running': false }, errors: [] });
      model.setAgent(readAgent({ name: 'Claude Code', status: 'working' }));
      model.agentReply({
        turn: 2,
        text: 'Let me look at the countdown recipe first, then I will write the widget file and check it with ui_check before I tell you it is done',
        done: false,
        thought: true,
      });
    },
  },
  {
    name: 'permission',
    setup: ({ model }) => {
      model.applyUi({ revision: 3, panel: TIMER_PANEL, state: TIMER_STATE, errors: [] });
      model.setAgent(readAgent(PERMISSION_AGENT));
    },
  },
  {
    name: 'permission-empty',
    setup: ({ model }) => {
      model.setAgent(readAgent(PERMISSION_AGENT));
    },
  },
  {
    name: 'permissions',
    setup: ({ model }) => {
      model.applyUi({ revision: 3, panel: TIMER_PANEL, state: TIMER_STATE, errors: [] });
      model.setAgent(readAgent({ name: 'Claude Code', status: 'working', activity: 'Run `npm test`', permissions: PERMISSIONS }));
    },
  },
  {
    name: 'permissions-ask',
    setup: ({ model }) => {
      model.applyUi({ revision: 3, panel: TIMER_PANEL, state: TIMER_STATE, errors: [] });
      model.setAgent(readAgent({ ...PERMISSION_AGENT, permissions: PERMISSIONS, confirm: { id: 'c1', kind: 'permission_mode', title: 'In the mode "Auto", Claude Code will decide routine things itself, using its own safety check, and ask you about the rest. Turn it on?' } }));
    },
  },
  {
    name: 'change',
    setup: ({ model }) => {
      model.applyUi({ revision: 3, panel: TIMER_PANEL, state: TIMER_STATE, errors: [] });
      model.setAgent(readAgent({ name: 'Claude Code', status: 'idle' }));
      model.setChange(readChange(CHANGE));
    },
  },
  {
    name: 'error',
    setup: ({ model }) => {
      model.applyUi({
        revision: 8,
        panel: COUNTER_PANEL,
        state: COUNTER_STATE,
        errors: ['widgets/sound.json: root.children[1].colour: unknown property', 'layout.json: rows[0][2]: no widget "clock"'],
      });
      model.setAgent(
        readAgent({ name: 'Claude Code', status: 'error', error: { code: 'exited', message: 'The agent program ended (exit code 1). Start it again from the page.' } }),
      );
      model.setChange(readChange({ label: 'Updated 2 widgets', changes: [] }));
    },
  },
  {
    name: 'empty',
    setup: ({ model }) => {
      model.setAgent(readAgent({ name: 'Claude Code', status: 'starting' }));
    },
  },
  { name: 'no-agent', setup: () => {} },
];

const only = new URLSearchParams(location.search).get('s');
const root = document.getElementById('samples')!;
const panels: Record<string, AgentPanel> = {};
const log: string[] = [];

for (const sample of SAMPLES) {
  if (only && only !== sample.name) continue;
  const panel = new AgentPanel({
    onInput: (input) => log.push(`input ${JSON.stringify(input)}`),
    onCancel: () => log.push('cancel'),
    onPermission: (id, option) => log.push(`permission ${id} ${option}`),
    onChangeAction: (action) => log.push(`change ${action}`),
    onClose: () => log.push('close'),
    onPermissionMode: (wish) => log.push(`permission mode ${JSON.stringify(wish)}`),
  });
  sample.setup(panel);
  panel.flatShown = true;
  panel.bindFlatPointer();
  const section = document.createElement('section');
  section.id = sample.name;
  const title = document.createElement('h2');
  title.textContent = sample.name;
  section.append(title, panel.flatCanvas!);
  root.append(section);
  panels[sample.name] = panel;
}

// Handles for a script that drives this page.
Object.assign(window, { __agentUi: { panels, log, THREE } });

function frame(): void {
  for (const name in panels) panels[name].update(performance.now());
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
