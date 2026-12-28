import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Remembers the hosted agent's session, so that the same conversation goes on after a restart. One small
 * JSON file at the top of the workspace, written by the bridge only; there are no words of anybody in it.
 *
 * @typedef {{ load: () => string | null, save: (sessionId: string | null) => void }} SessionStore
 */

export const SESSION_FILE = '.session.json';
const MAX_ID_CHARS = 512;
const MAX_FILE_BYTES = 4096;

/**
 * @param {object} opts
 * @param {string} opts.dir  The workspace.
 * @param {string} opts.command  The launch command or endpoint key: another agent's session is not this one's. Only a hash is written.
 * @param {string} [opts.providerId]  Optional provider id: isolates sessions into `.session.<providerId>.json`.
 * @param {(line: string) => void} [opts.log]
 * @returns {SessionStore}
 */
export function createSessionStore({ dir, command, providerId, log = () => {} }) {
  const safeId = typeof providerId === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(providerId) ? providerId : null;
  const file = join(dir, safeId ? `.session.${safeId}.json` : SESSION_FILE);
  const agent = createHash('sha256').update(`${command}\n${dir}`).digest('hex');
  return {
    load() {
      try {
        const info = lstatSync(file);
        if (!info.isFile() || info.size > MAX_FILE_BYTES) return null;
        const kept = JSON.parse(readFileSync(file, 'utf8'));
        const id = kept?.version === 1 && kept.agent === agent ? kept.session_id : undefined;
        return typeof id === 'string' && id && id.length <= MAX_ID_CHARS ? id : null;
      } catch {
        return null; // None yet, or not usable: a fresh session it is.
      }
    },
    save(sessionId) {
      const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
      try {
        if (sessionId === null || sessionId.length > MAX_ID_CHARS) return rmSync(file, { force: true });
        writeFileSync(temp, `${JSON.stringify({ version: 1, agent, session_id: sessionId })}\n`, { flag: 'wx', mode: 0o600 });
        renameSync(temp, file);
      } catch (err) {
        rmSync(temp, { force: true });
        log(`The agent's session could not be remembered: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}
