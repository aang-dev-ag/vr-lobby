/**
 * What the two pages say about plugins, in pieces over the control channel as `plugin` (protocol/README.md): each
 * message described once, as elsewhere (protocol/plugin-messages.schema.json). A build without plugins drops it all.
 */
import * as z from 'zod/mini';
import { maybe, onlyTrue } from '../protocol/parts.ts';

const plugin = z.string().check(z.maxLength(40));
const hash = z.string().check(z.maxLength(64));

/**
 * The sender's copy of this plugin has started. `ask`: and wants to know whether the receiver's has. `hash`: of its
 * files, to tell whether both run the same; a build of 2027-01-01 does not say it.
 */
const here = z.object({ t: z.literal('here'), plugin, ask: maybe(onlyTrue), hash: maybe(hash) });
const gone = z.object({ t: z.literal('gone'), plugin });
/** From one copy of a plugin to the other: what `data` is, is the plugin's own. */
const say = z.object({ t: z.literal('say'), plugin, data: z.unknown() });

export const PLUGIN_SCHEMAS = { PluginHere: here, PluginGone: gone, PluginSay: say };

const message = z.discriminatedUnion('t', [here, gone, say]);
export type PluginMessage = z.infer<typeof message>;

export function readPluginMessage(value: unknown): PluginMessage | null {
  const read = message.safeParse(value);
  return read.success ? read.data : null;
}
