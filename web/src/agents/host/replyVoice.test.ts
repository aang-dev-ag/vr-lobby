import { describe, expect, it } from 'vitest';
import { Sentences } from '../../speech/sentences.ts';
import { MAX_SAY_CHARS } from '../agentLink.ts';
import { createReplyVoice } from './replyVoice.ts';

const agent = { id: 'acp', name: 'Guppi' };

function setup(atOnce = true) {
  const heard: string[] = [];
  const replies = createReplyVoice({
    atOnce: () => atOnce,
    begin: () => {
      const sentences = new Sentences();
      return {
        push: (piece) => void heard.push(...sentences.pushChunks(piece)),
        finish: () => void heard.push(...sentences.flushChunks()),
        leave: () => sentences.taken,
        cancel: () => void heard.push('(cancelled)'),
      };
    },
  });
  const write = (...pieces: string[]): void => pieces.forEach((piece) => replies.piece('c1', piece, agent));
  return { replies, heard, write };
}

describe('an answer that is said while it is written', () => {
  it('is heard sentence by sentence, and no further than one that is said at once', () => {
    const { replies, heard, write } = setup();
    write('\n', ' It is done. ', 'Look');
    expect(heard).toEqual(['It is done.']);
    write(' behind you.', ` ${'x'.repeat(MAX_SAY_CHARS)}`, ' Never heard.');
    replies.take('c1').stream?.finish();
    expect(heard.join(' ')).toHaveLength(MAX_SAY_CHARS);
  });

  it('says what is left when its agent said something for itself meanwhile, and not the start again', () => {
    const { replies, heard, write } = setup();
    const text = 'Let me look. It is five.';
    write('  Let me look. ', 'It');
    replies.leave('c1');
    write(' is five.');
    const { stream, heard: until } = replies.take('c1');
    expect([stream, text.slice(until).trim()]).toEqual([null, 'It is five.']);
    expect(heard).toEqual(['Let me look.']);
    // Nor does one begin after it spoke.
    replies.leave('c1');
    write('All done. ', 'Bye');
    expect(replies.take('c1')).toMatchObject({ stream: null, heard: 0 });
  });

  it('waits for its end where that decides whether it is heard, and after a reload', () => {
    const held = setup(false);
    held.write('I tell Carl. ', 'Then I wait.');
    expect(held.replies.take('c1')).toMatchObject({ stream: null, heard: 0 });
    const back = setup();
    back.replies.piece('c1', 'Said before. ', agent, true);
    back.write('And after. ', 'Bye');
    expect(back.replies.take('c1')).toMatchObject({ stream: null, heard: 0 });
    expect([...held.heard, ...back.heard]).toEqual([]);
  });

  it('ends with its turn', () => {
    const { replies, heard, write } = setup();
    write('One. ', 'Two');
    replies.drop('c1');
    expect(heard).toEqual(['One.', '(cancelled)']);
  });
});
