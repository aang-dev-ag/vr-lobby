/**
 * The speech of the Minimal Bridge: the page's own `ListenStream`, whose socket is here and not at
 * a bridge, and the voices (ttsClient.ts).
 */
import type { AgentRef } from '../../world/agentChat.ts';
import { ListenStream, type ListenSocket } from '../../audio/listenStream.ts';
import type { ListenEvent } from '../../world/bridgeV2.ts';
import type { Manifest } from '../wire.ts';
import type { MinimalBridgePrefs, MinimalTransport, SpeechCallbacks, SpeechHost, SpeechToTextPrefs } from '../contracts.ts';
import { createSpeechDsp, type SpeechDsp } from './dsp.ts';
import { STT_TIMING, SttError, transcribe, type SttTiming } from './sttBackends.ts';
import { createSpeaker } from './ttsClient.ts';
import { Utterance } from './utterance.ts';

export interface SpeechHostOptions extends SpeechCallbacks {
  transport: MinimalTransport;
  /** Read anew each time, so that a change applies to the next thing said or heard. */
  prefs: () => MinimalBridgePrefs;
  dsp?: SpeechDsp;
  timing?: Partial<SttTiming>;
  /** Something an agent said could not be turned into sound. */
  onVoiceFailed?: (error: unknown, about: { agent?: AgentRef; convo?: string }) => void;
}

/** Whether the manifest has what the preference names. */
export function sttAvailable(manifest: Manifest | null, prefs: SpeechToTextPrefs | undefined): boolean {
  if (!manifest || !prefs) return false;
  if (prefs.protocol === 'oneshot-file') return manifest.executables.some((e) => e.id === prefs.source && e.kind === 'oneshot-file');
  const protocols: Record<Exclude<SpeechToTextPrefs['protocol'], 'oneshot-file'>, string> = {
    deepgram: 'ws',
    'openai-realtime': 'ws',
    'openai-batch': 'http',
    wyoming: 'tcp',
  };
  const wanted = protocols[prefs.protocol];
  return manifest.endpoints.some((e) => e.id === prefs.source && e.protocol === wanted);
}

/** A socket that answers as the legacy `/v1/listen` did, from a backend behind the bridge. */
export function listenSocket(options: {
  transport: MinimalTransport;
  dsp: SpeechDsp;
  prefs: SpeechToTextPrefs | undefined;
  timing: SttTiming;
}): ListenSocket {
  const utterance = new Utterance();
  const abort = new AbortController();
  let readyState = 0;
  const socket: ListenSocket = {
    get readyState() {
      return readyState;
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data) {
      if (readyState !== 1) return;
      if (typeof data !== 'string') {
        utterance.push(new Int16Array(data.buffer, data.byteOffset, data.byteLength / 2));
        return;
      }
      if (data.includes('"Finalize"') || data.includes('"CloseStream"')) utterance.finish();
    },
    close() {
      readyState = 3;
      abort.abort();
      utterance.finish();
    },
  };
  const emit = (event: ListenEvent): void => {
    if (readyState === 1) socket.onmessage?.({ data: JSON.stringify(event) });
  };
  const result = (transcript: string, isFinal: boolean, fromFinalize = false): void =>
    emit({
      type: 'Results',
      start: 0,
      duration: utterance.length / 16_000,
      is_final: isFinal,
      speech_final: isFinal,
      from_finalize: fromFinalize,
      channel: { alternatives: [{ transcript, confidence: 1 }] },
    });
  const run = async (): Promise<void> => {
    const { prefs, transport } = options;
    if (!prefs || !sttAvailable(transport.manifest, prefs)) {
      throw new SttError('stt_not_configured', 'No speech-to-text is set up on this bridge.', false);
    }
    const rest = await transcribe({
      ...options,
      prefs,
      utterance,
      signal: abort.signal,
      partial: (text) => result(text, false),
      segment: (text) => result(text, true),
    });
    result(rest, true, true);
  };
  queueMicrotask(() => {
    if (readyState !== 0) return;
    readyState = 1;
    void run().catch((err: unknown) => {
      const error = err instanceof SttError ? err : new SttError('stt_failed', String(err));
      emit({ type: 'Error', code: error.code, message: error.message });
    });
    socket.onopen?.();
  });
  return socket;
}

export function createSpeechHost(options: SpeechHostOptions): SpeechHost {
  const dsp = options.dsp ?? createSpeechDsp();
  const timing = { ...STT_TIMING, ...options.timing };
  const speaker = createSpeaker({
    transport: options.transport,
    dsp,
    prefs: options.prefs,
    play: options.play,
    ...(options.onVoiceFailed ? { onFailed: options.onVoiceFailed } : {}),
  });
  const recordings = new Set<ListenStream>();
  const canListen = (): boolean => options.transport.state === 'connected' && sttAvailable(options.transport.manifest, options.prefs().stt);

  return {
    get canListen() {
      return canListen();
    },
    listen(onText) {
      if (!canListen()) return null;
      const stream = new ListenStream({
        url: 'minimal:stt',
        token: '',
        ...(onText ? { onText } : {}),
        connect: () => listenSocket({ transport: options.transport, dsp, prefs: options.prefs().stt, timing }),
      });
      recordings.add(stream);
      const cancel = stream.cancel.bind(stream);
      stream.cancel = () => {
        recordings.delete(stream);
        cancel();
      };
      return stream;
    },
    speak: (text, about, voice) => speaker.speak(text, about, voice),
    stopSpeaking: (of) => speaker.stop(of),
    dispose() {
      for (const stream of [...recordings]) stream.cancel();
      speaker.stop();
      dsp.dispose();
    },
  };
}
