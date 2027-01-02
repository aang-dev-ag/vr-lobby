/**
 * The Voice recorder window itself: lazy-loaded so the window library and recording logic stay out
 * of the entry bundle (`index-*.js`). Built from `UiWindows` and `src/ui/` reusable elements only.
 */
import type * as THREE from 'three';
import { StreamResampler } from '../../audio/clip.ts';
import { recordClip, type ClipRecorder } from '../../audio/clipRecorder.ts';
import { encodeMonoWavB64, isValidVoiceName, sanitizeVoiceName, trimClipSilence } from '../../audio/wavEncode.ts';
import { createFieldInput, type FieldInput } from '../../persona/field.ts';
import type { Movable } from '../../ui/movable.ts';
import { UiWindows } from '../../ui/windows.ts';
import {
  SAMPLE_LINES,
  recorderContent,
  type RecorderActions,
  type RecorderFieldId,
  type RecorderModel,
  type RecorderPhase,
} from './recorderView.ts';
import type { VoiceTemplateAccess, VoiceTemplateTarget } from './templateLink.ts';

const WINDOW_ID = 'voice-recorder';
const CAPTURE_RATE = 24_000;
const STT_RATE = 16_000;
const DEFAULT_MAX_SECONDS = 5.0;
const PROGRESS_TICK_MS = 250;
const MAX_NAME_LEN = 64;
const MAX_TRANSCRIPT_LEN = 500;
const TEST_LINE = 'Systems nominal. Voice template verified.';

export interface RecorderWindowDeps {
  scene: THREE.Scene;
  head: () => { pos: THREE.Vector3; forward: THREE.Vector3 };
  templates: () => VoiceTemplateAccess | undefined;
  ensureMic: () => Promise<void>;
  micTrack: () => MediaStreamTrack | null;
  ensureAudioContext: () => Promise<AudioContext>;
  onClose: () => void;
}

export interface RecorderWindow {
  readonly panel: UiWindows;
  readonly group: THREE.Object3D;
  readonly open: boolean;
  readonly field: FieldInput;
  typing: () => HTMLTextAreaElement | null;
  blur: () => void;
  movables: () => Movable[];
  show: (fresh: boolean) => void;
  close: () => void;
  update: (head: THREE.Vector3) => void;
  dispose: () => void;
}

function clampSel(length: number, sel?: readonly [number, number]): [number, number] {
  const clamp = (n: number): number => Math.max(0, Math.min(length, Math.round(n)));
  const a = clamp(sel ? sel[0] : length);
  const b = clamp(sel ? sel[1] : length);
  return a <= b ? [a, b] : [b, a];
}

export function createRecorderWindow(deps: RecorderWindowDeps): RecorderWindow {
  const field = createFieldInput();
  const windows = new UiWindows(undefined, undefined, {}, undefined, () => field.ownerBusy());
  deps.scene.add(windows.group);

  let phase: RecorderPhase = 'idle';
  let status = 'Read the line clearly, then press Save voice.';
  let targets: VoiceTemplateTarget[] = [];
  let targetId: string | null = null;
  let name = '';
  let lineIndex = 0;
  let transcript = SAMPLE_LINES[0]!;
  let activeField: RecorderFieldId | null = null;
  let selection: [number, number] | null = null;
  let clip: Float32Array | null = null;
  let clipSeconds = 0;
  let recordedSeconds = 0;
  let maxSeconds = DEFAULT_MAX_SECONDS;
  let confirmDelete: string | null = null;
  let recorder: ClipRecorder | null = null;
  let tickTimer: ReturnType<typeof setInterval> | null = null;
  let recordStartedAt = 0;
  let sourceNode: AudioBufferSourceNode | null = null;
  let drawn = '';
  let disposed = false;

  const stopPlayback = (): void => {
    try {
      sourceNode?.stop();
    } catch {
      // Already stopped.
    }
    sourceNode?.disconnect();
    sourceNode = null;
  };

  const stopTimer = (): void => {
    if (tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  };

  const model = (): RecorderModel => ({
    phase,
    status,
    targets,
    targetId,
    name,
    transcript,
    activeField,
    selection,
    hasClip: clip !== null && clip.length > 0,
    clipSeconds,
    recordedSeconds,
    maxSeconds,
    canTranscribe: deps.templates()?.transcribe !== undefined,
    confirmDelete,
  });

  const render = (fresh = false): void => {
    if (disposed || (!windows.holds(WINDOW_ID) && !fresh)) return;
    const next = model();
    const key = JSON.stringify(next);
    if (!fresh && key === drawn) return;
    drawn = key;
    const { pos, forward } = deps.head();
    windows.show(WINDOW_ID, recorderContent(next, actions), {
      head: pos,
      forward,
      ...(fresh ? { place: 'front' as const } : {}),
      onClose: () => {
        closeField();
        stopPlayback();
        cancelRecording();
        deps.onClose();
      },
    });
  };

  const closeField = (): void => {
    if (activeField === null) return;
    activeField = null;
    selection = null;
    field.close();
  };

  const cancelRecording = (): void => {
    stopTimer();
    const active = recorder;
    recorder = null;
    active?.cancel();
  };

  const currentTarget = (): VoiceTemplateTarget | null =>
    targets.find((t) => t.id === targetId) ?? targets[0] ?? null;

  const refreshTargets = async (): Promise<void> => {
    const api = deps.templates();
    if (!api) {
      targets = [];
      targetId = null;
      phase = 'error';
      status = 'Connect your bridge first to see writable voice servers.';
      render();
      return;
    }
    phase = 'loading';
    status = 'Looking for writable voice servers…';
    render();
    try {
      targets = await api.listTargets();
      if (disposed) return;
      if (!targets.some((t) => t.id === targetId)) {
        targetId = targets[0]?.id ?? null;
      }
      maxSeconds = currentTarget()?.maxSeconds ?? DEFAULT_MAX_SECONDS;
      phase = clip ? 'recorded' : 'idle';
      status = targets.length > 0
        ? 'Press Record, read the line clearly, then press Save voice.'
        : 'No writable voice server answered.';
    } catch (err) {
      phase = 'error';
      status = err instanceof Error ? err.message : 'Could not list voice servers.';
    }
    render();
  };

  const finishRecording = async (): Promise<void> => {
    const active = recorder;
    if (!active) return;
    recorder = null;
    stopTimer();
    try {
      const captured = await active.stop();
      if (disposed) return;
      const trimmed = trimClipSilence(captured, CAPTURE_RATE);
      clip = trimmed.length > 0 ? trimmed : null;
      clipSeconds = clip ? clip.length / CAPTURE_RATE : 0;
      recordedSeconds = clipSeconds;
      if (!clip || clipSeconds < 1.0) {
        phase = 'error';
        status = 'Too short — record at least 1 second of clear speech.';
      } else {
        phase = 'recorded';
        status = `Captured ${clipSeconds.toFixed(1)} s. Press Play to check, or Save voice.`;
      }
    } catch (err) {
      phase = 'error';
      status = err instanceof Error ? err.message : 'Recording failed.';
    }
    render();
  };

  const playPcm = async (samples: Float32Array, rate: number): Promise<void> => {
    stopPlayback();
    const ctx = await deps.ensureAudioContext();
    const buf = ctx.createBuffer(1, samples.length, rate);
    buf.getChannelData(0).set(samples);
    const node = ctx.createBufferSource();
    node.buffer = buf;
    node.connect(ctx.destination);
    node.onended = () => {
      if (sourceNode === node) sourceNode = null;
    };
    sourceNode = node;
    node.start();
  };

  const actions: RecorderActions = {
    refresh: () => void refreshTargets(),
    pickTarget(id) {
      targetId = id;
      maxSeconds = currentTarget()?.maxSeconds ?? DEFAULT_MAX_SECONDS;
      confirmDelete = null;
      render();
    },
    field(id, value, sel) {
      const maxLen = id === 'name' ? MAX_NAME_LEN : MAX_TRANSCRIPT_LEN;
      const clamped = clampSel(value.length, sel);
      if (activeField === id) {
        selection = clamped;
        field.setSelection(clamped[0], clamped[1]);
        render();
        return;
      }
      activeField = id;
      selection = clamped;
      field.open({
        value,
        max: maxLen,
        label: id === 'name' ? 'Voice name' : 'Transcript',
        selection: clamped,
        onChange(next, nextSel) {
          if (activeField !== id) return;
          if (id === 'name') name = next;
          else transcript = next;
          selection = [nextSel[0], nextSel[1]];
          render();
        },
        onSelection(nextSel) {
          if (activeField !== id) return;
          selection = [nextSel[0], nextSel[1]];
          render();
        },
        onDone() {
          closeField();
          render();
        },
      });
      render();
    },
    clearField(id) {
      if (id === 'name') name = '';
      else transcript = '';
      if (activeField === id) {
        selection = [0, 0];
        field.clear();
      }
      render();
    },
    doneField() {
      closeField();
      render();
    },
    nextLine() {
      lineIndex = (lineIndex + 1) % SAMPLE_LINES.length;
      transcript = SAMPLE_LINES[lineIndex]!;
      if (activeField === 'transcript') {
        closeField();
      }
      render();
    },
    record() {
      closeField();
      stopPlayback();
      confirmDelete = null;
      void (async () => {
        try {
          await deps.ensureMic();
          if (disposed || !windows.holds(WINDOW_ID)) return;
          const track = deps.micTrack();
          if (!track) {
            phase = 'error';
            status = 'Microphone is not available.';
            render();
            return;
          }
          const ctx = await deps.ensureAudioContext();
          if (disposed || !windows.holds(WINDOW_ID)) return;
          const cap = currentTarget()?.maxSeconds ?? DEFAULT_MAX_SECONDS;
          maxSeconds = cap;
          recordedSeconds = 0;
          clip = null;
          clipSeconds = 0;
          phase = 'recording';
          status = 'Recording… speak clearly.';
          recordStartedAt = Date.now();
          const started = await recordClip(track, ctx, { rate: CAPTURE_RATE, maxSeconds: cap });
          if (disposed || !windows.holds(WINDOW_ID)) {
            started.cancel();
            return;
          }
          recorder = started;
          recorder.onEnded = () => void finishRecording();
          stopTimer();
          tickTimer = setInterval(() => {
            recordedSeconds = Math.min(cap, (Date.now() - recordStartedAt) / 1000);
            render();
            if (recordedSeconds >= cap) void finishRecording();
          }, PROGRESS_TICK_MS);
          render();
        } catch (err) {
          cancelRecording();
          phase = 'error';
          status = err instanceof Error ? err.message : 'Could not start recording.';
          render();
        }
      })();
    },
    stop: () => void finishRecording(),
    play() {
      if (!clip) return;
      void playPcm(clip, CAPTURE_RATE).catch((err: unknown) => {
        phase = 'error';
        status = err instanceof Error ? err.message : 'Playback failed.';
        render();
      });
    },
    transcribe() {
      const api = deps.templates();
      if (!clip || !api?.transcribe) return;
      closeField();
      phase = 'transcribing';
      status = 'Transcribing recording…';
      render();
      const resampler = new StreamResampler(CAPTURE_RATE, STT_RATE);
      const first = resampler.push(clip);
      const tail = resampler.flush();
      const pcm16k = new Float32Array(first.length + tail.length);
      pcm16k.set(first);
      pcm16k.set(tail, first.length);
      void api.transcribe(pcm16k).then(
        (text) => {
          if (disposed) return;
          if (text) transcript = text.slice(0, MAX_TRANSCRIPT_LEN);
          phase = 'recorded';
          status = text ? 'Transcript filled from your recording.' : 'No speech detected — type or re-record.';
          render();
        },
        (err: unknown) => {
          if (disposed) return;
          phase = 'error';
          status = err instanceof Error ? err.message : 'Transcription failed.';
          render();
        },
      );
    },
    save() {
      closeField();
      const api = deps.templates();
      const target = currentTarget();
      const slug = sanitizeVoiceName(name);
      if (!api || !target) return;
      if (!clip || clipSeconds < 1.0) {
        phase = 'error';
        status = 'Record at least 1 second of speech first.';
        return render();
      }
      if (!isValidVoiceName(slug)) {
        phase = 'error';
        status = 'Enter a valid voice name (letters, digits, - or _).';
        return render();
      }
      if (!transcript.trim()) {
        phase = 'error';
        status = 'Enter the exact words spoken in the clip.';
        return render();
      }
      phase = 'saving';
      status = `Saving “${slug}”…`;
      render();
      const wavB64 = encodeMonoWavB64(clip, CAPTURE_RATE);
      void api.save(target.id, slug, transcript.trim(), wavB64).then(
        (saved) => {
          if (disposed) return;
          targets = targets.map((t) => (t.id === target.id ? { ...t, voices: saved.voices } : t));
          name = saved.voice;
          phase = 'saved';
          status = `Saved “${saved.voice}” (${saved.durationSeconds.toFixed(1)} s). Pick it under Personas or press Test below.`;
          render();
        },
        (err: unknown) => {
          if (disposed) return;
          phase = 'error';
          status = err instanceof Error ? err.message : 'Could not save voice.';
          render();
        },
      );
    },
    testVoice(voice) {
      const api = deps.templates();
      const target = currentTarget();
      if (!api || !target) return;
      stopPlayback();
      phase = 'testing';
      status = `Synthesizing sample with “${voice}”…`;
      render();
      void (async () => {
        try {
          const wavBytes = await api.sample(target.id, voice, TEST_LINE);
          if (disposed) return;
          const ctx = await deps.ensureAudioContext();
          const copy = new Uint8Array(wavBytes.byteLength);
          copy.set(wavBytes);
          const decoded = await ctx.decodeAudioData(copy.buffer);
          if (disposed) return;
          const node = ctx.createBufferSource();
          node.buffer = decoded;
          node.connect(ctx.destination);
          node.onended = () => {
            if (sourceNode === node) sourceNode = null;
          };
          sourceNode = node;
          node.start();
          phase = clip ? 'recorded' : 'idle';
          status = `Playing “${voice}”.`;
        } catch (err) {
          phase = 'error';
          status = err instanceof Error ? err.message : 'Test synthesis failed.';
        }
        render();
      })();
    },
    askDelete(voice) {
      confirmDelete = voice;
      render();
    },
    cancelDelete() {
      confirmDelete = null;
      render();
    },
    confirmDelete(voice) {
      const api = deps.templates();
      const target = currentTarget();
      confirmDelete = null;
      if (!api || !target) return;
      phase = 'saving';
      status = `Deleting “${voice}”…`;
      render();
      void api.remove(target.id, voice).then(
        (voices) => {
          if (disposed) return;
          targets = targets.map((t) => (t.id === target.id ? { ...t, voices } : t));
          phase = clip ? 'recorded' : 'idle';
          status = `Deleted “${voice}”.`;
          render();
        },
        (err: unknown) => {
          if (disposed) return;
          phase = 'error';
          status = err instanceof Error ? err.message : 'Could not delete voice.';
          render();
        },
      );
    },
  };

  return {
    panel: windows,
    group: windows.group,
    field,
    get open() {
      return windows.has(WINDOW_ID);
    },
    typing: () => field.element(),
    blur() {
      if (activeField !== null) {
        closeField();
        render();
      }
    },
    movables: () => windows.movables(),
    show(fresh) {
      render(fresh);
      if (fresh) void refreshTargets();
    },
    close() {
      closeField();
      stopPlayback();
      cancelRecording();
      void windows.close(WINDOW_ID);
    },
    update: (at) => windows.update(at),
    dispose() {
      disposed = true;
      closeField();
      stopPlayback();
      cancelRecording();
      windows.dispose();
    },
  };
}
