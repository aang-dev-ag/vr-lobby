import { describe, expect, it } from 'vitest';
import type { MinimalTransport } from './contracts.ts';
import { createIdeasRepo, parseGrep } from './ideasRepo.ts';

const GREP = 'docs/b.md\x001\x00# B\nREADME.md\x001\x00# Ideas\nREADME.md\x002\x00\nREADME.md\x003\x00one: two\r\n';

function transport(ids: string[], replies: Record<string, object> = {}) {
  const ran: string[] = [];
  const fake = {
    manifest: { executables: ids.map((id) => ({ id, kind: 'oneshot-file' })) },
    request: async ({ id }: { id: string }) => {
      ran.push(id);
      return { ok: true, stdout_b64: btoa(GREP), ...replies[id] };
    },
  };
  return { repo: createIdeasRepo(fake as unknown as MinimalTransport), ran };
}

describe('the ideas repository', () => {
  it('reads files from the lines of git grep, the README first', () => {
    expect(parseGrep(GREP)).toEqual([
      { path: 'README.md', text: '# Ideas\n\none: two' },
      { path: 'docs/b.md', text: '# B' },
    ]);
  });

  it('pulls on the bridge that holds the clone, also one forwarded to', async () => {
    const { repo, ran } = transport(['mac/ideas-read', 'mac/ideas-pull']);
    expect(repo.available).toBe(true);
    expect(await repo.load(true)).toMatchObject({ ok: true });
    expect(ran).toEqual(['mac/ideas-pull', 'mac/ideas-read']);
  });

  it('still shows the clone when the pull fails', async () => {
    const { repo } = transport(['ideas-read', 'ideas-pull'], { 'ideas-pull': { ok: false, stderr: 'no network' } });
    expect(await repo.load(true)).toMatchObject({ ok: true, warning: 'Not updated: no network' });
  });

  it('is not there without the configured command', async () => {
    const { repo } = transport(['whisper']);
    expect(repo.available).toBe(false);
    expect(await repo.load(false)).toMatchObject({ ok: false });
  });
});
