import { cleanLine } from './text.js';

/**
 * Model and effort/thought-level selectors exposed by an ACP v1 session.
 *
 * Companion to `modes.js`: reads `configOptions` (categories `model` and `thought_level`, plus
 * common fallback ids) and legacy `models` (`currentModelId` / `availableModels`).
 *
 * @typedef {{ value: string, name: string }} ConfigChoice
 * @typedef {{ current: string, options: ConfigChoice[] }} ConfigView
 * @typedef {'model' | 'effort'} ConfigKind
 *
 * @typedef {object} OptionSelector
 * @property {string | null} configId  Null for legacy `session.models` (no `configOptions` entry).
 * @property {string} current
 * @property {ConfigChoice[]} available
 */

export const MAX_MODEL_OPTIONS = 256;
export const MAX_EFFORT_OPTIONS = 16;
export const MAX_CONFIG_ID_CHARS = 160;
export const MAX_CONFIG_NAME_CHARS = 80;

const EFFORT_IDS = new Set(['effort', 'thoughtlevel', 'thinking', 'thinkinglevel', 'reasoningeffort']);

/** @param {string} text */
const plain = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** @param {unknown} v @returns {v is string} */
const isValue = (v) => typeof v === 'string' && v !== '' && v.length <= MAX_CONFIG_ID_CHARS;

/** @param {unknown} list @param {'value' | 'modelId'} key @param {number} max @returns {ConfigChoice[]} */
function readChoices(list, key, max) {
  /** @type {ConfigChoice[]} */
  const out = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    if (out.length >= max) break;
    if (!isObject(item)) continue;
    // ACP v1 config options may be grouped under `{ group, options: [...] }`.
    if (key === 'value' && Array.isArray(item.options)) {
      for (const nested of readChoices(item.options, key, max - out.length)) {
        if (seen.has(nested.value)) continue;
        seen.add(nested.value);
        out.push(nested);
      }
      continue;
    }
    const rawVal = item[key];
    if (!isValue(rawVal) || seen.has(rawVal)) continue;
    seen.add(rawVal);
    const label = cleanLine(item.name, MAX_CONFIG_NAME_CHARS) || cleanLine(rawVal, MAX_CONFIG_NAME_CHARS);
    out.push({ value: rawVal, name: label });
  }
  return out;
}

/** Tracks the active session's model and effort options. */
export class SessionOptions {
  /** @type {OptionSelector | null} */
  #model = null;
  /** @type {OptionSelector | null} */
  #effort = null;

  clear() {
    this.#model = null;
    this.#effort = null;
  }

  /**
   * Absorbs `configOptions` (or legacy `models`) from `session/new`, `session/load`,
   * `session/set_config_option`, or `config_option_update`.
   * @param {Record<string, unknown>} said
   * @returns {boolean}  Whether model or effort state changed.
   */
  absorb(said) {
    const before = JSON.stringify([this.#model, this.#effort]);
    if (Array.isArray(said.configOptions)) {
      /** @type {OptionSelector | null} */
      let foundModel = null;
      /** @type {OptionSelector | null} */
      let foundEffort = null;
      for (const o of said.configOptions) {
        if (!isObject(o) || !isValue(o.id) || !isValue(o.currentValue)) continue;
        if (o.type !== undefined && o.type !== 'select') continue;
        const cat = typeof o.category === 'string' ? o.category : '';
        const idPlain = plain(o.id);
        if (!foundModel && (cat === 'model' || (cat === '' && idPlain === 'model'))) {
          const available = readChoices(o.options, 'value', MAX_MODEL_OPTIONS);
          foundModel = { configId: o.id, current: o.currentValue, available };
        } else if (!foundEffort && (cat === 'thought_level' || (cat === '' && EFFORT_IDS.has(idPlain)))) {
          const available = readChoices(o.options, 'value', MAX_EFFORT_OPTIONS);
          foundEffort = { configId: o.id, current: o.currentValue, available };
        }
      }
      if (foundModel) this.#model = foundModel;
      else if (this.#model?.configId !== null) this.#model = null;
      if (foundEffort) this.#effort = foundEffort;
      else this.#effort = null;
    }
    // Legacy `models` fallback when the agent does not expose a `configOptions` model selector.
    if ((!this.#model || this.#model.configId === null) && isObject(said.models) && isValue(said.models.currentModelId)) {
      const available = readChoices(said.models.availableModels, 'modelId', MAX_MODEL_OPTIONS);
      this.#model = { configId: null, current: said.models.currentModelId, available };
    }
    return JSON.stringify([this.#model, this.#effort]) !== before;
  }

  /** @param {ConfigKind} kind @returns {OptionSelector | null} */
  selector(kind) {
    return kind === 'model' ? this.#model : this.#effort;
  }

  /**
   * Checks whether `value` is offered for `kind`.
   * @param {ConfigKind} kind @param {string} value
   */
  hasOption(kind, value) {
    const sel = this.selector(kind);
    return Boolean(sel && sel.available.some((o) => o.value === value));
  }

  /**
   * View for `HostedAgent` (`protocol/agent-ui.md` §7). Optional `filterValues` restricts and orders
   * model choices while always keeping the currently active value visible.
   * @param {ConfigKind} kind @param {string[]} [filterValues]
   * @returns {ConfigView | undefined}
   */
  view(kind, filterValues) {
    const sel = this.selector(kind);
    if (!sel || sel.available.length === 0) return undefined;
    let options = sel.available;
    if (kind === 'model' && filterValues && filterValues.length > 0) {
      /** @type {ConfigChoice[]} */
      const filtered = [];
      for (const wanted of filterValues) {
        const hit = sel.available.find((o) => o.value === wanted);
        if (hit && !filtered.some((x) => x.value === hit.value)) filtered.push(hit);
      }
      if (!filtered.some((o) => o.value === sel.current)) {
        const active = sel.available.find((o) => o.value === sel.current) ?? {
          value: sel.current,
          name: cleanLine(sel.current, MAX_CONFIG_NAME_CHARS),
        };
        filtered.unshift(active);
      }
      options = filtered;
    }
    return { current: sel.current, options: options.map((o) => ({ value: o.value, name: o.name })) };
  }
}
