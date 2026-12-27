import { describe, expect, it } from 'vitest';
import { LIVE_REPLY_MAX, LiveReply, PanelNews, canRestart, canStop, hostedStatusText } from './hostedView.ts';
import { TIMER_PANEL } from './samples.ts';

describe('the hosted agent in words', () => {
  it('says what it is doing only while it works', () => {
    expect(hostedStatusText({ name: 'A', status: 'working', activity: 'Edit timer.json' })).toBe('working… Edit timer.json');
    expect(hostedStatusText({ name: 'A', status: 'idle', activity: 'Edit timer.json' })).toBe('ready');
    expect(canStop({ name: 'A', status: 'waiting-permission' })).toBe(true);
    expect(canStop({ name: 'A', status: 'idle' })).toBe(false);
  });
});

describe('stopping and restarting', () => {
  it('offers restart exactly when the agent has ended, and never with stop', () => {
    const of = (test: typeof canStop) =>
      (['starting', 'idle', 'working', 'waiting-permission', 'error', 'stopped'] as const).filter((status) => test({ name: 'A', status }));
    expect(of(canRestart)).toEqual(['error', 'stopped']);
    expect(of(canStop)).toEqual(['working', 'waiting-permission']);
  });
});

describe('LiveReply', () => {
  it('puts the pieces of a turn together, spaces and lines included, and is empty once it is over', () => {
    const live = new LiveReply();
    expect(live.add({ turn: 1, text: 'I will\nadd', done: false })).toBe(true);
    live.add({ turn: 1, text: ' a timer', done: false });
    expect(live.text).toBe('I will\nadd a timer');
    expect(live.add({ turn: 1, text: 'I will\nadd a timer', done: true })).toBe(true);
    expect(live.text).toBe('');
  });

  it('drops thinking aloud when the answer goes on, and what is left of an earlier turn', () => {
    const live = new LiveReply();
    live.add({ turn: 1, text: 'hmm', done: false, thought: true });
    expect([live.text, live.thought]).toEqual(['hmm', true]);
    live.add({ turn: 1, text: 'Yes', done: false });
    expect([live.text, live.thought]).toEqual(['Yes', false]);
    live.add({ turn: 2, text: 'Next', done: false });
    expect(live.text).toBe('Next');
    live.add({ turn: 2, text: 'x'.repeat(5000), done: false });
    expect(live.text).toHaveLength(LIVE_REPLY_MAX);
  });
});

describe('PanelNews', () => {
  it('is unread after a change nobody saw, until the panel is opened', () => {
    const news = new PanelNews();
    news.arrived(null, false);
    expect(news.unread).toBe(false);
    news.arrived(TIMER_PANEL, false);
    expect(news.unread).toBe(true);
    news.opened();
    expect(news.unread).toBe(false);
    news.arrived({ ...TIMER_PANEL, title: 'other' }, true);
    expect(news.unread).toBe(false);
  });

  it('does not take the first panel, or the same one from a bridge that counts anew, for news', () => {
    const news = new PanelNews();
    news.arrived(TIMER_PANEL, false);
    news.arrived({ ...TIMER_PANEL, revision: 1 }, false);
    expect(news.unread).toBe(false);
  });
});
