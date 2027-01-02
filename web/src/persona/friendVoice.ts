/** Speech between the two players' personas: this player's words to theirs, and the friend's to what runs here. */
import { CLIP_RATE } from '../audio/clip.ts';
import { services, STT_PREFIX } from '../services/store.ts';
import { asGuest } from '../ui/guest.ts';
import type { FriendListener } from '../agents/talk/talkAim.ts';
import type { SayFrame } from './instances.ts';
import type { PersonaOptions } from './options.ts';
import { PaceError } from './paced.ts';
import type { PersonaPeer } from './peer.ts';
import { threadOf } from './threadPuppets.ts';
import { block, MAX_SAY, type PeerMessage } from './messages.ts';
import type { PanelModel } from './view.ts';
import { createVoiceHearer, createVoiceSender, MAX_VOICE_SEC } from './voiceRelay.ts';

export function createFriendVoice(deps: {
  model: PanelModel;
  opts: PersonaOptions;
  /** The friend's page now; null while there is none. */
  peer: () => PersonaPeer | null;
  /** Whether the friend's words reach the persona `id` here. */
  hearsFriend: (id: string) => boolean;
  /** What this player said to their persona `id` arrived there. */
  said: (id: string, text: string) => void;
}) {
  const { model, opts, hearsFriend } = deps;

  /** Their page takes what is said to its personas while it is spoken; one that does not gets it whole. */
  let theyTakeParts = false;
  const voiceOut = createVoiceSender((message, signal) => {
    const peer = deps.peer();
    // Said as a dropped connection, which a recording for their persona waits out (voiceRelay.ts).
    if (!peer?.proven) throw new PaceError('dropped');
    return peer.sendLarge(message, signal);
  }, (signal) => {
    const peer = deps.peer();
    return peer?.proven && theyTakeParts ? peer.sendLive(signal) : null;
  });
  const voiceIn = createVoiceHearer({
    allowed: (id) => {
      if (id.startsWith(STT_PREFIX)) return model.friend !== null && services.isShared('stt', id.slice(STT_PREFIX.length));
      if (model.friend !== null && threadOf(opts.threads, id)) return true;
      return hearsFriend(id);
    },
    listen: (id) => opts.listen?.(id.startsWith(STT_PREFIX) ? id.slice(STT_PREFIX.length) : undefined) ?? null,
    say: (id, body, text) => {
      // Written down for their own dictation: it is nobody's here.
      if (id.startsWith(STT_PREFIX)) return;
      const thread = threadOf(opts.threads, id);
      // Only the friend comes this way: the request to the agent is signed as theirs.
      if (thread) return asGuest(() => opts.threads!.say(thread, text));
      // Which of several was spoken to is said only where instances are known of: an older bridge has one.
      const convo = model.putAway === null ? undefined : model.running.find((r) => r.id === id && r.convo !== undefined && opts.bodyOf?.(r.convo) === body)?.convo;
      const frame: SayFrame = { type: 'persona.say', persona_id: id, text: block(text, MAX_SAY), ...(convo === undefined ? {} : { instance: convo }) };
      opts.sendBridge(frame);
    },
    answer: (message) => deps.peer()?.send(message),
  });

  return {
    /** What the friend's page says of how it takes what is said. */
    takesParts(parts: boolean): void {
      theyTakeParts = parts;
    },
    /** Their page is new, or was renewed. */
    renewed(): void {
      theyTakeParts = false;
      voiceIn.renewed();
      voiceOut.again();
    },
    /** Their page is gone. */
    gone(): void {
      voiceOut.drop();
      voiceIn.drop();
      theyTakeParts = false;
    },
    /** What arrives of speech from their page. */
    receive(message: Extract<PeerMessage, { t: 'voice' | 'voice-part' | 'heard' }>): void {
      if (message.t === 'voice') void voiceIn.hear(message);
      else if (message.t === 'voice-part') voiceIn.part(message);
      else voiceOut.answered(message);
    },
    /** Speech to text of theirs, for dictation here. */
    dictate: (stt: string) => voiceOut.stream(`${STT_PREFIX}${stt}`, ''),
    dispose(): void {
      voiceOut.drop();
    },
    /** Something the friend said to a persona here is being written down. */
    get hearing(): boolean {
      return voiceIn.busy;
    },
    /** The body here that the friend is speaking to at this moment; null when to none. Asked every frame. */
    get spokenTo(): string | null {
      return voiceIn.spokenTo;
    },
    /** Speaking to the friend's puppet `puppet`; null when it is no persona of theirs that can hear. */
    friendsListener(this: void, puppet: string): FriendListener | null {
      const run = model.friendRunning.find((r) => r.bodies?.includes(puppet));
      const friend = model.friend;
      if (!run || !friend) return null;
      // Said by an older page, or by one on the old bridge, which passes on only what its owner allowed.
      if (!model.granted.some((g) => g.id === run.id)) return { refuse: `${run.name} cannot hear you: ${friend.name}'s lobby is older, or uses the old bridge, where they allow it under Personas.` };
      return {
        name: run.name,
        body: puppet,
        listen: () => voiceOut.stream(run.id, puppet, true),
        sent: (text) => deps.said(run.id, text),
      };
    },
    /**
     * For diagnostics and scripts/check-two-peers.mjs: `seconds` of silence spoken at no persona of theirs.
     * Their page takes it whole and then refuses, so what comes back says that it arrived. `parts`: sent as it
     * would be while it is spoken, in real time, where their page takes that.
     */
    probeVoice(this: void, seconds: number): Promise<string> {
      const stream = voiceOut.stream('probe', 'probe', false, true);
      stream.push(new Float32Array(Math.round(Math.min(seconds, MAX_VOICE_SEC) * CLIP_RATE)));
      return stream.finish().catch((err: unknown) => (err instanceof Error ? err.message : String(err)));
    },
  };
}
