/**
 * Typing into the persona windows: which field is open, writing down what was typed in it, and the presses that
 * open and clear one.
 */
import { guestActing } from '../ui/guest.ts';
import type { PageMessage, Persona } from '../world/linkFrames.ts';
import { agentSetup } from './agentSetup.ts';
import { MAX_OWN_CHARACTER, readInstructions, writeInstructions, type Instructions } from './character.ts';
import type { PersonaV2, RenameFrame } from './instances.ts';
import type { PersonaOptions } from './options.ts';
import type { PersonaStore } from './store.ts';
import { block, line, MAX_INSTRUCTIONS, MAX_NAME, MAX_SAY } from './types.ts';
import type { FieldId, PanelModel } from './view.ts';

/** As long as a variable's value may be typed. */
const MAX_VARIABLE = 16_000;
const FIELD_LABELS: Record<FieldId, string> = {
  name: "the persona's name",
  character: "the persona's character",
  instructions: "the persona's instructions",
  say: 'your words to the persona',
  instance_name: "this one's name",
  told_all: 'your instructions for all personas',
  told_program: 'your instructions for this program',
  var_name: "the variable's name",
  var_value: "the variable's value",
};

const clampRange = (text: string, range: readonly [number, number]): readonly [number, number] => {
  const len = text.length;
  const clamp = (n: number): number => Math.min(len, Math.max(0, Math.round(n)));
  const a = clamp(range[0]);
  const b = clamp(range[1]);
  return a <= b ? [a, b] : [b, a];
};

export function createFields(deps: {
  model: PanelModel;
  store: PersonaStore;
  opts: PersonaOptions;
  save: (persona: PersonaV2) => void;
  note: (text: string) => void;
  render: () => void;
}) {
  const { model, store, opts, save, note, render } = deps;

  const commitField = (silent = false): void => {
    const field = model.field;
    if (!field) return;
    model.field = null;
    opts.field.close();
    const screen = model.screen;
    const persona = screen.at === 'edit' ? store.get(screen.id) : null;
    if (field.id === 'instance_name' && screen.at === 'instance') {
      const frame: RenameFrame = { type: 'persona.rename', instance: screen.convo, name: line(field.value, MAX_NAME) };
      opts.sendBridge(frame as unknown as PageMessage);
    } else if (field.id === 'told_all' || field.id === 'told_program') {
      const program = model.inspection?.program ?? '';
      agentSetup()?.setInstruction(field.id === 'told_all' ? 'all' : 'program', program, block(field.value, MAX_INSTRUCTIONS));
    } else if (field.id === 'var_name') model.draft = { ...model.draft, name: field.value.replace(/[^A-Za-z0-9_]/g, '').slice(0, 128) };
    else if (field.id === 'var_value') model.draft = { ...model.draft, value: field.value };
    else if (field.id === 'say') model.say = line(block(field.value, MAX_SAY).replace(/\n/g, ' '), MAX_SAY);
    else if (persona && field.id === 'name') {
      const name = line(field.value, MAX_NAME) || persona.name;
      if (name !== persona.name) save({ ...persona, name });
    } else if (persona) {
      const typed = block(field.value, MAX_INSTRUCTIONS);
      rewrite(persona, field.id === 'character' ? { own: typed } : { task: typed });
    }
    if (!silent) render();
  };

  /** Changes a part of the instructions: the character or what it is there to do. */
  const rewrite = (persona: Persona, part: Partial<Instructions>): void => {
    const instructions = writeInstructions({ ...readInstructions(persona.instructions), ...part });
    if (instructions === persona.instructions) return;
    // Never cut short: the owner approves what they read.
    if (instructions.length > MAX_INSTRUCTIONS) return note('Its character and instructions are too long together. Shorten one of them.');
    save({ ...persona, instructions });
  };

  /** How much the field of a part of the instructions takes: what the other part leaves of the whole. */
  const roomFor = (id: 'character' | 'instructions'): number => {
    const persona = model.screen.at === 'edit' ? store.get(model.screen.id) : null;
    const parts = readInstructions(persona?.instructions ?? '');
    // One letter of the part itself, so that what goes around it is counted too.
    const around = writeInstructions({ ...parts, [id === 'character' ? 'own' : 'task']: 'x' }).length - 1;
    const room = Math.max(0, MAX_INSTRUCTIONS - around);
    return id === 'character' ? Math.min(MAX_OWN_CHARACTER, room) : room;
  };

  return {
    commitField,
    rewrite,
    /** A press on a field, with where in its text it went. */
    field(this: void, id: FieldId, value: string, selection?: readonly [number, number]) {
      // A field changes hands when the other of the two presses it: the owner takes it back, or the friend
      // gets one the owner left (the window holds their press off while the owner is at it).
      if (model.field && guestActing() === (opts.field.guestLabel() === null)) commitField();
      if (model.field?.id === id) {
        const next = clampRange(model.field.value, selection ?? [model.field.value.length, model.field.value.length]);
        const cur = model.field.selection;
        if (cur[0] === next[0] && cur[1] === next[1]) return;
        model.field = { ...model.field, selection: next };
        opts.field.setSelection(next[0], next[1]);
        render();
        return;
      }
      commitField(true);
      // Tapping Name selects the whole text so voice or keyboard typing replaces it cleanly.
      const initSel: readonly [number, number] = selection
        ? clampRange(value, selection)
        : id === 'name'
          ? [0, value.length]
          : [value.length, value.length];
      model.field = { id, value, selection: initSel };
      const max =
        id === 'name' || id === 'instance_name' ? MAX_NAME : id === 'say' ? MAX_SAY : id === 'var_name' ? 128 : id === 'var_value' ? MAX_VARIABLE
        : id === 'character' || id === 'instructions' ? roomFor(id) : MAX_INSTRUCTIONS;
      opts.field.open({
        value,
        max,
        label: FIELD_LABELS[id],
        selection: initSel,
        onChange: (next, sel) => {
          if (model.field?.id !== id) return;
          model.field = { id, value: next, selection: sel };
          render();
        },
        onSelection: (sel) => {
          if (model.field?.id !== id) return;
          const cur = model.field.selection;
          if (cur[0] === sel[0] && cur[1] === sel[1]) return;
          model.field = { ...model.field, selection: sel };
          render();
        },
        onDone: () => commitField(),
      });
      render();
    },
    clearField(this: void, id: FieldId) {
      if (model.field?.id !== id) return;
      model.field = { id, value: '', selection: [0, 0] };
      opts.field.clear();
      render();
    },
  };
}
