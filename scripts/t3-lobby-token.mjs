#!/usr/bin/env node
/**
 * Signs the lobby in to T3 Code and stores the token in the Minimal Bridge's keyring as `keyring:t3-watch`
 * (minimal-bridge/README.md). It opens T3 Code's own approval page: what the token may do is chosen there, by you.
 * A thread's puppet can only be spoken to where the token's access covers the thread's, so a thread that runs in
 * full access needs "Full access" here. Run it on the computer T3 Code runs on; the token lasts 30 days.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

const T3 = process.env.T3_URL ?? 'http://127.0.0.1:3773';
const BRIDGE = process.env.BRIDGE ?? 'vr-lobby-minimal-bridge';

const post = async (url, body, type) => {
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': type }, body });
  if (!response.ok) throw new Error(`${url} answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
  return response.json();
};

const state = randomBytes(16).toString('base64url');
const verifier = randomBytes(32).toString('base64url');

let answer;
const answered = new Promise((resolve, reject) => (answer = { resolve, reject }));
const server = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  if (url.pathname !== '/callback' || url.searchParams.get('state') !== state) {
    response.writeHead(404).end();
    return;
  }
  response.end('Done. You can close this tab.');
  const code = url.searchParams.get('code');
  if (code) answer.resolve(code);
  else answer.reject(new Error(url.searchParams.get('error') ?? 'the sign-in was not approved'));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const redirect = `http://127.0.0.1:${server.address().port}/callback`;

const metadata = await (await fetch(`${T3}/.well-known/oauth-authorization-server`)).json();
const client = await post(
  metadata.registration_endpoint,
  JSON.stringify({ client_name: 'vr-lobby', redirect_uris: [redirect], token_endpoint_auth_method: 'none', grant_types: ['authorization_code'], response_types: ['code'] }),
  'application/json',
);
const authorize = new URL(metadata.authorization_endpoint);
authorize.search = new URLSearchParams({
  response_type: 'code',
  client_id: client.client_id,
  redirect_uri: redirect,
  state,
  code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  code_challenge_method: 'S256',
  scope: 'orchestration:read orchestration:operate',
  resource: `${T3}/mcp`,
}).toString();

console.log(`Approve the lobby on T3 Code's page (choose Full access to speak to full-access threads):\n\n  ${authorize}\n`);
console.log('If it asks for a pairing code: t3 auth pairing create\n');
const opener = process.platform === 'darwin' ? ['open'] : process.platform === 'win32' ? ['rundll32', 'url.dll,FileProtocolHandler'] : ['xdg-open'];
spawn(opener[0], [...opener.slice(1), authorize.href], { stdio: 'ignore', detached: true }).on('error', () => undefined).unref();

const timeout = setTimeout(() => answer.reject(new Error('nobody approved it within 10 minutes')), 10 * 60_000);
try {
  const code = await answered;
  const token = await post(
    metadata.token_endpoint,
    new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: client.client_id, code_verifier: verifier }).toString(),
    'application/x-www-form-urlencoded',
  );
  const stored = spawnSync(BRIDGE, ['secret', 'set', 'keyring:t3-watch'], { input: `${token.access_token}\n`, stdio: ['pipe', 'inherit', 'inherit'] });
  if (stored.status !== 0) throw new Error(`the bridge did not store the token (${stored.error?.message ?? `exit ${stored.status}`}); set BRIDGE to its path`);
  console.log('Signed in. Restart the bridge once if its config only now got the "t3" endpoint.');
} finally {
  clearTimeout(timeout);
  server.close();
}
