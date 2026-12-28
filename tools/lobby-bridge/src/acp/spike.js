#!/usr/bin/env node
// A harness to try a real agent by hand (M0 of docs/ACP-AGENT-UI.md), without a bridge or a page:
//
//   node src/acp/spike.js "<launch command or catalog name>" "<prompt>" [--allow] [--keep] [--cancel-after <ms>] [--mcp-port <n>]
//
// It starts the agent in a new temporary workspace with an empty ui/, sends the prompt, prints every
// status, reply and file written, and stops the agent. A permission the host would put to the player
// is printed and answered "reject once", or "allow once" with --allow. With --mcp-port the agent is
// given the tools of a bridge that runs on that port. --keep leaves the workspace behind. --raw prints every
// permission request as the agent sent it.
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { resolveAgent } from './catalog.js';
import { createAcpHost } from './host.js';
import { mcpServersFor } from './mcpStdio.js';

/** @param {string} line */
const out = (line) => void process.stdout.write(`${line}\n`);

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      allow: { type: 'boolean', default: false },
      keep: { type: 'boolean', default: false },
      'cancel-after': { type: 'string' },
      'mcp-port': { type: 'string' },
      raw: { type: 'boolean', default: false },
    },
  });
  const [agentArg, prompt] = positionals;
  if (!agentArg || !prompt) throw new Error('Usage: node src/acp/spike.js "<launch command or catalog name>" "<prompt>" [--allow] [--keep] [--cancel-after <ms>] [--mcp-port <n>]');

  const agent = resolveAgent(agentArg);
  const cwd = mkdtempSync(join(tmpdir(), 'lobby-acp-spike-'));
  const isolationRoot = agent.isolate ? join(cwd, '.vr-lobby-opencode-isolated') : undefined;
  mkdirSync(join(cwd, 'ui', 'widgets'), { recursive: true });
  writeFileSync(join(cwd, 'AGENTS.md'), '# Spike workspace\n\nEdit only files under `ui/`.\n');
  out(`workspace  ${cwd}`);
  out(`command    ${agent.command}`);

  /** @type {(value: string) => void} */
  let finished = () => {};
  const done = new Promise((resolve) => {
    finished = resolve;
  });
  const host = createAcpHost({
    command: agent.command,
    name: agent.catalog ? agent.label : undefined,
    installHint: agent.installHint,
    askMode: agent.askMode,
    autoModes: agent.autoModes,
    env: agent.askEnv,
    ...(agent.isolate ? { isolate: agent.isolate, isolationRoot } : {}),
    cwd,
    uiDir: join(cwd, 'ui'),
    readOnlyPaths: ['AGENTS.md'],
    logPermissions: values.raw,
    mcpServers: values['mcp-port']
      ? mcpServersFor({ port: Number(values['mcp-port']), bridgeBin: fileURLToPath(new URL('../../bin/lobby-bridge-mcp-stdio.js', import.meta.url)) })
      : [],
    log: (line) => out(`log        ${line}`),
    onStatus: (s) => {
      out(`status     ${s.status}${s.activity ? `  [${s.activity}]` : ''}${s.error ? `  ${s.error.code}: ${s.error.message}` : ''}`);
      const p = s.permission;
      if (!p) return;
      out(`permission ${p.id} (${p.kind}) ${p.title}`);
      for (const line of p.detail) out(`           ${line}`);
      const want = values.allow ? 'allow_once' : 'reject_once';
      const option = p.options.find((o) => o.kind === want);
      out(`           options: ${p.options.map((o) => `${o.id}=${o.kind}`).join(', ')} -> ${option ? option.id : 'cancelled'}`);
      // Not from inside the status callback: the host is in the middle of telling us.
      setImmediate(() => host.answerPermission(p.id, option?.id));
    },
    onReply: (r) => {
      if (r.done) {
        out(`done       turn ${r.turn}, stop: ${r.stop}`);
        out(r.text);
        finished(r.stop ?? '');
      } else out(`${r.thought ? 'thought   ' : 'reply     '} ${JSON.stringify(r.text)}`);
    },
    onFileWritten: (path) => out(`written    ${relative(cwd, path)}`),
  });
  host.pageConnected(true);

  const stop = () => void host.close().then(() => process.exit(130));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await host.start();
    const sent = host.prompt(prompt);
    if (!sent.ok) throw new Error(`${sent.code}: ${sent.message}`);
    if (values['cancel-after']) setTimeout(() => out(`cancel     ${host.cancel()}`), Number(values['cancel-after']));
    const reason = await done;
    out(`files      ${readdirSync(cwd, { recursive: true }).map(String).sort().join(', ')}`);
    if (reason === 'error') process.exitCode = 1;
  } finally {
    await host.close();
    if (!values.keep) rmSync(cwd, { recursive: true, force: true });
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
