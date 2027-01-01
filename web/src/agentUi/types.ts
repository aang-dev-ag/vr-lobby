/**
 * What the host tells the view beside the panel (panelSchema.ts): the hosted agent, its question to the player and
 * its pending change, with the lengths of their texts. `protocol/agent-ui.md` §7. Both ends are in the player's own
 * page: these are types, not a wire format.
 */

/** Logical pixels across the panel. */
export const PANEL_WIDTH = 1024;

export const MAX_TEXT = 500;
export const MAX_TITLE = 60;
export const MAX_PERMISSION_OPTIONS = 8;
export const MAX_DETAIL_LINES = 8;
export const MAX_DETAIL_CHARS = 200;
export const MAX_CHANGES = 32;
export const MAX_PROVIDERS = 32;
export const MAX_MODEL_OPTIONS = 256;
export const MAX_EFFORT_OPTIONS = 16;
export const MAX_CONFIG_VALUE_CHARS = 160;
export const MAX_CONFIG_NAME_CHARS = 80;

export type AgentStatus = 'starting' | 'idle' | 'working' | 'waiting-permission' | 'error' | 'stopped';
export type PermissionOptionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';

export interface Permission {
  id: string;
  title: string;
  kind: string;
  detail: string[];
  options: Array<{ id: string; name: string; kind: PermissionOptionKind }>;
}

export type ProviderTransport = 'stdio' | 'relay' | 'ws' | 'http';

export interface ProviderInfo {
  id: string;
  name: string;
  transport: ProviderTransport;
}

export interface ProvidersState {
  active: string | null;
  providers: ProviderInfo[];
}

export interface ConfigChoice {
  value: string;
  name: string;
  /** What choosing it does, in a few words. */
  note?: string;
}

export interface AgentConfigSelector {
  current: string;
  options: ConfigChoice[];
}

export interface HostedAgent {
  name: string;
  status: AgentStatus;
  /** Configured provider id, when hosted via `config.json` providers. */
  provider_id?: string;
  activity?: string;
  error?: { code: string; message: string };
  permission?: Permission;
  /** The agent's own permission mode, as it calls it. */
  mode?: string;
  /** Selectable ACP model options, when exposed by the agent. */
  model?: AgentConfigSelector;
  /** Selectable ACP effort / thought level options, when exposed by the agent. */
  effort?: AgentConfigSelector;
  /**
   * The agent's permission modes, by its own ids and names, and the one its owner chose for it. Where this is
   * there, it is what the player chooses among.
   */
  permissions?: AgentConfigSelector;
  /** Why the agent is not in the mode chosen for it, and asks every time: it has no such mode, or did not take it. */
  permission_note?: string;
  /** The player is to confirm that the mode of `title` goes on. `title` is the host's own question. */
  confirm?: { id: string; kind: 'permission_mode'; title?: string };
  /** The player stopped this conversation; queued prompts and wakes wait until it is resumed. */
  paused?: true;
}

export interface Change {
  label: string;
  changes: Array<{ kind: 'added' | 'updated' | 'removed'; what: 'widget' | 'layout' | 'other'; id?: string }>;
}

// The characters §3 has the host remove: controls, zero-width and bidirectional controls.
const STRIP_KEEP_NEWLINE = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;
const STRIP = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;

/** Plain text of at most `max` characters, without the characters that could hide or reorder it. */
export function cleanText(raw: unknown, max = MAX_TEXT, keepNewlines = false): string {
  if (typeof raw !== 'string') return '';
  // Cut first: a huge string is not scanned whole.
  const cut = raw.length > max * 4 ? raw.slice(0, max * 4) : raw;
  return cut.replace(keepNewlines ? STRIP_KEEP_NEWLINE : STRIP, '').slice(0, max);
}

/** What stands for a value that is missing, or is not a number under a numeric format. */
export const NO_VALUE = '—';

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** A state value as the panel shows it, by §3 `format`. */
export function formatValue(value: unknown, format = 'text'): string {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return NO_VALUE;
    // `+ 0` turns a negative zero into zero.
    switch (format) {
      case 'integer':
        return String(Math.round(value) + 0);
      case 'decimal1': {
        const text = value.toFixed(1);
        return text === '-0.0' ? '0.0' : text;
      }
      case 'percent':
        return `${Math.round(value * 100) + 0}%`;
      case 'duration': {
        const total = Math.max(0, Math.ceil(value));
        const h = Math.floor(total / 3600);
        const m = Math.floor((total % 3600) / 60);
        const s = total % 60;
        return h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${m}:${pad2(s)}`;
      }
      default:
        // `text`, and a format this version does not know: at most 3 decimals.
        return String(Math.round(value * 1000) / 1000 + 0);
    }
  }
  if (format === 'integer' || format === 'decimal1' || format === 'percent' || format === 'duration') return NO_VALUE;
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return NO_VALUE;
}
