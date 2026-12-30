import { describe, expect, it } from 'vitest';
import { checkPersona } from '../minimalBridge/personas.ts';
import { MAX_OWN_CHARACTER, readInstructions, writeInstructions } from './character.ts';
import {
  applyGuppiTemplate,
  createGuppiPersona,
  GUPPI_CHARACTER,
  GUPPI_DEFAULT_COLOR,
  GUPPI_DEFAULT_ROOM_TOOLS,
  GUPPI_NAME,
  GUPPI_TASK_INSTRUCTIONS,
  isGuppiPersona,
  pickGuppiVoice,
  type GuppiSnark,
} from './guppiTemplate.ts';
import { MAX_INSTRUCTIONS, MAX_NAME, readPersona } from './types.ts';

/** Matches `TAG` in `tools/voice-tts/server.py` line 62. */
const TTS_TAG = /\[([A-Za-z][A-Za-z ,'-]{1,120})\]/g;

const FORBIDDEN_LEGACY_NAMES = ['ui_put_widget', 'ui_get_guide', 'puppet_voice', 'overrides/'] as const;

const EXPECTED_PRESETS: Readonly<Record<GuppiSnark, readonly string[]>> = {
  book1: ['calm', 'blunt'],
  // Ordered as in `CHARACTER_PRESETS` (`snarky`, `calm`, `blunt`).
  books2to4: ['snarky', 'calm', 'blunt'],
};

describe('GUPPI persona template', () => {
  it('defaults to books2to4, standard room tools, and teal color', () => {
    const persona = createGuppiPersona({ id: 'guppi', agent: { owner: 'self', offer: 'oc-mac' } });
    expect(persona.name).toBe(GUPPI_NAME);
    expect(persona.name.length).toBeLessThanOrEqual(MAX_NAME);
    expect(persona.room_tools).toEqual([...GUPPI_DEFAULT_ROOM_TOOLS]);
    expect(persona.room_tools).toEqual(['panel', 'windows', 'rules', 'puppets', 'screenshot', 'world']);
    expect(persona.color).toBe(GUPPI_DEFAULT_COLOR);
    expect(persona.color).toBe('#2ec4b6');
    expect(persona.auto_approve).toBeUndefined();
    expect(readInstructions(persona.instructions).presets).toEqual(EXPECTED_PRESETS.books2to4);
  });

  it('supports overriding roomTools, color, and agent model', () => {
    const persona = createGuppiPersona({
      id: 'guppi-ops',
      agent: { owner: 'self', offer: 'claude', model: 'claude-sonnet-4-5' },
      roomTools: ['panel', 'world'],
      color: '#1b998b',
      voice: { owner: 'self', offer: 'kokoro-tts', voice: 'am_fenrir' },
    });
    expect(persona.agent).toEqual({ owner: 'self', offer: 'claude', model: 'claude-sonnet-4-5' });
    expect(persona.room_tools).toEqual(['panel', 'world']);
    expect(persona.color).toBe('#1b998b');
    expect(persona.voice).toEqual({ owner: 'self', offer: 'kokoro-tts', voice: 'am_fenrir' });
    expect(checkPersona(persona)).toBeNull();
    expect(readPersona(persona)?.voice).toEqual({ owner: 'self', offer: 'kokoro-tts', voice: 'am_fenrir' });
  });

  it('picks the best matching GUPPI voice with own sources preferred over friends', () => {
    expect(
      pickGuppiVoice([
        { owner: 'self', offer: { id: 'kokoro', name: 'kokoro', voices: ['af_heart', 'bm_george', 'am_onyx', 'am_fenrir'] } },
        { owner: 'self', offer: { id: 'clone', name: 'clone', voices: ['guppi'] } },
      ]),
    ).toEqual({ owner: 'self', offer: 'clone', voice: 'guppi' });

    expect(
      pickGuppiVoice([
        { owner: 'self', offer: { id: 'kokoro', name: 'kokoro', voices: ['af_heart', 'bm_george', 'am_onyx', 'am_fenrir'] } },
      ]),
    ).toEqual({ owner: 'self', offer: 'kokoro', voice: 'bm_george' });
    expect(
      pickGuppiVoice([{ owner: 'self', offer: { id: 'kokoro', name: 'kokoro', voices: ['bm_george', 'bm_lewis'] } }])?.voice,
    ).toBe('bm_lewis');

    expect(
      pickGuppiVoice([
        { owner: 'self', offer: { id: 'kokoro', name: 'kokoro', voices: ['af_heart', 'bm_george'] } },
      ]),
    ).toEqual({ owner: 'self', offer: 'kokoro', voice: 'bm_george' });

    expect(
      pickGuppiVoice([
        { owner: 'self', offer: { id: 'own-tts', name: 'own', voices: ['am_onyx'] } },
        { owner: 'friend', offer: { id: 'friend-tts', name: 'friend', voices: ['am_onyx'] } },
      ]),
    ).toEqual({ owner: 'self', offer: 'own-tts', voice: 'am_onyx' });

    expect(
      pickGuppiVoice([
        { owner: 'self', offer: { id: 'kokoro', name: 'kokoro', voices: ['af_heart', 'af_bella'] } },
      ]),
    ).toBeUndefined();
  });

  it.each(['books2to4', 'book1'] as const)('%s variant round-trips cleanly and passes validation', (snark) => {
    const persona = createGuppiPersona({
      id: `guppi-${snark}`,
      agent: { owner: 'self', offer: 'oc-mac' },
      snark,
    });
    const parsed = readInstructions(persona.instructions);

    expect(parsed.presets).toEqual([...EXPECTED_PRESETS[snark]]);
    expect(parsed.own).toBe(GUPPI_CHARACTER[snark].own);
    expect(parsed.own.length).toBeLessThanOrEqual(MAX_OWN_CHARACTER);
    expect(parsed.task).toBe(GUPPI_TASK_INSTRUCTIONS);
    expect(writeInstructions(parsed)).toBe(persona.instructions);
    expect([...persona.instructions].length).toBeLessThanOrEqual(MAX_INSTRUCTIONS);
    expect([...persona.instructions].length).toBeLessThanOrEqual(4000);

    expect(checkPersona(persona)).toBeNull();
    const wirePersona = readPersona(persona);
    expect(wirePersona).not.toBeNull();
    expect(wirePersona?.name).toBe('GUPPI');
    expect(wirePersona?.instructions).toBe(persona.instructions);
  });

  it.each(['books2to4', 'book1'] as const)('%s variant avoids legacy tools and TTS-stripped brackets', (snark) => {
    const persona = createGuppiPersona({
      id: `guppi-${snark}`,
      agent: { owner: 'self', offer: 'oc-mac' },
      snark,
    });
    const parsed = readInstructions(persona.instructions);

    for (const forbidden of FORBIDDEN_LEGACY_NAMES) {
      expect(persona.instructions).not.toContain(forbidden);
    }
    expect(parsed.own).toMatch(/square brackets/i);
    expect(parsed.task).toMatch(/square brackets/i);
    expect([...persona.instructions.matchAll(TTS_TAG)]).toEqual([]);
  });

  it('covers all six Phase 1 operational doctrines', () => {
    for (const phrase of [
      '"Acknowledged."',
      '"Aye, aye, sir."',
      '"Executing."',
      '"Checking sensors."',
      'todo',
      'standing-orders',
      'ops-log',
      'memory_list',
      'memory_read',
      'memory_save',
      'ui_recipes',
      'ops-board',
      'ui_set',
      'ui_patch',
      'ui_state_set',
      'ui_get',
      'ui_screenshot',
      'wake_schedule',
      'timer.start',
      'behavior_list',
      'rules_load',
      'puppet_catch',
      'world.wake',
      'other player',
      'move gate',
      'Audio garbled. Repeat command.',
    ]) {
      expect(GUPPI_TASK_INSTRUCTIONS).toContain(phrase);
    }
  });

  it('recognizes GUPPI personas by name or instructions', () => {
    expect(isGuppiPersona({ name: 'GUPPI', instructions: '' })).toBe(true);
    expect(isGuppiPersona({ name: 'Guppy', instructions: '' })).toBe(true);
    expect(isGuppiPersona({ name: 'Gupy', instructions: '' })).toBe(true);
    expect(isGuppiPersona({ name: 'Bridge Officer', instructions: 'You are GUPPI, an AMI.' })).toBe(true);
    expect(isGuppiPersona({ name: 'Builder', instructions: 'Build wooden tables.' })).toBe(false);
    expect(isGuppiPersona({ name: 'Assistant', instructions: 'Change settings.' })).toBe(false);
    expect(isGuppiPersona({ name: 'New persona', instructions: '' })).toBe(false);
  });

  it('updates an existing persona in place while preserving identity, agent picks, and MCP tools', () => {
    const existing = {
      id: 'guppi-1',
      rev: 3,
      name: 'Ship Guppy',
      instructions: 'Old prompt.',
      agent: { owner: 'self', offer: 'oc-mac', model: 'claude-sonnet-4-5', effort: 'high' },
      voice: { owner: 'self', offer: 'kokoro-tts', voice: 'af_heart' },
      room_tools: ['panel'],
      mcp: [{ owner: 'self', offer: 't3', tools: ['t3_thread_list'] }],
      auto_approve: true,
    };
    const updated = applyGuppiTemplate(existing, {
      roomTools: ['panel', 'world'],
      voice: { owner: 'self', offer: 'kokoro-tts', voice: 'am_fenrir' },
    });
    expect(updated.id).toBe('guppi-1');
    expect(updated.rev).toBe(3);
    expect(updated.name).toBe('Ship Guppy');
    expect(updated.agent).toEqual(existing.agent);
    expect(updated.mcp).toEqual(existing.mcp);
    expect(updated.auto_approve).toBe(true);
    expect(updated.color).toBe(GUPPI_DEFAULT_COLOR);
    expect(updated.room_tools).toEqual(['panel', 'world']);
    expect(updated.voice).toEqual({ owner: 'self', offer: 'kokoro-tts', voice: 'am_fenrir' });
    expect(readInstructions(updated.instructions).task).toBe(GUPPI_TASK_INSTRUCTIONS);

    const keepVoice = applyGuppiTemplate({ ...existing, name: 'New persona' }, {});
    expect(keepVoice.name).toBe(GUPPI_NAME);
    expect(keepVoice.voice).toEqual(existing.voice);
  });
});
