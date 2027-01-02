import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderChatList } from './chatList.ts';

interface Node {
  className: string;
  textContent: string;
  children: Node[];
  append(...children: Node[]): void;
  replaceChildren(...children: Node[]): void;
}

function node(): Node {
  const made: Node = {
    className: '',
    textContent: '',
    children: [],
    append: (...children) => void made.children.push(...children),
    replaceChildren: (...children) => void (made.children = children),
  };
  return made;
}

const list = (scroll: { scrollHeight: number; scrollTop: number; clientHeight: number }) => Object.assign(node(), scroll);
const options = { onLink: () => {}, onReady: () => {} };

beforeEach(() => vi.stubGlobal('document', { createElement: node }));
afterEach(() => vi.unstubAllGlobals());

describe('chat list', () => {
  it('puts each line in as text and follows the newest one', () => {
    const shown = list({ scrollHeight: 500, scrollTop: 400, clientHeight: 100 });
    renderChatList(shown as never, [{ id: 1, from: 'player', text: '<b>hello</b>', at_ms: 0 }], options);
    const [row] = shown.children;
    expect(row?.className).toBe('ai-chat-line from-player');
    expect(row?.children[1]?.textContent).toBe('<b>hello</b>');
    expect(shown.scrollTop).toBe(500);
  });

  it('leaves a player who scrolled up where they are, and says when there is nothing', () => {
    const shown = list({ scrollHeight: 500, scrollTop: 0, clientHeight: 100 });
    renderChatList(shown as never, [], options);
    expect(shown.children.map((c) => c.className)).toEqual(['ai-chat-empty']);
    expect(shown.scrollTop).toBe(0);
  });
});
