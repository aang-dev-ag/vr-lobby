import { Vector3 } from 'three';
import { describe, expect, it, vi } from 'vitest';
import { enterRoom } from '../shared/roomNow.ts';
import { createHostedAgentPanel, type HostedLink } from './hostedAgentPanel.ts';
import type { HostedSectionCallbacks } from './hostedSection.ts';
import { COUNTER_PANEL, COUNTER_STATE, PERMISSION_AGENT } from './samples.ts';
import type { HostedAgent } from './types.ts';
import type { PanelPlace } from './agentPanel.ts';

// Node has no canvas and no page: the drawer is a set of class names, and the panel stands where it is put.
function setup(before: PanelPlace | null = null) {
  const link = {
    state: 'connected',
    hostedAgent: null as HostedAgent | null,
    agentChange: null,
    providers: { active: null, providers: [] },
    stopConvo: vi.fn(() => true),
    resumeConvo: vi.fn(() => true),
    restartAgent: vi.fn(() => true),
    answerPermission: vi.fn(() => true),
    resolveChange: vi.fn(() => true),
    setPermissionMode: vi.fn(() => true),
    openSession: vi.fn(() => true),
    archiveSession: vi.fn(() => true),
    selectProvider: vi.fn(() => true),
    setAgentConfig: vi.fn(() => true),
    sendUiInput: vi.fn(() => true),
  } satisfies HostedLink;
  const classes = new Set(['hidden']);
  const page = {
    drawer: {
      classList: {
        contains: (name: string) => classes.has(name),
        toggle: (name: string, on?: boolean) => ((on ? classes.add(name) : classes.delete(name)), on === true),
      },
    },
    chat: { scrollTop: 0, scrollHeight: 400 },
    panelButton: { textContent: '' as string | null },
  };
  const section = { render: vi.fn(), renderReply: vi.fn(), answered: vi.fn(), shown: vi.fn() };
  const room = { inVR: false, gone: false, shared: false, pulled: true };
  const calls = { moved: vi.fn(), pull: vi.fn(() => room.pulled), toggleKeptShare: vi.fn(), panelClosed: vi.fn(), hostedAgent: vi.fn(), thought: vi.fn(), renderAgent: vi.fn(), renderSessions: vi.fn() };
  let pressed!: HostedSectionCallbacks;
  const hosted = createHostedAgentPanel({
    link: () => link,
    frontKey: () => 'front',
    before,
    section: (callbacks) => {
      pressed = callbacks;
      return section;
    },
    page,
    gone: () => room.gone,
    inVR: () => room.inVR,
    pose: () => ({ pos: new Vector3(0, 1.6, 0), forward: new Vector3(0, 0, -1) }),
    moved: calls.moved,
    pull: calls.pull,
    keptShared: () => room.shared,
    toggleKeptShare: calls.toggleKeptShare,
    windows: { panelClosed: calls.panelClosed, hostedAgent: calls.hostedAgent, thought: calls.thought },
    renderAgent: calls.renderAgent,
    renderSessions: calls.renderSessions,
  });
  const agentIs = (agent: HostedAgent | null): void => {
    link.hostedAgent = agent;
    hosted.answers.onHostedAgent(agent);
  };
  return { hosted, link, page, section, room, calls, pressed, agentIs, drawerOpen: () => !classes.has('hidden') };
}

const RUNNING: HostedAgent = { name: 'Claude Code', status: 'working' };
const STOPPED: HostedAgent = { name: 'Claude Code', status: 'stopped' };

describe('the hosted agent\'s panel and its part of the drawer', () => {
  it('keeps the panel to its room, and asks what waits for an answer where the player is', () => {
    const { hosted, agentIs, calls } = setup();
    agentIs(RUNNING);
    hosted.open({ head: [1, 1.6, 2], forward: [0, 0, -1] });
    enterRoom('arcade');
    expect([hosted.panel.visible, [...hosted.elsewhere.keys()]]).toEqual([false, ['lobby']]);
    expect(calls.moved).toHaveBeenCalled();
    hosted.showAsk(true);
    expect(hosted.panel.visible).toBe(false);
    enterRoom('lobby');
    expect(hosted.panel.place).toEqual({ head: [1, 1.6, 2], forward: [0, 0, -1] });
    expect(hosted.elsewhere.size).toBe(0);
    agentIs({ ...RUNNING, permission: { id: 'p1', title: 'Run it?', options: [] } } as unknown as HostedAgent);
    hosted.showAsk(true);
    enterRoom('arcade');
    hosted.showAsk(true);
    expect(hosted.panel.visible).toBe(true);
    enterRoom('lobby');
  });

  it('opens the drawer by itself for a new question on the page, and only once for the same question', () => {
    const h = setup();
    h.agentIs(RUNNING);
    expect(h.drawerOpen()).toBe(false);
    h.agentIs(PERMISSION_AGENT);
    expect(h.drawerOpen()).toBe(true);
    expect(h.section.shown).toHaveBeenCalledTimes(1);
    expect(h.page.chat.scrollTop).toBe(400);
    h.hosted.setDrawer(false);
    h.agentIs(PERMISSION_AGENT);
    expect(h.drawerOpen()).toBe(false);
  });

  it('brings a question in front of the player in VR once they are settled, and leaves the drawer alone', () => {
    const h = setup();
    h.room.inVR = true;
    h.agentIs(PERMISSION_AGENT);
    expect(h.drawerOpen()).toBe(false);
    h.hosted.showAsk(false);
    expect(h.hosted.panel.visible).toBe(false);
    h.hosted.showAsk(true);
    expect(h.hosted.panel.visible).toBe(true);
    h.hosted.close();
    h.hosted.showAsk(true);
    expect(h.hosted.panel.visible).toBe(false);
    // Entering VR with the question still open brings it up again.
    h.hosted.askInVR();
    h.hosted.showAsk(true);
    expect(h.hosted.panel.visible).toBe(true);
    // An answered question is not brought up.
    h.hosted.close();
    h.hosted.askInVR();
    h.agentIs(RUNNING);
    h.hosted.showAsk(true);
    expect(h.hosted.panel.visible).toBe(false);
  });

  it('sends an answer once, from whichever of the panel and the drawer', () => {
    const h = setup();
    h.agentIs(PERMISSION_AGENT);
    h.pressed.onPermission('perm-1', 'allow');
    h.pressed.onPermission('perm-1', 'reject');
    expect(h.link.answerPermission.mock.calls).toEqual([['perm-1', 'allow']]);
    expect(h.section.answered).toHaveBeenCalledWith('perm-1');
    // An answer the bridge did not take can be given again.
    h.link.answerPermission.mockReturnValueOnce(false);
    h.pressed.onPermission('perm-2', 'allow');
    h.pressed.onPermission('perm-2', 'allow');
    expect(h.link.answerPermission).toHaveBeenCalledTimes(3);
  });

  it('asks for a restart once until the bridge has news of the agent', () => {
    const h = setup();
    h.agentIs(RUNNING);
    h.pressed.onRestart();
    expect(h.link.restartAgent).not.toHaveBeenCalled();
    h.agentIs(STOPPED);
    h.pressed.onRestart();
    h.pressed.onRestart();
    expect(h.link.restartAgent).toHaveBeenCalledTimes(1);
    expect(h.section.render).toHaveBeenLastCalledWith(h.link.hostedAgent, null, true, h.link.providers);
    h.agentIs(STOPPED);
    expect(h.section.render).toHaveBeenLastCalledWith(h.link.hostedAgent, null, false, h.link.providers);
    h.pressed.onRestart();
    expect(h.link.restartAgent).toHaveBeenCalledTimes(2);
  });

  it('lists the agents and the conversations again only when its status changes', () => {
    const h = setup();
    h.agentIs(RUNNING);
    h.agentIs(RUNNING);
    expect(h.calls.renderAgent).toHaveBeenCalledTimes(1);
    expect(h.calls.renderSessions).toHaveBeenCalledTimes(1);
    h.agentIs(null);
    expect(h.calls.renderAgent).toHaveBeenCalledTimes(1);
    expect(h.calls.renderSessions).toHaveBeenCalledTimes(2);
    expect(h.calls.hostedAgent).toHaveBeenLastCalledWith(null);
  });

  it('stops and resumes the conversation that is talked to', () => {
    const h = setup();
    h.pressed.onStop();
    h.pressed.onResume?.();
    expect(h.link.stopConvo).toHaveBeenCalledWith('front');
    expect(h.link.resumeConvo).toHaveBeenCalledWith('front');
  });

  it('stands where it was before a reload as soon as the bridge sends the panel, and only then', () => {
    const place: PanelPlace = { head: [1, 1.5, 2], forward: [0, 0, -1] };
    const h = setup(place);
    h.hosted.answers.onUi({ revision: 1, state: COUNTER_STATE });
    expect(h.hosted.panel.visible).toBe(false);
    h.hosted.answers.onUi({ revision: 1, panel: COUNTER_PANEL, state: COUNTER_STATE });
    // Not without its agent.
    expect(h.hosted.panel.visible).toBe(false);
    h.agentIs(RUNNING);
    h.hosted.answers.onUi({ revision: 2, panel: COUNTER_PANEL, state: COUNTER_STATE });
    expect(h.hosted.panel.place).toEqual(place);
    // Closed by the player, the next panel does not open it again.
    h.hosted.close();
    h.hosted.answers.onUi({ revision: 3, panel: COUNTER_PANEL, state: COUNTER_STATE });
    expect(h.hosted.panel.visible).toBe(false);
    expect(h.calls.panelClosed).toHaveBeenCalledTimes(1);
  });

  it('marks a changed panel as news until the player has it before them', () => {
    const h = setup();
    h.agentIs(RUNNING);
    h.hosted.answers.onUi({ revision: 1, panel: COUNTER_PANEL, state: {} });
    expect(h.hosted.news.unread).toBe(false);
    h.hosted.answers.onUi({ revision: 2, panel: { ...COUNTER_PANEL, title: 'Another' }, state: {} });
    expect(h.hosted.news.unread).toBe(true);
    h.hosted.toggle();
    expect(h.hosted.news.unread).toBe(false);
    expect(h.page.panelButton.textContent).toBe('Hide panel in the room');
    h.hosted.toggle();
    expect(h.page.panelButton.textContent).toBe('Show panel in the room');
  });

  it('closes with its agent, and does not open without one', () => {
    const h = setup();
    h.hosted.toggle();
    expect(h.hosted.panel.visible).toBe(false);
    h.agentIs(RUNNING);
    h.hosted.toggle();
    expect(h.hosted.panel.visible).toBe(true);
    h.agentIs(null);
    expect(h.hosted.panel.visible).toBe(false);
    expect(h.section.renderReply).toHaveBeenCalled();
  });

  it('shows what it is saying in the drawer, not on a page that was handed over', () => {
    const h = setup();
    h.hosted.answers.onAgentReply({ turn: 1, text: 'Hello', done: false });
    expect(h.section.renderReply).toHaveBeenCalledTimes(1);
    // Nothing new to show.
    h.hosted.answers.onAgentReply({ turn: 1, text: '', done: false });
    expect(h.section.renderReply).toHaveBeenCalledTimes(1);
    h.room.gone = true;
    h.hosted.answers.onAgentReply({ turn: 1, text: ' there', done: false });
    h.hosted.render();
    expect(h.section.renderReply).toHaveBeenCalledTimes(1);
    expect(h.section.render).not.toHaveBeenCalled();
  });
});
