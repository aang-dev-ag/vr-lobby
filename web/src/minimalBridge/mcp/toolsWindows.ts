/** Windows in the room (`toolsWorld.ts` says how these are written). */
import { CHANGES, LOOKS, PLACES, TAKES_AWAY, choice, flag, id, object, text } from './schema.ts';
import type { RoomTool } from './schema.ts';

export const WINDOW_TOOLS: readonly RoomTool[] = [
  {
    name: 'window_show',
    title: 'Show a window',
    description: 'Opens a window both players read and press, or replaces the one of that id: for a status, a list, numbers, a choice. Read help_read "windows" first. @ToAssistant buttons reach you as a request, an EventButton your rule sets at once. Returns { id, problems }.',
    annotations: CHANGES,
    inputSchema: object(
      {
        id: id(),
        code: text('openui-lang: root = Window("Title", [...])'),
        on: id('An entity to stand above, for a game\'s scores and controls'),
        place: choice(PLACES, 'Seen from your player'),
        billboard: flag('Turn to each viewer; only when asked for'),
      },
      ['id', 'code'],
    ),
    run: { page: 'window_show', caller: 'agent' },
  },
  {
    name: 'window_patch',
    title: 'Change a window',
    description: 'Changes an open window: only the statements that are new or different, under the same names; name = null removes one.',
    annotations: CHANGES,
    inputSchema: object({ id: id(), code: text() }, ['id', 'code']),
    run: { page: 'window_patch' },
  },
  {
    name: 'window_close',
    title: 'Close a window',
    description: 'Closes one window or, without id, every one that agents opened.',
    annotations: TAKES_AWAY,
    inputSchema: object({ id: id() }),
    run: { page: 'window_close' },
  },
  {
    name: 'window_list',
    title: 'List the windows',
    description: 'The windows agents opened that are still there.',
    annotations: LOOKS,
    inputSchema: object({}),
    run: { page: 'window_list', args: 'none' },
  },
];
