import { describe, expect, it } from 'vitest';
import { LIVE_REPLY_MAX, LiveReply, PanelNews, askKey, autoApproveAsk, canRestart, canResume, canStop, hostedStatusText } from './hostedView.ts';
import { PERMISSION_AGENT, TIMER_PANEL } from './samples.ts';
import { readAgent } from './types.ts';

describe('the hosted agent in words', () => {
  it('says what it is doing only while it works', () => {
    expect(hostedStatusText({ name: 'A', status: 'working', activity: 'Edit timer.json' })).toBe('working… Edit timer.json');
    expect(hostedStatusText({ name: 'A', status: 'idle', activity: 'Edit timer.json' })).toBe('ready');
    expect(canStop({ name: 'A', status: 'waiting-permission' })).toBe(true);
    expect(canStop({ name: 'A', status: 'idle' })).toBe(false);
  });
});

describe('the question before auto-approve goes on', () => {
  const confirm = { id: 'c1', kind: 'auto_approve' };

  it('says what it means, and takes a waiting question along only by a button of its own', () => {
    const alone = autoApproveAsk(readAgent({ name: 'A', status: 'idle', confirm })!)!;
    expect(alone.title).toBe('The agent will run commands and change files without asking you. Turn on?');
    expect(alone.buttons.map((b) => b.wish)).toEqual([{ on: true, id: 'c1' }, { on: false }]);
    const waiting = autoApproveAsk(readAgent({ ...PERMISSION_AGENT, confirm })!)!;
    expect(waiting.detail.join(' ')).toContain('npm install left-pad');
    expect(waiting.buttons.map((b) => b.wish)).toEqual([{ on: true, id: 'c1' }, { on: true, id: 'c1', permissionId: 'perm-1' }, { on: false }]);
    const { permission } = PERMISSION_AGENT;
    const forGood = { ...PERMISSION_AGENT, confirm, permission: { ...permission, options: permission.options.slice(1) } };
    expect(autoApproveAsk(readAgent(forGood)!)!.buttons).toHaveLength(2);
    expect(autoApproveAsk(readAgent(PERMISSION_AGENT)!)).toBeNull();
  });

  it('asks in the host’s words for the mode that was chosen, where the agent has modes to choose', () => {
    const title = 'In the mode "Auto", Claude will decide routine things itself, using its own safety check, and ask you about the rest. Turn it on?';
    const ask = autoApproveAsk(readAgent({ name: 'A', status: 'idle', confirm: { ...confirm, title } })!)!;
    expect(ask).toMatchObject({ heading: 'Permissions', title });
    expect(ask.buttons.map((b) => b.wish)).toEqual([{ on: true, id: 'c1' }, { on: false }]);
  });

  it('counts as another question than the one below it', () => {
    const keys = [null, PERMISSION_AGENT, { ...PERMISSION_AGENT, confirm }, { name: 'A', status: 'idle', confirm }].map((a) => askKey(readAgent(a)));
    expect(keys[0]).toBeNull();
    expect(new Set(keys).size).toBe(4);
  });
});

describe('stopping and restarting', () => {
  it('offers restart exactly when the agent has ended, and never with stop', () => {
    const of = (test: typeof canStop) =>
      (['starting', 'idle', 'working', 'waiting-permission', 'error', 'stopped'] as const).filter((status) => test({ name: 'A', status }));
    expect(of(canRestart)).toEqual(['error', 'stopped']);
    expect(of(canStop)).toEqual(['working', 'waiting-permission']);
    expect(hostedStatusText({ name: 'A', status: 'working', paused: true })).toBe('stopping…');
    expect(hostedStatusText({ name: 'A', status: 'idle', paused: true })).toBe('paused');
    expect(canStop({ name: 'A', status: 'working', paused: true })).toBe(false);
    expect(canResume({ name: 'A', status: 'idle', paused: true })).toBe(true);
    expect(canResume({ name: 'A', status: 'working', paused: true })).toBe(false);
    expect(canResume({ name: 'A', status: 'idle' })).toBe(false);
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
