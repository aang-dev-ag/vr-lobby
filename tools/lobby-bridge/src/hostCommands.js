/**
 * What the player can say to the lobby itself rather than to their agent. A transcript is looked at here before it
 * becomes a request; typed text never is, as there is a switch to press.
 *
 * @typedef {{ kind: 'auto_approve', on: boolean }} HostCommand
 */

const SUBJECT = '(?:auto ?approve|auto ?approval)';
const ON = new RegExp(`^(?:${SUBJECT} on|turn on ${SUBJECT}|enable ${SUBJECT})$`);
const OFF = new RegExp(`^(?:${SUBJECT} off|turn off ${SUBJECT}|disable ${SUBJECT})$`);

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
  return OFF.test(said) ? { kind: 'auto_approve', on: false } : null;
}
