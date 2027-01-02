import { describe, expect, it } from 'vitest';
import { UI_TOOLS } from '../../../agentUi/host/tools.ts';
import { THREAD_TOOLS } from '../t3/tools.ts';
import { jsonOf, setup, textOf } from './mcp.testhelper.ts';
import { HELP } from './help.ts';
import { OLD_TOOLS, withCurrentTools } from './oldNames.ts';
import { ROOM_TOOLS } from './tools.ts';
import { DEBUG_TOOL } from './toolsDebug.ts';
import { MEMORY } from './toolsMemory.ts';
import { PERSONA_TOOLS } from './toolsPersonas.ts';

const NOW = new Set([...ROOM_TOOLS, ...UI_TOOLS, ...THREAD_TOOLS, ...MEMORY, ...PERSONA_TOOLS, DEBUG_TOOL].map((t) => t.name));

describe('the tools by their old names', () => {
  it('each lead to a tool there is, and none is still the name of one', () => {
    for (const [old, { name }] of Object.entries(OLD_TOOLS)) {
      expect(NOW, old).toContain(name);
      expect(NOW, old).not.toContain(old);
    }
  });

  it('are carried out, but not offered', async () => {
    const room = await setup();
    const offered = (await room.rpc('tools/list')).result.tools.map((t: { name: string }) => t.name);
    for (const old of Object.keys(OLD_TOOLS)) expect(offered).not.toContain(old);
    await room.call('lobby_say', { text: 'Hello' });
    expect(room.ops.at(-1)).toMatchObject({ op: 'room_caption', args: { text: 'Hello' } });
    await room.call('world_clear');
    expect(room.ops.at(-1)).toEqual({ op: 'clear', args: {} });
    room.replies.window_help = { help: 'How to write one', open: [], max: 6 };
    expect(textOf(await room.call('window_help'))).toContain('How to write one');
    room.replies.puppet_volume = { volume: 0.5 };
    expect(jsonOf(await room.call('puppet_volume', { volume: 0.5 }))).toMatchObject({ volume: 0.5 });
    expect(room.ops.at(-1)).toMatchObject({ op: 'puppet_volume', args: { volume: 0.5 } });
    room.dispose();
  });

  it('are still kept from who may not have the tool', async () => {
    const room = await setup({ allows: (_, name) => name !== 'world_remove' });
    expect((await room.rpc('tools/call', { name: 'world_clear' })).error?.message).toBe('unknown tool "world_clear"');
    room.dispose();
  });

  it('are told by the new ones in what players and agents wrote', () => {
    expect(withCurrentTools('Call `lobby_say`, then ui_state_set; world_clear last. The ui_* tools.')).toBe(
      'Call `chat_say`, then panel_set_state; world_remove (all: true) last. The panel_* tools.',
    );
    expect(withCurrentTools('my_lobby_say_2 and world_get stay')).toBe('my_lobby_say_2 and world_get stay');
  });
});

describe('help_read, world_remove and voice_set', () => {
  it('has a manual for every topic', async () => {
    const room = await setup();
    room.replies.window_help = { help: 'windows' };
    room.replies.world_build = { help: 'prototypes' };
    for (const topic of Object.keys(HELP)) expect(textOf(await room.call('help_read', { topic }))).toMatch(/\w{7}/);
    expect((await room.call('help_read', { topic: 'cooking' })).isError).toBe(true);
    room.dispose();
  });

  it('removes one thing or everything, never by leaving something out', async () => {
    const room = await setup();
    expect((await room.call('world_remove')).isError).toBe(true);
    expect((await room.call('world_remove', { id: 'a', all: true })).isError).toBe(true);
    expect(room.ops).toEqual([]);
    await room.call('world_remove', { id: 'a' });
    expect(room.ops).toEqual([{ op: 'remove', args: { id: 'a' } }]);
    room.dispose();
  });

  it('chooses a voice only where there is one, and tells the volume either way', async () => {
    const room = await setup();
    room.replies.puppet_volume = { volume: 1 };
    expect(jsonOf(await room.call('voice_set'))).toEqual({ voice: null, voices: [], volume: 1 });
    expect(textOf(await room.call('voice_set', { voice: 'af_heart' }))).toContain('unavailable');
    room.dispose();
  });
});
