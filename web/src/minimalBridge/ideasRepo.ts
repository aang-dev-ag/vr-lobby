/**
 * Reads the Markdown of a local clone of the players' private ideas repository (IDEA-23). The bridge only
 * runs what its configuration names (`ideas-read` and `ideas-pull`, both `git` in the clone's folder);
 * what comes back is read here. Of this bridge or of one it forwards to.
 */
import type { IdeasFile, IdeasResult, IdeasSource } from '../agents/agentLink.ts';
import type { MinimalTransport } from './contracts.ts';
import { fromBase64 } from '../shared/bytes.ts';

const READ_ID = 'ideas-read';
const PULL_ID = 'ideas-pull';
const TIMEOUT_MS = 60_000;

/** What `git grep -n -z -e ""` prints, a line each of `path NUL number NUL content`, as files. */
export function parseGrep(output: string): IdeasFile[] {
  const lines = new Map<string, string[]>();
  for (const line of output.split('\n')) {
    const first = line.indexOf('\0');
    const second = line.indexOf('\0', first + 1);
    if (first < 1 || second < 0) continue;
    const path = line.slice(0, first);
    let file = lines.get(path);
    if (!file) lines.set(path, (file = []));
    file.push(line.slice(second + 1).replace(/\r$/, ''));
  }
  const rank = (path: string): number => (/^readme\.md$/i.test(path) ? 0 : 1);
  return [...lines]
    .map(([path, text]) => ({ path, text: text.join('\n') }))
    .sort((a, b) => rank(a.path) - rank(b.path) || a.path.localeCompare(b.path));
}

const decode = (base64: string | undefined): string => (base64 ? new TextDecoder().decode(fromBase64(base64)) : '');

export function createIdeasRepo(transport: MinimalTransport): IdeasSource {
  /** The id that reads, `ideas-read` or `<bridge>/ideas-read`, and null where none is configured. */
  const readId = (): string | null =>
    transport.manifest?.executables.find((e) => e.kind === 'oneshot-file' && (e.id === READ_ID || e.id.endsWith(`/${READ_ID}`)))?.id ?? null;

  const run = (id: string) => transport.request<'exec.run'>({ type: 'exec.run', id, timeout_ms: TIMEOUT_MS });

  const why = (reply: { error?: string | undefined; stderr?: string | undefined }): string =>
    (reply.stderr?.trim() || reply.error || 'the command failed').slice(0, 300);

  const load = async (pull: boolean): Promise<IdeasResult> => {
    const read = readId();
    if (!read) return { ok: false, error: 'No connected bridge has an ideas repository configured.' };
    let warning: string | undefined;
    if (pull) {
      const id = read.slice(0, -READ_ID.length) + PULL_ID;
      if (!transport.manifest?.executables.some((e) => e.id === id)) warning = `Not updated: the bridge has no "${PULL_ID}".`;
      else {
        const pulled = await run(id);
        if (!pulled.ok) warning = `Not updated: ${why(pulled)}`;
      }
    }
    const reply = await run(read);
    if (!reply.ok) return { ok: false, error: `Could not read the repository: ${why(reply)}` };
    return { ok: true, files: parseGrep(decode(reply.stdout_b64)), ...(warning ? { warning } : {}) };
  };

  return {
    get available() {
      return readId() !== null;
    },
    load: (pull) =>
      load(pull).catch((err: unknown): IdeasResult => ({ ok: false, error: (err instanceof Error ? err.message : 'Could not read the repository.').slice(0, 300) })),
  };
}
