import { describe, expect, it } from 'vitest';
import { readVoiceCommand, type VoiceCommand } from './voiceCommands.ts';

describe('spoken commands', () => {
  it.each<[string, VoiceCommand]>([
    ['Auto-approve on.', { action: 'auto_approve.on' }],
    ['turn on auto approval', { action: 'auto_approve.on' }],
    ['Disable auto approve!', { action: 'auto_approve.off' }],
    ['New conversation.', { action: 'conversation.new' }],
    ['start a new chat', { action: 'conversation.new' }],
    ['Show me my sessions', { action: 'conversation.list' }],
    ['what chats do I have', { action: 'conversation.list' }],
    ['conversation two', { action: 'conversation.open', number: 2 }],
    ['Switch to conversation number 3.', { action: 'conversation.open', number: 3 }],
    ['resume chat 9', { action: 'conversation.open', number: 9 }],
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
      'should I turn on auto approve',
      'auto approve',
      'new conversation about boats',
      'conversation ten',
      'conversation 12',
      'stop the music in the room',
      'undo the last three walls',
      'keep the door open',
      '',
      `new chat${' '.repeat(200)}`,
    ]) {
      expect(readVoiceCommand(said), said).toBeNull();
    }
  });

  it('knows no hand-over to a desktop app', () => {
    for (const said of [
      'open this on the desktop',
      'send it over to my Claude desktop app',
      'put the conversation in the desktop app',
      'hand this chat to the desktop',
      'show this conversation in Claude desktop',
    ]) {
      expect(readVoiceCommand(said), said).toBeNull();
    }
  });
});
