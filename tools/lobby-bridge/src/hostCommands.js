/**
 * What the player can say to the lobby itself rather than to their agent. A transcript is looked at here before it
 * becomes a request; typed text never is, as there is a switch to press.
 *
 * @typedef {{ kind: 'auto_approve', on: boolean }
 *   | { kind: 'session_new' }
 *   | { kind: 'session_list' }
 *   | { kind: 'session_open', number: number }
 *   | { kind: 'session_desktop' }} HostCommand
 *   `session_open`: the place in the list that `session_list` says, from 1.
 *   `session_desktop`: hands the conversation the player is in to the Claude desktop app.
 */

const SUBJECT = '(?:auto ?approve|auto ?approval)';
const ON = new RegExp(`^(?:${SUBJECT} on|turn on ${SUBJECT}|enable ${SUBJECT})$`);
const OFF = new RegExp(`^(?:${SUBJECT} off|turn off ${SUBJECT}|disable ${SUBJECT})$`);

const SESSION = '(?:session|conversation|chat)';
const NEW = new RegExp(`^(?:(?:start|open|begin|make) )?(?:a )?new ${SESSION}$`);
const LIST = new RegExp(`^(?:(?:list|show)(?: me)?(?: my| the)? ${SESSION}s|${SESSION}s|which ${SESSION}s?|what ${SESSION}s?(?: are there| do i have)?)$`);
const NUMBERS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
const OPEN = new RegExp(`^(?:(?:open|switch to|go to|use|resume|continue) )?${SESSION}(?: number)? ([1-9]|${NUMBERS.join('|')})$`);

const THIS = `(?:this|it|this ${SESSION}|the ${SESSION})`;
const APP = '(?:the |my )?(?:claude )?desktop(?: app)?';
const DESKTOP = new RegExp(`^(?:(?:open|show|continue|put) ${THIS} (?:on|in) ${APP}|(?:send|move|hand) ${THIS} (?:over )?to ${APP})$`);

/**
 * The whole of what was said has to be the command, in one of its few forms: speech can be misheard, and a sentence that
 * only mentions it is for the agent.
 * @param {string} text
 * @returns {HostCommand | null}
 */
export function readHostCommand(text) {
  if (text.length > 200) return null;
  const said = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  if (ON.test(said)) return { kind: 'auto_approve', on: true };
  if (OFF.test(said)) return { kind: 'auto_approve', on: false };
  if (NEW.test(said)) return { kind: 'session_new' };
  if (LIST.test(said)) return { kind: 'session_list' };
  if (DESKTOP.test(said)) return { kind: 'session_desktop' };
  const open = OPEN.exec(said);
  if (!open) return null;
  const word = NUMBERS.indexOf(open[1]);
  return { kind: 'session_open', number: word >= 0 ? word + 1 : Number(open[1]) };
}
