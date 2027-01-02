/**
 * What each agent program is started with: its variables and private folders. This is the agents' setup;
 * the bridge's configuration only names the program and allows the page to set these (`page_env`).
 * What the configuration sets itself stays as it is there.
 */
import type { Manifest } from '../../../minimalBridge/wire.ts';
import { ROOM_SERVER, UNASKED_ROOM_TOOLS } from './roomTools.ts';
import { launchSetup, programName } from './setup.ts';

export interface Launch {
  env?: Record<string, string>;
  /** Variables that name a folder below the bridge's configuration folder. */
  env_dirs?: Record<string, string>;
}

/** The variables that point a program's home, settings and temporary files into `base`. */
function isolated(base: string, more: Record<string, string>): Record<string, string> {
  return {
    HOME: `${base}/home`,
    USERPROFILE: `${base}/home`,
    TMPDIR: `${base}/tmp`,
    TMP: `${base}/tmp`,
    TEMP: `${base}/tmp`,
    npm_config_cache: `${base}/npm-cache`,
    ...Object.fromEntries(Object.entries(more).map(([name, folder]) => [name, `${base}/${folder}`])),
  };
}

/** The room's tools that run unasked are the same list the page itself goes by. */
function openCodeConfig(): string {
  const permission = {
    '*': 'deny',
    read: 'allow',
    glob: 'allow',
    grep: 'allow',
    edit: 'ask',
    write: 'ask',
    external_directory: 'deny',
    [`${ROOM_SERVER}_*`]: 'ask',
    ...Object.fromEntries(UNASKED_ROOM_TOOLS.map((tool) => [`${ROOM_SERVER}_${tool}`, 'allow'])),
  };
  return JSON.stringify({ permission, agent: { build: { permission } } });
}

const PROGRAMS: ReadonlyArray<{ named: string; launch: () => Launch }> = [
  {
    named: 'claude',
    launch: () => ({
      // Its instructions come from the page alone: no CLAUDE.md of the folder it runs in.
      env: { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1' },
      env_dirs: isolated('claude-isolated', { CLAUDE_CONFIG_DIR: 'config', APPDATA: 'appdata', LOCALAPPDATA: 'local-appdata' }),
    }),
  },
  {
    named: 'opencode',
    launch: () => ({
      env: {
        OPENCODE_DISABLE_PROJECT_CONFIG: '1',
        OPENCODE_CONFIG_PROJECT_DISABLE: '1',
        OPENCODE_DISABLE_CLAUDE_CODE: '1',
        OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: '1',
        OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: '1',
        OPENCODE_DISABLE_AUTOUPDATE: '1',
        OPENCODE_CONFIG_CONTENT: openCodeConfig(),
      },
      env_dirs: isolated('opencode-isolated', {
        XDG_CONFIG_HOME: 'xdg/config',
        XDG_DATA_HOME: 'xdg/data',
        XDG_CACHE_HOME: 'xdg/cache',
        XDG_STATE_HOME: 'xdg/state',
        OPENCODE_CONFIG_DIR: 'config',
      }),
    }),
  },
];

/** For the program `id` (`<bridge>/<name>` of another bridge): nothing where its bridge does not take it. */
export function launchOf(id: string, manifest: Manifest | null | undefined): Launch {
  if (!manifest?.executables.find((e) => e.id === id)?.page_env) return {};
  const name = programName(id).toLowerCase();
  const built = PROGRAMS.find((p) => name.includes(p.named))?.launch() ?? {};
  const set = launchSetup(id);
  if (Object.keys(set).length === 0) return built;
  const env = { ...built.env, ...set };
  // The player's OpenCode settings are added to the built-in ones, so that they need not repeat the permissions.
  const config = built.env?.[OPENCODE_CONFIG];
  if (config !== undefined && set[OPENCODE_CONFIG] !== undefined) env[OPENCODE_CONFIG] = merged(config, set[OPENCODE_CONFIG]);
  return { ...built, env };
}

const OPENCODE_CONFIG = 'OPENCODE_CONFIG_CONTENT';

/** `over` laid on `base`, object by object. What is not JSON stands as the player wrote it. */
function merged(base: string, over: string): string {
  const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  const lay = (a: unknown, b: unknown): unknown =>
    object(a) && object(b) ? { ...a, ...Object.fromEntries(Object.entries(b).map(([k, v]) => [k, lay(a[k], v)])) } : b;
  try {
    return JSON.stringify(lay(JSON.parse(base), JSON.parse(over)));
  } catch {
    return over;
  }
}
