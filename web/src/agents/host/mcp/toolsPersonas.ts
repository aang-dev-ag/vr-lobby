/** The tool a persona talks to another with (personaTalk.ts). Every persona has it; an agent that connected by itself has not. */
import { WorldError } from '../../../world/types.ts';
import type { McpSession, McpToolDefinition, McpToolProvider, McpToolResult } from '../../../minimalBridge/contracts.ts';
import type { PersonaTalk } from '../personaTalk.ts';
import { MAX_SAY_CHARS } from './limits.ts';
import { flag, object, text } from './schema.ts';
import { containsLink } from './text.ts';
import { validate } from './validate.ts';

/** What is only written may be longer: it is not listened to. */
export const MAX_QUIET_CHARS = 2000;

export const PERSONA_TOOLS: McpToolDefinition[] = [
  {
    name: 'persona_say',
    description: 'Talks to another persona: you walk up to it and say text aloud; it gets a turn to answer. Without arguments: who is there. quiet: true only writes it: for long details.',
    inputSchema: object({ to: text('Its name'), text: { ...text(), maxLength: MAX_QUIET_CHARS }, quiet: flag() }),
  },
];

export const personaToolNames = (): string[] => PERSONA_TOOLS.map((t) => t.name);

export function createPersonaTools(talk: Pick<PersonaTalk, 'say' | 'names'>, instanceOf: (session: McpSession) => { convo: string } | null): McpToolProvider {
  const json = (value: unknown): McpToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

  const carryOut = async (convo: string, args: Record<string, unknown>): Promise<McpToolResult> => {
    const wrong = validate(PERSONA_TOOLS[0]!.inputSchema, args);
    if (wrong.length > 0) throw new WorldError('invalid', wrong.join('; '));
    if (args['to'] === undefined && args['text'] === undefined) return json({ personas: talk.names(convo) });
    const [to, said] = [args['to'], args['text']].map((v) => (typeof v === 'string' ? v.trim() : ''));
    if (!to || !said) throw new WorldError('invalid', 'give both to and text');
    const quiet = args['quiet'] === true;
    if (!quiet && said.length > MAX_SAY_CHARS) throw new WorldError('invalid', `say at most ${MAX_SAY_CHARS} characters aloud; quiet: true takes ${MAX_QUIET_CHARS}`);
    if (!quiet && containsLink(said)) throw new WorldError('invalid', 'no links or URLs aloud; send them with quiet: true');
    return json(await talk.say(convo, to, said, quiet));
  };

  return {
    tools: (session) => (instanceOf(session) ? PERSONA_TOOLS : []),
    async call(session, _name, args) {
      const instance = instanceOf(session);
      if (!instance) return { content: [{ type: 'text', text: 'only a persona in the room can talk to another' }], isError: true };
      try {
        return await carryOut(instance.convo, args);
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: 'text', text: `${typeof code === 'string' ? code : 'internal'}: ${message}` }], isError: true };
      }
    },
  };
}
