/**
 * The control messages by which a player uses a panel their friend shares (protocol/README.md). A build
 * without them drops them and only looks, so the connection's version stays. `key` and `sentence` came later:
 * they are sent only to an owner whose `panel_edit` says `keys`.
 */
import * as z from 'zod/mini';
import { KEY_NAMES } from './keys.ts';
import { maybe, peerId, screenId, textUpTo, within } from './parts.ts';

export const PANEL_TEXT_MAX = 1000;

const at = { u: within(0, 1), v: within(0, 1) };

/** A press or a scroll on the picture of the panel. `u`,`v` from its top left; `dy` in the stick's units. */
const guestInput = [
  z.object({ kind: z.enum(['down', 'move', 'up']), ...at }),
  z.object({ kind: z.literal('scroll'), ...at, dy: z.number() }),
  z.object({ kind: z.literal('cancel') }),
] as const;

/** Into the text field they hold. */
const fieldEdit = [
  /** `insert`: dictated, with the spaces it needs; `type`: as keyed. */
  z.object({ kind: z.enum(['insert', 'type']), text: textUpTo(PANEL_TEXT_MAX) }),
  /** `sentence`: the last sentence before the caret is taken away. */
  z.object({ kind: z.enum(['erase', 'undo', 'clear', 'done', 'sentence']) }),
  z
    .object({ kind: z.literal('key'), key: z.enum(KEY_NAMES), ctrl: maybe(z.boolean()), shift: maybe(z.boolean()) })
    // Never the owner's clipboard: it is not the friend's to read or to fill.
    .check(z.refine((stroke) => !(stroke.ctrl === true && ['c', 'v', 'x'].includes(stroke.key)))),
] as const;

const panelInput = z.discriminatedUnion('kind', [...guestInput, ...fieldEdit]);

export type GuestInput = z.infer<(typeof guestInput)[number]>;
export type FieldEdit = z.infer<(typeof fieldEdit)[number]>;
export type PanelInput = z.infer<typeof panelInput>;

export const panelInputMessage = z.object({ type: z.literal('panel_input'), peer_id: peerId, screen_id: screenId, input: panelInput });
/** The receiver holds a text field of the sender's panel `screen_id`; without both, they hold none. */
export const panelEditMessage = z.object({
  type: z.literal('panel_edit'),
  peer_id: peerId,
  screen_id: maybe(screenId),
  label: maybe(textUpTo(128)),
  keys: maybe(z.boolean()),
});

export const isPointerInput = (input: PanelInput): input is GuestInput =>
  input.kind === 'down' || input.kind === 'move' || input.kind === 'up' || input.kind === 'scroll' || input.kind === 'cancel';
