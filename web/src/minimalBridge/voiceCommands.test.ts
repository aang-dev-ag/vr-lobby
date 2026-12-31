import { describe, expect, it } from 'vitest';
import { readVoiceCommand, type VoiceCommand } from './voiceCommands.ts';

describe('spoken commands', () => {
  it.each<[string, VoiceCommand]>([
    ['Auto mode on.', { action: 'permissions.auto' }],
    ['turn on auto mode', { action: 'permissions.auto' }],
    ['Permissions: auto', { action: 'permissions.auto' }],
    ['Set the permission mode to auto.', { action: 'permissions.auto' }],
    ['Disable auto mode!', { action: 'permissions.ask' }],
    ['auto mode off', { action: 'permissions.ask' }],
    ['set permissions to ask every time', { action: 'permissions.ask' }],
    ['Ask me every time.', { action: 'permissions.ask' }],
    ['Stop.', { action: 'agent.stop' }],
    ['pause the agent', { action: 'agent.pause' }],
    ['Resume', { action: 'agent.resume' }],
    ['stop talking', { action: 'speech.stop' }],
    ['Undo that.', { action: 'change.undo' }],
    ['keep the changes', { action: 'change.keep' }],
  ])('%j', (said, command) => {
    expect(readVoiceCommand(said)).toEqual(command);
  });

  it('leaves a sentence that only mentions one to the agent', () => {
    for (const said of [
      'should I turn on auto mode',
      'auto mode',
      'permissions',
      // The switch that said yes to everything is gone, and so are its words.
      'auto approve on',
      'turn on auto approval',
      'set permissions to bypass',
      // There are no conversations to start or pick by speaking: those are personas' instances.
      'new conversation',
      'conversation two',
      'stop the music in the room',
      'undo the last three walls',
      'keep the door open',
      '',
      `new chat${' '.repeat(200)}`,
    ]) {
      expect(readVoiceCommand(said), said).toBeNull();
    }
  });
});
