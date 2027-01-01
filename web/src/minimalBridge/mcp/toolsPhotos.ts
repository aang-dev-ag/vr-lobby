/** The tools an agent shares its pictures with: a frame in the room, or privately to players and agents. */
import { MAX_NOTE_CHARS } from '../../photos/channel.ts';
import { WORLD_BOUNDS_M } from '../../world/types.ts';
import { vec3 } from './schema.ts';
import type { RoomTool } from './schema.ts';

export const MAX_RECIPIENTS = 8;

const picture = { description: 'Id of one of your recent pictures, such as "pic-3" (lobby_screenshot, lobby_get_picture). Without it the latest.', type: 'string', pattern: '^pic-[0-9]{1,12}$' };

export const PHOTO_TOOLS: readonly RoomTool[] = [
  {
    name: 'photo_frame',
    title: 'Hang a picture in the room',
    description: 'Puts one of your pictures into a photo frame in the room, where both players and other agents see it. Take the picture first, for example with lobby_screenshot; you do not upload it. Without at, frames are hung in a row beside the screens. The same picture framed again moves its frame. Players move a frame by its gizmo; world_remove takes it down.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        picture,
        at: vec3(`[x, y, z] in metres of the middle of the frame's lower edge, each within ±${WORLD_BOUNDS_M}.`),
        yaw: { type: 'number', minimum: -360, maximum: 360, description: 'Degrees it is turned; 0 faces +z, where the players start.' },
        width: { type: 'number', minimum: 0.1, maximum: 2, description: 'Metres, default 0.4.' },
        caption: { type: 'string', maxLength: 120, description: 'Words shown with it.' },
      },
      additionalProperties: false,
    },
    run: { builtin: 'photo_frame' },
  },
  {
    name: 'photo_send',
    title: 'Send a picture privately',
    description: 'Sends one of your pictures to players or agents without putting it into the room. A player is told that a new photo is there and finds it on their wrist menu under Clipboard, Pictures; nobody else sees it. An agent gets it as one of its own pictures and is woken to look. Do not describe a private picture aloud unless asked to.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'array', minItems: 1, maxItems: MAX_RECIPIENTS, items: { type: 'string', maxLength: 80 }, description: '"my_player" (the one you belong to), "friend" (the other player), "players" (both), or the name of a persona in the room.' },
        picture,
        note: { type: 'string', maxLength: MAX_NOTE_CHARS, description: 'A few words that go with it.' },
      },
      required: ['to'],
      additionalProperties: false,
    },
    run: { builtin: 'photo_send' },
  },
];
