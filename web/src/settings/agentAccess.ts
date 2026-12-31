/**
 * The config map as agents have it (minimalBridge/assistant/settingsTools.ts): read all of it, change any
 * of it. A change that opens up something of the player's (`confirm`) is made only on their own press.
 */
import { readSetting, refusal, SECTIONS, type Registry, type Setting } from './registry.ts';

export interface SettingView {
  key: string;
  section: string;
  group: string;
  label: string;
  help?: string;
  kind: Setting['kind'];
  value: string;
  options?: ReadonlyArray<{ value: string; name: string }>;
  min?: number;
  max?: number;
  step?: number;
  /** A change may wait for the player to allow it. */
  asks_player?: true;
}

export interface Question {
  /** Which agent asks. */
  who: string;
  label: string;
  /** What it is to become; a secret is not said. */
  value: string;
  why: string;
}

export interface AgentSettings {
  list(): SettingView[];
  change(key: string, value: string, who: string): Promise<{ ok: boolean; text: string }>;
}

function view(s: Setting): SettingView {
  return {
    key: s.key,
    section: SECTIONS.find((section) => section.id === s.section)!.label,
    group: s.group,
    label: s.label,
    ...(s.help ? { help: s.help } : {}),
    kind: s.kind,
    value: readSetting(s),
    ...(s.kind === 'choice' ? { options: s.options().map(({ value, name }) => ({ value, name })) } : {}),
    ...(s.kind === 'number' ? { min: s.min, max: s.max, step: s.step } : {}),
    ...(s.confirm ? { asks_player: true as const } : {}),
  };
}

export function createAgentSettings(registry: Registry, ask: (question: Question) => Promise<boolean>): AgentSettings {
  return {
    list: () => registry.list().map(view),
    async change(key, value, who) {
      const setting = registry.find(key);
      if (!setting) return { ok: false, text: 'there is no such setting: see settings_get' };
      const why = refusal(setting, value);
      if (why !== null) return { ok: false, text: `${key}: ${why}` };
      const secret = setting.kind === 'text' && setting.secret === true;
      if (setting.kind !== 'action' && !secret && readSetting(setting) === value) return { ok: true, text: `${key} is already ${value}` };
      const reason = setting.confirm?.(value) ?? null;
      const shown = secret ? 'a new value' : value;
      if (reason !== null && !(await ask({ who, label: setting.label, value: shown, why: reason }))) {
        return { ok: false, text: `your player did not allow the change of ${key}` };
      }
      const failed = registry.write(key, value);
      return failed === null ? { ok: true, text: setting.kind === 'action' ? `${key} was run` : `${key} is now ${shown}` } : { ok: false, text: `${key}: ${failed}` };
    },
  };
}
