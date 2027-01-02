/** Files for the friend to download (fileShare/; `toolsWorld.ts` says how these are written). */
import { CHANGES, object, text } from './schema.ts';
import type { RoomTool } from './schema.ts';

export const FILE_TOOLS: readonly RoomTool[] = [
  {
    name: 'file_share',
    title: 'Offer a file to the friend',
    description: 'Offers the friend a file, which they are asked to download. Give one of path, text (with name) and picture.',
    annotations: CHANGES,
    inputSchema: object({
      path: text('On your player\'s computer'),
      text: text(),
      picture: text('Such as "pic-3"'),
      name: text('With its ending'),
      about: { ...text(), maxLength: 300 },
    }),
    run: { builtin: 'file_share' },
  },
  {
    name: 'file_list',
    title: 'List the shared files',
    description: 'Files the players offer each other, and how each stands.',
    annotations: CHANGES,
    inputSchema: object({ take_back: text('Id of an offer to end') }),
    run: { page: 'file_offers' },
  },
];
