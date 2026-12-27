import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';

/**
 * Unique id for this build. The deployed page polls `version.json` and, when the id changes,
 * swaps the new build in live (see src/live/hotUpdate.ts) without dropping the connection.
 */
function resolveBuildId(): string {
  if (process.env.VR_LOBBY_BUILD_ID) return process.env.VR_LOBBY_BUILD_ID;
  let sha = 'nogit';
  try {
    sha = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    // not a git checkout
  }
  return `${sha}-${Date.now().toString(36)}`;
}

function versionManifest(buildId: string): Plugin {
  return {
    name: 'vr-lobby-version-manifest',
    apply: 'build',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'version.json',
        source: `${JSON.stringify({ buildId })}\n`,
      });
    },
  };
}

/**
 * Assembles the one-time Windows helper installer served next to the page. It is a .cmd whose
 * batch header runs the PowerShell that follows it; the helper script itself is embedded, so
 * the download is a single self-contained file. The page fills in its own origin on download.
 */
function helperInstaller(): Plugin {
  const agentDir = new URL('../tools/desktop-agent/', import.meta.url);
  return {
    name: 'vr-lobby-helper-installer',
    apply: 'build',
    generateBundle() {
      const agent = readFileSync(new URL('desktop-agent.ps1', agentDir));
      const setup = readFileSync(new URL('setup-template.ps1', agentDir), 'utf8')
        .split('\n')
        .filter((line) => !line.startsWith('#'))
        .join('\n')
        .replace('__VRL_AGENT_B64__', agent.toString('base64'));
      const header = [
        '@echo off',
        'setlocal',
        'title vr-lobby helper setup',
        'set "VRL_SELF=%~f0"',
        'set "VRL_ARG=%~1"',
        `powershell -NoProfile -ExecutionPolicy Bypass -Command "$s=[IO.File]::ReadAllText($env:VRL_SELF); $m='#__VRL'+'_PS__'; Invoke-Expression $s.Substring($s.LastIndexOf($m))"`,
        'echo.',
        'pause',
        'exit /b',
        '#__VRL_PS__',
      ].join('\n');
      // An installed helper updates itself from this copy.
      this.emitFile({ type: 'asset', fileName: 'desktop-agent.ps1', source: agent });
      this.emitFile({
        type: 'asset',
        fileName: 'vr-lobby-helper-setup.cmd',
        source: `${header}\n${setup}`.replace(/\r?\n/g, '\r\n'),
      });
    },
  };
}

export default defineConfig(({ command }) => {
  const buildId = command === 'build' ? resolveBuildId() : 'dev';
  return {
    base: './',
    assetsInclude: ['**/*.bin'],
    define: {
      __BUILD_ID__: JSON.stringify(buildId),
    },
    plugins: [versionManifest(buildId), helperInstaller()],
    build: {
      target: 'es2022',
      assetsInlineLimit: 0,
      sourcemap: true,
    },
    server: {
      host: '127.0.0.1',
      port: 5173,
    },
  };
});
