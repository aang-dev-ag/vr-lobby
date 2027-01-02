/** Pictures: taking one of the room, and sharing it in a frame or privately (`toolsWorld.ts` says how these are written). */
import { MAX_NOTE_CHARS } from '../../../photos/channel.ts';
import { CAPTURE_DEFAULT_WIDTH, CAPTURE_MAX_WIDTH, CAPTURE_MIN_WIDTH, CAPTURE_VIEWS } from '../../../scene/captureTypes.ts';
import { CHANGES, LOOKS, choice, flag, id, list, number, object, point, text } from './schema.ts';
import type { RoomTool } from './schema.ts';

export const MAX_RECIPIENTS = 8;

const picture = text('Such as "pic-3"; the latest if left out');

export const PICTURE_TOOLS: readonly RoomTool[] = [
  {
    name: 'picture_take',
    title: 'Take a picture of the room',
    description: 'The room as it is now, to check how something looks. view: "player" (what your player sees), "overview", "top" (-Z up), or "puppet" (from the eyes of one, yours if none is named).',
    annotations: LOOKS,
    inputSchema: object({
      view: { ...choice(CAPTURE_VIEWS), default: 'player' },
      puppet: id(),
      width: { type: 'integer', minimum: CAPTURE_MIN_WIDTH, maximum: CAPTURE_MAX_WIDTH, default: CAPTURE_DEFAULT_WIDTH },
    }),
    run: { builtin: 'picture_take' },
  },
  {
    name: 'picture_get',
    title: 'Get a recent picture',
    description: 'A recent picture of this conversation again: one a player sent, or you took. list: true names them all. include_data: true adds the bytes as base64, for another tool.',
    annotations: LOOKS,
    inputSchema: object({ id: picture, list: flag(), include_data: flag() }),
    run: { builtin: 'picture_get' },
  },
  {
    name: 'picture_frame',
    title: 'Hang a picture in the room',
    description: 'Hangs one of your pictures in a frame, for everybody; nothing is uploaded first. Framing it again moves it, world_remove takes it down.',
    annotations: CHANGES,
    inputSchema: object({
      picture,
      at: { ...point('Middle of its lower edge; beside the screens if left out'), minItems: 3, maxItems: 3 },
      yaw: number('Degrees; 0 faces the players\' start', -360, 360),
      width: number('Metres, default 0.4', 0.1, 2),
      caption: text(),
    }),
    run: { builtin: 'picture_frame' },
  },
  {
    name: 'picture_send',
    title: 'Send a picture privately',
    description: 'Sends one of your pictures to some only. Do not describe a private picture aloud unasked.',
    annotations: CHANGES,
    inputSchema: object(
      {
        to: { ...list({ type: 'string' }, '"my_player", "friend", "players", or the name of a persona'), minItems: 1, maxItems: MAX_RECIPIENTS },
        picture,
        note: { ...text(), maxLength: MAX_NOTE_CHARS },
      },
      ['to'],
    ),
    run: { builtin: 'picture_send' },
  },
];
