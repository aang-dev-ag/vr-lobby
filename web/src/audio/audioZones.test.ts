import { describe, expect, it, vi } from 'vitest';
import type { Session } from '../app/feature.ts';
import type { ControlMessage } from '../protocol/controlMessages.ts';
import { createWorldStore } from '../world/worldStore.ts';
import type { WorldEvent } from '../world/types.ts';
import { createAudioZones } from './audioZones.ts';
import { createPlayerVoice } from './playerVoice.ts';
import { zoneOutput } from './zoneBus.ts';
import type { ZoneDsp } from './zoneDsp.ts';

class FakeGain {
  gain = { value: 1, setTargetAtTime: vi.fn((v: number) => (this.gain.value = v)) };
  connect = vi.fn();
  disconnect = vi.fn();
}

function fakeAudioContext() {
  const destination = { id: 'dest' } as unknown as AudioNode;
  return {
    currentTime: 0,
    destination,
    createGain: () => new FakeGain() as unknown as GainNode,
  } as unknown as AudioContext;
}

describe('createAudioZones', () => {
  it('returns ctx.destination directly for unregistered contexts', () => {
    const ctx = fakeAudioContext();
    expect(zoneOutput(ctx, 'voice')).toBe(ctx.destination);
    expect(zoneOutput(ctx, 'world')).toBe(ctx.destination);
  });

  it('stays on fast path when no zones exist and lazily loads DSP once a zone spawns', async () => {
    const store = createWorldStore({ localPeerId: 0, engines: () => [], send: () => {} });
    const dspApply = vi.fn();
    const dspDispose = vi.fn();
    const loadDsp = vi.fn(async () => ({
      createZoneDsp: (): ZoneDsp => ({ apply: dspApply, dispose: dspDispose }),
    }));
    const zones = createAudioZones({ store: () => store, loadDsp });
    const ctx = fakeAudioContext();
    zones.attach(ctx);

    expect(zoneOutput(ctx, 'voice')).not.toBe(ctx.destination);
    zones.update({ x: 0, y: 1.5, z: 0 });
    expect(loadDsp).not.toHaveBeenCalled();

    const events: WorldEvent[] = [];
    store.subscribe((change) => {
      if (change.kind === 'event') events.push(change.event);
    });

    store.spawn({
      id: 'quiet',
      pos: [0, 1, 0],
      shape: { kind: 'cylinder', size: [1, 2.5] },
      audio_zone: { profile: 'muffled', gain: 0.2 },
    });
    zones.update({ x: 0, y: 1.2, z: 0 });
    expect(zones.gainFor('voice')).toBe(0.2);
    expect(events).toEqual([{ name: 'audio_zone_enter', id: 'quiet', peer_id: 0 }]);

    await Promise.resolve();
    await Promise.resolve();
    expect(loadDsp).toHaveBeenCalledTimes(1);
    expect(dspApply).toHaveBeenCalled();

    // Bypass resets heard gain without firing leave.
    zones.bypass.set(true);
    expect(zones.gainFor('voice')).toBe(1);
    expect(zones.state().activeIds).toEqual(['quiet']);
    expect(events).toHaveLength(1);
    zones.bypass.set(false);
    expect(zones.gainFor('voice')).toBe(0.2);

    // Leaving fires audio_zone_leave.
    zones.update({ x: 5, y: 1.2, z: 0 });
    expect(zones.gainFor('voice')).toBe(1);
    expect(events).toEqual([
      { name: 'audio_zone_enter', id: 'quiet', peer_id: 0 },
      { name: 'audio_zone_leave', id: 'quiet', peer_id: 0 },
    ]);

    // Reset clears active zone silently without emitting leave.
    zones.update({ x: 0, y: 1.2, z: 0 });
    expect(events).toHaveLength(3);
    store.clear();
    expect(zones.state().activeIds).toEqual([]);
    expect(events).toHaveLength(3);

    zones.dispose();
    expect(dspDispose).toHaveBeenCalledTimes(1);
    expect(zoneOutput(ctx, 'voice')).toBe(ctx.destination);
  });

  it('tracks moved zone poses via poseOf without rewriting entity.pos', () => {
    const store = createWorldStore({ localPeerId: 0, engines: () => [], send: () => {} });
    store.spawn({
      id: 'moving-zone',
      pos: [0, 1, 0],
      shape: { kind: 'sphere', size: [1] },
      audio_zone: { profile: 'underwater', gain: 0.4 },
    });
    const zones = createAudioZones({
      store: () => store,
      loadDsp: async () => ({ createZoneDsp: () => ({ apply: () => {}, dispose: () => {} }) }),
      poseOf: (_id, outPos, outRot) => {
        outPos[0] = 4;
        outPos[1] = 1;
        outPos[2] = 0;
        outRot[0] = 0;
        outRot[1] = 0;
        outRot[2] = 0;
        outRot[3] = 1;
        return true;
      },
    });
    zones.update({ x: 0, y: 1, z: 0 });
    expect(zones.state().activeIds).toEqual([]);
    zones.update({ x: 4, y: 1, z: 0 });
    expect(zones.state().activeIds).toEqual(['moving-zone']);
    expect(zones.gainFor('world')).toBe(0.4);
    zones.dispose();
  });

  it('isolates incoming audio and outgoing mic inside a mute_mic Quiet Zone while preserving push-to-talk clone', () => {
    const button = { textContent: '', title: '', classList: { toggle: () => undefined }, onclick: null as (() => void) | null, click: () => button.onclick?.() };
    vi.stubGlobal('document', { getElementById: () => button });
    try {
      const sent: ControlMessage[] = [];
      const track = {
        enabled: true,
        clone: () => ({ enabled: track.enabled }),
      } as unknown as MediaStreamTrack;
      const stream = { getAudioTracks: () => [track] } as unknown as MediaStream;
      const session: Session = {
        isHost: true,
        localPeerId: 0,
        remotePeerId: 1,
        localName: 'Ann',
        friendName: 'Bo',
        connected: true,
        send: (msg) => void sent.push(msg),
        say: () => undefined,
      };
      const store = createWorldStore({ localPeerId: 0, engines: () => [], send: () => {} });
      const voice = createPlayerVoice(
        {
          session,
          kept: { micMuted: () => false, setMicMuted: () => undefined },
          attach: () => undefined,
          follow: async () => undefined,
          games: () => ({ nameHere: () => undefined, nameForFriend: () => undefined }),
          gamesChanged: () => undefined,
        },
        { remoteMuted: false, micMuted: false, stream },
      );
      const zones = createAudioZones({
        store: () => store,
        loadDsp: async () => ({ createZoneDsp: () => ({ apply: () => {}, dispose: () => {} }) }),
        onMicMuteChange: (muted) => voice.setZoneMuted(muted),
      });

      store.spawn({
        id: 'quiet-booth',
        pos: [0, 1, 0],
        shape: { kind: 'cylinder', size: [1.2, 2.4] },
        audio_zone: { profile: 'muffled', gain: 0, targets: ['all'], mute_mic: true },
      });

      // Enter Quiet Zone: all incoming categories silenced and outgoing mic muted.
      zones.update({ x: 0, y: 1.5, z: 0 });
      expect([zones.gainFor('voice'), zones.gainFor('agents'), zones.gainFor('screens'), zones.gainFor('world')]).toEqual([0, 0, 0, 0]);
      expect(zones.micMuted()).toBe(true);
      expect(zones.state().micMuted).toBe(true);
      expect(track.enabled).toBe(false);
      expect(sent.at(-1)).toEqual({ type: 'voice_state', peer_id: 0, muted: true });

      // Push-to-talk clones the track and enables the clone independently without unmuting outgoing peer audio.
      const pttClone = track.clone();
      pttClone.enabled = true;
      expect(pttClone.enabled).toBe(true);
      expect(track.enabled).toBe(false);

      // Local bypass restores incoming audio and outgoing mic.
      zones.bypass.set(true);
      expect([zones.gainFor('voice'), zones.gainFor('world')]).toEqual([1, 1]);
      expect(zones.micMuted()).toBe(false);
      expect(track.enabled).toBe(true);
      expect(sent.at(-1)).toEqual({ type: 'voice_state', peer_id: 0, muted: false });

      // Turning bypass off re-applies both incoming silence and outgoing mic mute.
      zones.bypass.set(false);
      expect(zones.gainFor('voice')).toBe(0);
      expect(track.enabled).toBe(false);
      expect(sent.at(-1)).toEqual({ type: 'voice_state', peer_id: 0, muted: true });

      // Reset clears mic mute cleanly.
      store.clear();
      expect(zones.micMuted()).toBe(false);
      expect(track.enabled).toBe(true);

      // Respawn, re-enter, then exit restores everything.
      store.spawn({
        id: 'quiet-booth',
        pos: [0, 1, 0],
        shape: { kind: 'cylinder', size: [1.2, 2.4] },
        audio_zone: { profile: 'muffled', gain: 0, targets: ['all'], mute_mic: true },
      });
      zones.update({ x: 0, y: 1.5, z: 0 });
      expect(track.enabled).toBe(false);
      zones.update({ x: 5, y: 1.5, z: 0 });
      expect([zones.gainFor('voice'), zones.gainFor('agents'), zones.gainFor('screens'), zones.gainFor('world')]).toEqual([1, 1, 1, 1]);
      expect(zones.micMuted()).toBe(false);
      expect(track.enabled).toBe(true);
      expect(sent.at(-1)).toEqual({ type: 'voice_state', peer_id: 0, muted: false });

      // Disposing while muted releases the mic mute.
      zones.update({ x: 0, y: 1.5, z: 0 });
      expect(track.enabled).toBe(false);
      zones.dispose();
      expect(track.enabled).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
