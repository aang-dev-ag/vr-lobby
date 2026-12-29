/**
 * Starter Ops Board panel recipe for GUPPI (`protocol/agent-ui.md` v1). Kept standalone so
 * `recipes.ts` can register it under `"ops-board"` without creating merge conflicts.
 */

export const OPS_BOARD_WIDGET = {
  title: 'ops board',
  defaults: {
    'ops.active': true,
    'ops.todo_count': 0,
    'ops.top': 'No active orders.',
    'timer.total': 300,
    'timer.remaining': 300,
  },
  root: {
    type: 'column',
    gap: 12,
    children: [
      {
        type: 'row',
        justify: 'between',
        align: 'center',
        children: [
          { type: 'label', text: 'guppi ops' },
          {
            type: 'status',
            bind: 'ops.active',
            on: 'live',
            off: 'muted',
            on_text: 'NOMINAL',
            off_text: 'STANDBY',
          },
        ],
      },
      {
        type: 'row',
        gap: 24,
        children: [
          {
            type: 'column',
            grow: 1,
            children: [
              { type: 'label', text: 'open tasks' },
              { type: 'value', bind: 'ops.todo_count', format: 'integer' },
            ],
          },
          {
            type: 'column',
            grow: 1,
            children: [
              { type: 'label', text: 'countdown' },
              { type: 'value', bind: 'timer.remaining', format: 'duration' },
            ],
          },
        ],
      },
      {
        type: 'column',
        gap: 4,
        children: [
          { type: 'label', text: 'top priority' },
          { type: 'text', bind: 'ops.top', style: 'title', lines: 2 },
        ],
      },
      {
        type: 'row',
        gap: 12,
        children: [
          {
            type: 'button',
            id: 'timer-start',
            label: 'Start 5m',
            tone: 'primary',
            grow: 1,
            action: { kind: 'timer.start', key: 'timer', seconds: 300 },
          },
          {
            type: 'button',
            id: 'timer-reset',
            label: 'Reset',
            grow: 1,
            action: { kind: 'timer.reset', key: 'timer', seconds: 300 },
          },
        ],
      },
      { type: 'divider' },
      {
        type: 'row',
        gap: 12,
        children: [
          {
            type: 'button',
            id: 'briefing',
            label: 'Briefing',
            tone: 'primary',
            grow: 1,
            action: {
              kind: 'prompt',
              text: 'Give a concise status briefing from memory (todo, standing-orders, ops-log) and panel state, then refresh ops.todo_count, ops.top, and ops.active via ui_state_set.',
            },
          },
          {
            type: 'button',
            id: 'next-item',
            label: 'Next item',
            grow: 1,
            action: {
              kind: 'prompt',
              text: 'Read memory note todo, report the top open task in one clipped line, and update ops.top and ops.todo_count via ui_state_set.',
            },
          },
          {
            type: 'button',
            id: 'clear-done',
            label: 'Clear done',
            grow: 1,
            action: {
              kind: 'prompt',
              text: 'Archive completed items from todo into ops-log, save both memory notes, and update ops.todo_count and ops.top via ui_state_set.',
            },
          },
        ],
      },
    ],
  },
} as const;

export const OPS_BOARD_RECIPE = `# Ops board

A compact operations panel showing status, open task count, top priority, a five-minute countdown
timer, and three quick command buttons.

## The widget

The widget \`ops\`, for \`ui_set\`:

\`\`\`json
${JSON.stringify(OPS_BOARD_WIDGET, null, 2)}
\`\`\`

## How it works

- \`ops.active\`, \`ops.todo_count\`, and \`ops.top\` belong to your agent: update them with
  \`ui_state_set\` whenever you change \`todo\` or answer a briefing.
- The \`timer\` key is owned by the host. Only \`timer.total\` and \`timer.remaining\` are given
  defaults so the panel opens at \`5:00\` without warnings; never write \`timer.*\` keys with
  \`ui_state_set\`.
- \`Start 5m\` resumes the timer or starts a new five-minute countdown when it is unset or at zero.
  \`Reset\` stops it and restores \`5:00\`. On hosts with proactive wake support, \`timer.start\` can
  optionally include a \`wake\` trigger; it is omitted here so the widget stays pure v1.
- The three \`prompt\` buttons (\`Briefing\`, \`Next item\`, \`Clear done\`) start a turn with a
  fixed instruction. A \`prompt\` button is refused while you are busy or within 2 seconds of the
  previous press.

## Limits

At most 8 timers (each up to 86 400 seconds) and 16 controls with an action across the whole panel.
This widget uses 1 timer and 5 actions, leaving 11 actions for other widgets.

## Acceptance checks

- \`ui_get\` answers \`"ok": true\`; the widget has 22 nodes and 5 actions.
- No warning mentions a key that "belongs to a timer".
- \`ui_screenshot\` shows \`NOMINAL\`, \`0\`, \`5:00\`, \`No active orders.\`, two timer buttons, and
  three quick command buttons.
- Pressing \`Start 5m\` counts \`timer.remaining\` down; pressing \`Reset\` restores \`5:00\`.
`;
