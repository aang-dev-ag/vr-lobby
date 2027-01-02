/** The tools personas talk to each other with (personaTalk.ts). Every persona has them; an agent that connected by itself has not. */
import { WorldError } from '../../../world/types.ts';
import type { McpSession, McpToolDefinition, McpToolProvider, McpToolResult } from '../../../minimalBridge/contracts.ts';
import type { PersonaTalk } from '../personaTalk.ts';
import { MAX_SAY_CHARS } from './limits.ts';
import { flag, object, text } from './schema.ts';
import { containsLink } from './text.ts';
import { validate } from './validate.ts';

const spoken = (description?: string) => ({ ...text(description), maxLength: MAX_SAY_CHARS });

export const PERSONA_TOOLS: McpToolDefinition[] = [
  {
    name: 'conversation_start',
    description: 'Begins a talk with a persona. No arguments: who is there. walk: go to it first.',
    inputSchema: object({ with: text(), walk: flag(), text: spoken() }),
  },
  {
    name: 'conversation_say',
    description: 'Says text aloud and waits for the answer. {waiting: true}: call again, no text. end: you are done. invite: bring one in.',
    inputSchema: object({ conversation: text(), text: spoken(), end: flag(), invite: text(), to: text() }, ['conversation']),
  },
];

export const personaToolNames = (): string[] => PERSONA_TOOLS.map((t) => t.name);

export function createPersonaTools(talk: Pick<PersonaTalk, 'start' | 'say' | 'names'>, instanceOf: (session: McpSession) => { convo: string } | null): McpToolProvider {
  const json = (value: unknown): McpToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
  const str = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

  const carryOut = async (convo: string, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> => {
    const wrong = validate(PERSONA_TOOLS.find((t) => t.name === name)!.inputSchema, args);
    if (wrong.length > 0) throw new WorldError('invalid', wrong.join('; '));
    const line = str(args['text']);
    if (line !== undefined && containsLink(line)) throw new WorldError('invalid', 'no links or URLs: this is said aloud');
    if (name === 'conversation_start' && Object.keys(args).length === 0) return { personas: talk.names(convo) };
    if (name === 'conversation_start') return talk.start(convo, str(args['with']) ?? '', { ...(line === undefined ? {} : { text: line }), walk: args['walk'] === true, signal });
    if (line === undefined && args['end'] === true) throw new WorldError('invalid', 'end: true goes with text, your last line');
    const [invite, to] = [str(args['invite']), str(args['to'])];
    if (line === undefined && invite !== undefined) throw new WorldError('invalid', 'invite goes with text, in which you bring them in');
    return talk.say(convo, str(args['conversation']) ?? '', line, { end: args['end'] === true, ...(invite === undefined ? {} : { invite }), ...(to === undefined ? {} : { to }) }, signal);
  };

  return {
    tools: (session) => (instanceOf(session) ? PERSONA_TOOLS : []),
    async call(session, name, args, signal) {
      const instance = instanceOf(session);
      if (!instance) return { content: [{ type: 'text', text: 'only a persona in the room can talk to another' }], isError: true };
      try {
        return json(await carryOut(instance.convo, name, args, signal));
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: 'text', text: `${typeof code === 'string' ? code : 'internal'}: ${message}` }], isError: true };
      }
    },
  };
}
