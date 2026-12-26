import { execSync } from 'node:child_process';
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

export default defineConfig(({ command }) => {
  const buildId = command === 'build' ? resolveBuildId() : 'dev';
  return {
    base: './',
    assetsInclude: ['**/*.bin'],
    define: {
      __BUILD_ID__: JSON.stringify(buildId),
    },
    plugins: [versionManifest(buildId)],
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
