/**
 * What the player can say to the lobby itself rather than to their agent. Only what was spoken is
 * looked at: typed text never is, as there is a switch to press. A command has to be the whole of
 * what was said, as speech can be misheard and a sentence that only mentions one is for the agent.
 *
 * A command that does not apply at the moment (`keep` with no change waiting, `resume` with nothing
 * paused) is for whoever uses this to pass on to the agent as ordinary speech.
 */

export type VoiceCommand =
  | { action: 'agent.stop' | 'agent.pause' | 'agent.resume' }
  | { action: 'speech.stop' }
  | { action: 'change.keep' | 'change.undo' };

/** What was said is no command when it is longer than this. */
const MAX_CHARS = 200;

const SESSION = '(?:session|conversation|chat)';

const whole = (...ways: string[]): RegExp => new RegExp(`^(?:${ways.join('|')})$`, 'u');

/** The first that fits is the one. */
const COMMANDS: ReadonlyArray<readonly [VoiceCommand['action'], RegExp]> = [
  ['speech.stop', whole('be quiet', 'stop talking', 'stop speaking', 'quiet')],
  ['agent.stop', whole('stop', 'stop it', 'stop that', 'stop working', 'stop the agent', 'cancel that')],
  ['agent.pause', whole(`pause(?: (?:it|that|the agent|(?:the|this) ${SESSION}))?`)],
  ['agent.resume', whole(`(?:resume|continue)(?: (?:it|the agent|(?:the|this) ${SESSION}))?`, 'carry on')],
  ['change.keep', whole('keep(?: (?:it|that|this|(?:the|that|this) change|(?:the|those|these) changes))?')],
  ['change.undo', whole('undo(?: (?:it|that|this|(?:the|that|this) change|(?:the|those|these) changes))?')],
];

/** The command that the whole of `text` is, if it is one. */
export function readVoiceCommand(text: string): VoiceCommand | null {
  if (text.length > MAX_CHARS) return null;
  const said = text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .join(' ');
  const found = COMMANDS.find(([, pattern]) => pattern.test(said));
  return found ? { action: found[0] } : null;
}
