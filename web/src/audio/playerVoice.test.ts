import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../app/feature.ts';
import type { ControlMessage } from '../protocol/controlMessages.ts';
import { GAME_VOICE_GRACE_MS, GAME_VOICE_REASON } from './gameVoice.ts';
import { createPlayerVoice, type VoiceHandoff } from './playerVoice.ts';

const GAME = 620980;
const button = { textContent: '', title: '', classList: { toggle: () => undefined }, onclick: null as (() => void) | null, click: () => button.onclick?.() };

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('document', { getElementById: () => button });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup(handed?: VoiceHandoff, offered = true) {
  const sent: ControlMessage[] = [];
  const said: string[] = [];
  let kept = false;
  const session: Session = { isHost: true, localPeerId: 0, remotePeerId: 1, localName: 'Ann', friendName: 'Bo', connected: true, send: (msg) => void sent.push(msg), say: (text) => void said.push(text) };
  const gamesChanged = vi.fn();
  const voice = createPlayerVoice(
    {
      session,
      kept: { micMuted: () => kept, setMicMuted: (muted) => void (kept = muted) },
      attach: () => undefined,
      follow: async () => undefined,
      games: () => ({ nameHere: () => 'Beat Saber', nameForFriend: (id) => (offered && id === GAME ? 'Beat Saber' : undefined) }),
      gamesChanged,
    },
    handed && { ...handed, stream: null },
  );
  return { voice, sent, said, gamesChanged, kept: () => kept };
}

describe('the player’s voice', () => {
  it('is muted by the button, told to the friend and kept for a reload', () => {
    const { voice, sent, kept } = setup();
    voice.press();
    expect([voice.on, kept(), button.textContent]).toEqual([false, true, 'Unmute Mic']);
    expect(sent).toEqual([{ type: 'voice_state', peer_id: 0, muted: true }]);
    voice.press();
    expect([voice.on, kept()]).toEqual([true, false]);
  });

  it('steps aside for a game’s own voice chat, and the button brings it back', () => {
    const { voice, sent, said, kept } = setup();
    voice.gamesTalk([GAME]);
    expect(voice.state).toBe('paused');
    expect(sent).toEqual([{ type: 'voice_state', peer_id: 0, muted: true, handoff_reason: GAME_VOICE_REASON, game_name: 'Beat Saber' }]);
    expect(said).toEqual(['Lobby voice paused while you use the voice chat in Beat Saber']);
    voice.press();
    expect([voice.on, voice.gameTalks, kept()]).toEqual([true, true, false]);
  });

  it('does not name a game to the friend that the player keeps off the shelf', () => {
    const { voice, sent } = setup(undefined, false);
    voice.gamesTalk([GAME]);
    expect(sent[0]).not.toHaveProperty('game_name');
  });

  it('comes back by itself when the helper stays away', () => {
    const { voice, gamesChanged } = setup();
    voice.helperGone();
    voice.gamesTalk([GAME]);
    voice.helperGone();
    vi.advanceTimersByTime(GAME_VOICE_GRACE_MS - 1);
    expect(voice.paused).toBe(true);
    vi.advanceTimersByTime(1);
    expect(voice.paused).toBe(false);
    expect(gamesChanged).toHaveBeenCalledTimes(2);
  });

  it('hears that the friend is in a game and back, and hands everything to the next build', () => {
    const { voice, said } = setup({ remoteMuted: false, micMuted: true, gameVoice: { running: [GAME], kept: [] } });
    expect(voice.receive({ type: 'voice_state', peer_id: 1, muted: true, handoff_reason: GAME_VOICE_REASON })).toBe(true);
    voice.receive({ type: 'voice_state', peer_id: 1, muted: false });
    expect(said).toEqual([`Friend voice paused (${GAME_VOICE_REASON})`, 'Bo is back on lobby voice chat']);
    expect(voice.handOver()).toEqual({ remoteMuted: false, micMuted: true, gameVoice: { running: [GAME], kept: [] } });
    expect(voice.receive({ type: 'layout_change', layout: 'co-watch' })).toBe(false);
  });

  it('gates outgoing voice for audio zones without persisting mute or overriding manual mute', () => {
    const sent: ControlMessage[] = [];
    let kept = false;
    const track = { enabled: true } as MediaStreamTrack;
    const stream = { getAudioTracks: () => [track] } as unknown as MediaStream;
    const session: Session = { isHost: true, localPeerId: 0, remotePeerId: 1, localName: 'Ann', friendName: 'Bo', connected: true, send: (msg) => void sent.push(msg), say: () => undefined };
    const voice = createPlayerVoice(
      {
        session,
        kept: { micMuted: () => kept, setMicMuted: (muted) => void (kept = muted) },
        attach: () => undefined,
        follow: async () => undefined,
        games: () => ({ nameHere: () => undefined, nameForFriend: () => undefined }),
        gamesChanged: () => undefined,
      },
      { remoteMuted: false, micMuted: false, stream },
    );

    voice.setZoneMuted(true);
    expect([voice.on, voice.muted, voice.zoneMuted, voice.state, kept, track.enabled, button.textContent]).toEqual([
      false,
      false,
      true,
      'muted',
      false,
      false,
      'Mic Muted (Zone)',
    ]);
    expect(voice.handOver().micMuted).toBe(false);
    expect(voice.diagnostics()).toMatchObject({ zoneMuted: true, sending: false });
    expect(sent).toEqual([{ type: 'voice_state', peer_id: 0, muted: true }]);

    voice.setZoneMuted(false);
    expect([voice.on, voice.zoneMuted, voice.state, track.enabled, button.textContent]).toEqual([true, false, 'sending', true, 'Mute Mic']);
    expect(sent).toEqual([
      { type: 'voice_state', peer_id: 0, muted: true },
      { type: 'voice_state', peer_id: 0, muted: false },
    ]);

    // Manual mute stays muted across entering and exiting a zone, and sends no duplicate voice_state.
    sent.length = 0;
    voice.press();
    sent.length = 0;
    voice.setZoneMuted(true);
    voice.setZoneMuted(false);
    expect([voice.on, voice.muted, track.enabled]).toEqual([false, true, false]);
    expect(sent).toEqual([]);
  });
});
