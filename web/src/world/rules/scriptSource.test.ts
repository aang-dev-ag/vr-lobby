import { describe, expect, it } from 'vitest';
import { FRAME_HTML, FRAME_POLICY, FRAME_SCRIPT, FRAME_SCRIPT_HASH, LINES_BEFORE_SCRIPT, buildWorkerSource } from './scriptSource.ts';

/**
 * What can be checked without a browser: that the frame still has the policy it relies on. That a
 * browser enforces it is checked by scripts/check-rules-sandbox.mjs.
 */
describe('the sandbox frame', () => {
  it('may run its own script and nothing else', async () => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(FRAME_SCRIPT));
    expect(btoa(String.fromCharCode(...new Uint8Array(digest)))).toBe(FRAME_SCRIPT_HASH);
    expect(FRAME_HTML.split('<script>')[1].replace('</script>', '')).toBe(FRAME_SCRIPT);
  });

  it('has a policy without a way out', () => {
    const policy = Object.fromEntries(FRAME_POLICY.split('; ').map((d) => [d.split(' ')[0], d.split(' ').slice(1).join(' ')]));
    expect(policy).toEqual({
      'default-src': "'none'",
      'script-src': `'sha256-${FRAME_SCRIPT_HASH}'`,
      'worker-src': 'blob:',
      'base-uri': "'none'",
      'form-action': "'none'",
    });
  });

  it('puts the script on the line it says', () => {
    const lines = buildWorkerSource('MARK').split('\n');
    expect(lines[LINES_BEFORE_SCRIPT]).toBe('MARK');
    expect(lines.join('\n')).not.toContain('__LINES_BEFORE__');
  });
});
