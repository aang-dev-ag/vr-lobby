/**
 * The model and the effort (thought level) of a session, as the agent offers them: the `configOptions`
 * of categories `model` and `thought_level` (and the usual ids without one), and the older `models`
 * (`currentModelId`, `availableModels`). And the agents there are to choose from.
 */
import {
  cleanText,
  MAX_CONFIG_NAME_CHARS,
  MAX_CONFIG_VALUE_CHARS,
  MAX_EFFORT_OPTIONS,
  MAX_MODEL_OPTIONS,
  MAX_PROVIDERS,
  type AgentConfigSelector,
  type ConfigChoice,
  type ProvidersState,
} from '../../../agentUi/types.ts';
import type { Manifest } from '../../../minimalBridge/wire.ts';
import { isObject, type Json } from '../../../shared/json.ts';
import { plain } from './modes.ts';

export type ConfigKind = 'model' | 'effort';

const EFFORT_IDS = new Set(['effort', 'thoughtlevel', 'thinking', 'thinkinglevel', 'reasoningeffort']);

/** One selector of the open session. */
export interface OptionSelector {
  /** Null for the older `models`, which has no config option. */
  configId: string | null;
  current: string;
  available: ConfigChoice[];
}

const idOf = (v: unknown): string | null => (typeof v === 'string' && v !== '' && v.length <= MAX_CONFIG_VALUE_CHARS ? v : null);

function choices(list: unknown, key: 'value' | 'modelId', max: number, out: ConfigChoice[]): void {
  for (const item of Array.isArray(list) ? list : []) {
    if (out.length >= max) return;
    if (!isObject(item)) continue;
    // Config options may come in groups.
    if (key === 'value' && Array.isArray(item.options)) {
      choices(item.options, key, max, out);
      continue;
    }
    const value = idOf(item[key]);
    if (value === null || out.some((o) => o.value === value)) continue;
    out.push({ value, name: cleanText(item.name, MAX_CONFIG_NAME_CHARS) || cleanText(value, MAX_CONFIG_NAME_CHARS) });
  }
}

function selector(option: Json, max: number): OptionSelector | null {
  const configId = idOf(option.id);
  const current = idOf(option.currentValue);
  if (configId === null || current === null) return null;
  const available: ConfigChoice[] = [];
  choices(option.options, 'value', max, available);
  return { configId, current, available };
}

export interface OptionsSnapshot {
  model: OptionSelector | null;
  effort: OptionSelector | null;
}

export class SessionOptions {
  private model: OptionSelector | null = null;
  private effort: OptionSelector | null = null;

  clear(): void {
    this.model = null;
    this.effort = null;
  }

  snapshot(): OptionsSnapshot {
    return { model: this.model, effort: this.effort };
  }

  restore(snapshot: OptionsSnapshot): void {
    this.model = snapshot.model;
    this.effort = snapshot.effort;
  }

  /**
   * Takes in an answer to `session/new`, `session/load` or `session/set_config_option`, or an update:
   * whatever of it is about model and effort.
   */
  absorb(said: Json): void {
    if (Array.isArray(said.configOptions)) this.absorbOptions(said.configOptions);
    const models = isObject(said.models) ? said.models : null;
    const current = models && idOf(models.currentModelId);
    if (models && current && (this.model === null || this.model.configId === null)) {
      const available: ConfigChoice[] = [];
      choices(models.availableModels, 'modelId', MAX_MODEL_OPTIONS, available);
      this.model = { configId: null, current, available };
    }
  }

  private absorbOptions(options: unknown[]): void {
    let model: OptionSelector | null = null;
    let effort: OptionSelector | null = null;
    for (const option of options) {
      if (!isObject(option) || (option.type !== undefined && option.type !== 'select')) continue;
      const category = typeof option.category === 'string' ? option.category : '';
      const named = plain(typeof option.id === 'string' ? option.id : '');
      if (!model && (category === 'model' || (!category && named === 'model'))) model = selector(option, MAX_MODEL_OPTIONS);
      else if (!effort && (category === 'thought_level' || (!category && EFFORT_IDS.has(named)))) effort = selector(option, MAX_EFFORT_OPTIONS);
    }
    // `configOptions` is always the full set; a model known only from `models` stays.
    if (model || this.model?.configId) this.model = model;
    this.effort = effort;
  }

  selector(kind: ConfigKind): OptionSelector | null {
    return kind === 'model' ? this.model : this.effort;
  }

  /** The older `models` has no answer that says what is set now. */
  setLegacyModel(value: string): void {
    if (this.model && this.model.configId === null) this.model = { ...this.model, current: value };
  }

  view(kind: ConfigKind): AgentConfigSelector | null {
    const s = this.selector(kind);
    return s && s.available.length > 0 ? { current: s.current, options: s.available } : null;
  }
}

/** Where an agent of the manifest is reached. */
export interface AgentSource {
  id: string;
  kind: 'exec' | 'ws' | 'http';
}

/**
 * The agents to choose from: every `stdio-lines` executable. An endpoint is one only when the
 * preferences name it (`chosen`), as the manifest does not say what speaks behind it.
 */
export function agentSources(manifest: Manifest | null, chosen?: string): AgentSource[] {
  if (!manifest) return [];
  const sources: AgentSource[] = manifest.executables.filter((e) => e.kind === 'stdio-lines').map((e) => ({ id: e.id, kind: 'exec' }));
  const endpoint = manifest.endpoints.find((e) => e.id === chosen);
  // An agent speaks messages: not a byte stream or datagrams.
  if (endpoint && (endpoint.protocol === 'http' || endpoint.protocol === 'ws') && !sources.some((s) => s.id === endpoint.id)) {
    sources.push({ id: endpoint.id, kind: endpoint.protocol });
  }
  return sources.slice(0, MAX_PROVIDERS);
}

export function providersState(sources: readonly AgentSource[], active: string | null): ProvidersState {
  return {
    active: sources.some((s) => s.id === active) ? active : null,
    providers: sources.map((s) => ({ id: s.id, name: cleanText(s.id, 24) || s.id, transport: s.kind === 'exec' ? 'stdio' : s.kind })),
  };
}
