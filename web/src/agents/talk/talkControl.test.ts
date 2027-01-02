import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLIP_RATE } from '../../audio/clip.ts';
import { RELEASE_TAIL_MS } from './agentTalk.ts';
import { createTalkControl, type TalkControlOptions } from './talkControl.ts';

/** A second of a clear tone: long and loud enough to be sent. */
const speech = Float32Array.from({ length: 2 * CLIP_RATE }, (_, i) => 0.2 * Math.sin(i / 3));

vi.mock('../../audio/clipRecorder.ts', () => ({ recordClip: async () => ({ stop: async () => speech, cancel: () => {}, onEnded: null }) }));

const button = (): HTMLButtonElement => ({ classList: { toggle: () => false }, textContent: '' }) as unknown as HTMLButtonElement;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('document', { activeElement: null, hidden: false, addEventListener: () => {}, removeEventListener: () => {} });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function make(over: Partial<TalkControlOptions> = {}) {
  const sendRequest = vi.fn(() => true);
  const selectConvo = vi.fn();
  const opts: TalkControlOptions = {
    on: () => true,
    link: () => ({ state: 'connected', canListen: true, listen: () => ({ push: () => {}, finish: async () => 'build a tower', cancel: () => {} }) }) as never,
    friends: () => null,
    address: () => ({ heard: { name: 'Ada', how: 'faced' }, body: 'body-1', context: { to: 'a1', convo: 'c1' } }),
    selectConvo,
    send: sendRequest,
    targetName: () => 'Any agent',
    facing: () => true,
    timed: (stream) => stream,
    voice: { audioContext: null, ensureContext: async () => ({}) as AudioContext },
    micTrack: () => ({ readyState: 'live' }) as MediaStreamTrack,
    ensureMic: async () => {},
    scene: { inVR: true, scene: new THREE.Scene(), screens: { get: () => undefined }, setQuickKeys: () => {} } as never,
    screens: { focused: () => undefined, pasteShare: () => ({ target: null, note: '' }), refreshControl: () => {} } as never,
    keyboard: { typeable: () => false, type: () => false, erase: () => false, clearField: () => false },
    pointed: () => null,
    isPanel: () => false,
    roomField: () => null,
    remoteField: () => null,
    blurRoomField: () => {},
    say: () => {},
    tellFriend: vi.fn(),
    gone: () => false,
    listen: () => {},
    cleanup: () => {},
    page: { button: button(), status: { textContent: '' } as HTMLElement, undo: button(), clear: button() },
    ...over,
  };
  return { talk: createTalkControl(opts), opts, sendRequest, selectConvo };
}

describe('talk control', () => {
  it('sends what was held to the agent addressed at the press, in its conversation', async () => {
    const { talk, opts, sendRequest, selectConvo } = make();
    talk.vrButton('left', true, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(talk.holding).toBe(true);
    expect(talk.heardBody).toBe('body-1');
    expect(talk.spokenTo).toBe('body-1');
    expect(opts.page.status.textContent).toBe('Ada is listening… let go to send');
    talk.vrButton('left', false, null);
    await vi.advanceTimersByTimeAsync(RELEASE_TAIL_MS);
    expect(selectConvo).toHaveBeenCalledWith('c1');
    expect(sendRequest).toHaveBeenCalledWith('build a tower', { to: 'a1' });
    expect(opts.tellFriend).toHaveBeenNthCalledWith(1, true);
    expect(opts.tellFriend).toHaveBeenNthCalledWith(2, false);
    expect(talk.heardBody).toBeNull();
    expect(talk.menu().dictation).toBeDefined();
  });

  it('ignores the talk button of a player whose agent is off, and says so on the wrist', async () => {
    const { talk } = make({ on: () => false });
    talk.vrButton('right', true, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(talk.holding).toBe(false);
    expect(talk.menu().talkStatus).toBe('Personas are off: All settings, Personas');
  });

  it('records nothing when the friend’s agent is faced', async () => {
    const { talk, opts } = make({ friends: () => ({ refuse: 'That is your friend’s agent.' }) });
    talk.toggle();
    await vi.advanceTimersByTimeAsync(0);
    expect(talk.holding).toBe(false);
    expect(opts.page.status.textContent).toBe('That is your friend’s agent.');
  });

  it('speaks to the friend’s persona without an agent or a bridge of one’s own', async () => {
    const sent = vi.fn();
    const stream = { push: () => {}, finish: async () => 'hello there', cancel: () => {} };
    const { talk, opts, sendRequest } = make({
      on: () => false,
      link: () => ({ state: 'off', canListen: false, listen: () => null }) as never,
      friends: () => ({ name: 'Guppi', body: 'p1', listen: () => stream, sent }),
    });
    talk.vrButton('left', true, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(talk.heardBody).toBe('p1');
    expect(talk.heardTheirs).toBe(true);
    expect(opts.page.status.textContent).toBe('Guppi is listening… let go to send');
    talk.vrButton('left', false, null);
    await vi.advanceTimersByTimeAsync(RELEASE_TAIL_MS);
    expect(sent).toHaveBeenCalledWith('hello there');
    expect(sendRequest).not.toHaveBeenCalled();
  });

  it('offers to stop on the wrist while the menu holds it, and throws it away on cancel', async () => {
    const { talk, opts, sendRequest } = make();
    talk.toggle();
    await vi.advanceTimersByTimeAsync(0);
    expect(talk.menu().talkLabel).toBe('Stop and send');
    talk.cancel('VR ended');
    await vi.advanceTimersByTimeAsync(RELEASE_TAIL_MS);
    expect(sendRequest).not.toHaveBeenCalled();
    expect(opts.page.status.textContent).toBe('Stopped listening because VR ended. Nothing was sent.');
    expect(talk.menu().talkStatus).toBe('Press, speak, then press again');
  });
});
