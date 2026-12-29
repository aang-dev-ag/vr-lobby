import { execFileSync, execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';
import { CHANGE_LIMIT, CHANGE_PATHS, LOG_FORMAT, parseChanges, type Change } from './src/changes/log.ts';

/**
 * Unique id for this build. The deployed page polls `version.json` and, when the id changes,
 * swaps the new build in by itself (unless `?autoupdate=0`) — see src/live/hotUpdate.ts.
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

/** The latest changes to the page, for the board in the room (src/changes/). */
function resolveChanges(): Change[] {
  try {
    const log = execFileSync('git', ['log', `-${CHANGE_LIMIT}`, `--format=${LOG_FORMAT}`, '--', ...CHANGE_PATHS], {
      cwd: new URL('../', import.meta.url),
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return parseChanges(log.toString());
  } catch {
    return [];
  }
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
 * Keeps `mountApp` and friends importable from the built entry file, which is how a running page
 * swaps the build in (applyUpdate in src/main.ts). Vite's entry is a wrapper around index.html that
 * imports src/main.ts only for its effects, so without this the exports are dropped.
 */
function liveUpdateExports(): Plugin {
  return {
    name: 'vr-lobby-live-update-exports',
    apply: 'build',
    enforce: 'post',
    transform(code, id) {
      if (!id.endsWith('/index.html')) return null;
      return { code: `${code}\nexport * from '/src/main.ts';\n`, map: null };
    },
    generateBundle(_options, bundle) {
      const entry = Object.values(bundle).find((f) => f.type === 'chunk' && f.isEntry);
      const exported = entry?.type === 'chunk' ? entry.exports : [];
      for (const name of ['mountApp', 'HANDOFF_CONTRACT']) {
        if (!exported.includes(name)) this.error(`Live updates need the entry module to export ${name}`);
      }
    },
  };
}

/**
 * Assembles the one-time Windows helper installer served next to the page. It is a .cmd whose
 * batch header runs the PowerShell that follows it; the helper script itself is embedded, so
 * the download is a single self-contained file. The page fills in its own origin on download.
 */
function buildHelperInstallerSource(agentDir: URL): string {
  const agent = readFileSync(new URL('desktop-agent.ps1', agentDir));
  const setup = readFileSync(new URL('setup-template.ps1', agentDir), 'utf8')
    .split('\n')
    .filter((line) => !line.startsWith('#'))
    .join('\n')
    .replace('__VRL_AGENT_B64__', agent.toString('base64'));
  const version = /^\$ProtocolVersion = (\d+)\r?$/m.exec(agent.toString('utf8'))?.[1];
  if (!version) throw new Error('desktop-agent.ps1 is missing its $ProtocolVersion');
  const header = [
    '@echo off',
    // Read by the page before it offers the file: installerVersion() in src/screen/desktopAgent.ts.
    `rem vr-lobby helper version ${version}`,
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
  return `${header}\n${setup}`.replace(/\r?\n/g, '\r\n');
}

function helperInstaller(): Plugin {
  const agentDir = new URL('../tools/desktop-agent/', import.meta.url);
  return {
    name: 'vr-lobby-helper-installer',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = req.url?.split('?')[0] ?? '';
        if (pathname.endsWith('/desktop-agent.ps1')) {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          res.end(readFileSync(new URL('desktop-agent.ps1', agentDir)));
          return;
        }
        if (!pathname.endsWith('/vr-lobby-helper-setup.cmd')) {
          next();
          return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end(buildHelperInstallerSource(agentDir));
      });
    },
    generateBundle() {
      // An installed helper updates itself from this copy.
      this.emitFile({
        type: 'asset',
        fileName: 'desktop-agent.ps1',
        source: readFileSync(new URL('desktop-agent.ps1', agentDir)),
      });
      this.emitFile({
        type: 'asset',
        fileName: 'vr-lobby-helper-setup.cmd',
        source: buildHelperInstallerSource(agentDir),
      });
    },
  };
}

/**
 * Tests compare files as text (`?raw`): docs against the code they quote, the bridge against the page.
 * A Windows checkout may have CRLF line ends (git's `core.autocrlf`), which they are not about.
 */
function lfRawImportsInTests(): Plugin {
  return {
    name: 'vr-lobby-lf-raw-imports',
    enforce: 'pre',
    load(id) {
      if (!process.env.VITEST || !id.endsWith('?raw')) return null;
      const text = readFileSync(id.slice(0, -'?raw'.length), 'utf8').replace(/\r\n/g, '\n');
      return `export default ${JSON.stringify(text)};`;
    },
  };
}

export default defineConfig(({ command }) => {
  const buildId = command === 'build' ? resolveBuildId() : 'dev';
  return {
    base: './',
    assetsInclude: ['**/*.bin', '**/*.glb'],
    define: {
      __BUILD_ID__: JSON.stringify(buildId),
      __CHANGES__: JSON.stringify(resolveChanges()),
    },
    plugins: [versionManifest(buildId), liveUpdateExports(), helperInstaller(), lfRawImportsInTests()],
    build: {
      target: 'es2022',
      assetsInlineLimit: 0,
      sourcemap: true,
      rolldownOptions: {
        // Vite drops the entry's exports by default; see liveUpdateExports().
        preserveEntrySignatures: 'strict',
        output: {
          // Three.js keeps its own file, whose name only changes when Three.js does. A live update
          // then reuses the copy already running and downloads just the app code. Its add-ons are
          // left out: the GLTFLoader is only downloaded by a room that shows a model.
          codeSplitting: { groups: [{ name: 'three', test: /node_modules[\\/]three[\\/](?!examples[\\/])/ }] },
        },
      },
    },
    server: {
      host: '127.0.0.1',
      port: 5173,
    },
  };
});
