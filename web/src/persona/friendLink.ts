/**
 * Everything between the personas here and the friend's page: the connection, what is sent to them and what
 * arrives from them. A new peer message is read in `fromFriend`, and what sends one is a method of the link.
 */
import { shares } from '../store/sharing.ts';
import { readStt } from '../services/peer.ts';
import { friendPhotos, givePlayer, MAX_NOTE_CHARS, offerFriendPhotos, type Photo } from '../photos/channel.ts';
import { services, sharedOffers, type Named } from '../services/store.ts';
import { guestActing } from '../ui/guest.ts';
import type { PageMessage, Persona } from '../world/linkFrames.ts';
import { createFriendVoice } from './friendVoice.ts';
import { createGuestControl } from './guestControl.ts';
import type { GuestInstance } from './guestInstances.ts';
import type { PersonKey } from './identity.ts';
import { ASSISTANT_ID, type PersonaV2, type SayFrame } from './instances.ts';
import type { PersonaOptions } from './options.ts';
import { createPersonaPeer, type PersonaChunk, type PersonaPeer } from './peer.ts';
import type { PersonaStore } from './store.ts';
import { threadState } from './threadPuppets.ts';
import { block, downgradeOffersV1, downgradePersonaV1, line, MAX_NAME, MAX_SAY, readEntry, readOffers, readPersona, type Entry, type PeerMessage } from './types.ts';
import type { PanelModel } from './view.ts';

const MAX_LINES = 6;
/** Of a photo as base64: the room takes no picture over 4 MiB. */
const MAX_PHOTO_CHARS = 6 * 1024 * 1024;
const PHOTO_MIMES = ['image/png', 'image/jpeg', 'image/webp'];
/** More than a bridge runs at once, for the list the other player's page sends. */
const MAX_THEIR_RUNNING = 24;

export function createFriendLink(deps: {
  model: PanelModel;
  store: PersonaStore;
  opts: PersonaOptions;
  forBridge: (persona: PersonaV2) => Persona;
  render: () => void;
  /** Whether the personas window is up. */
  watching: () => boolean;
  now: () => number;
}) {
  const { model, store, opts } = deps;

  let me: PersonKey | null = null;
  let peer: PersonaPeer | null = null;
  let connected = false;
  /** The friend's page compares what is kept with ours. */
  let compared = false;

  const forPeer = (p: PersonaV2): PersonaV2 => (peer?.version === 1 ? downgradePersonaV1(p) : p);
  const forPeerOffers = () => {
    const offers = model.mine && sharedOffers(model.mine);
    return offers && peer?.version === 1 ? downgradeOffersV1(offers) : offers;
  };

  const tellPeople = (): void => {
    if (!me) return;
    opts.sendBridge({ type: 'persona.people', self: me.id, ...(model.friend ? { peer: model.friend } : {}) });
  };

  /** The puppets its instances stand as here, by which the friend knows whom they face. */
  const bodiesOf = (id: string): string[] =>
    model.running.flatMap((r) => {
      const body = r.id === id && r.convo !== undefined ? opts.bodyOf?.(r.convo) : undefined;
      return body === undefined ? [] : [body];
    });
  /**
   * Whether the friend's words reach a persona that runs here: they always do. Only a bridge that keeps the personas
   * itself, and so tells of no instances, takes them for those its owner allowed.
   */
  const hearsFriend = (id: string): boolean =>
    model.friend !== null && model.running.some((r) => r.id === id) && (model.putAway !== null || model.approvals.some((g) => g.persona_id === id && g.peer === model.friend!.key));
  let toldBodies = '';
  let bodiesAt = 0;
  const allBodies = (): string => `${model.running.map((r) => bodiesOf(r.id).join()).join(';')}|${threadState(opts.threads).key}`;

  const guests = createGuestControl({
    model,
    send: (message) => peer?.send(message),
    sendLarge: (message) => peer?.sendLarge(message),
    toHost: (frame) => void opts.sendBridge(frame as unknown as PageMessage),
    keep: (persona) => {
      if (persona.id !== ASSISTANT_ID && (!compared || !store.get(persona.id))) store.merge(persona);
    },
    forHost: (persona) => deps.forBridge(persona),
    forPeer: (persona) => forPeer(store.get(persona.id) ?? persona),
    watching: () => deps.watching(),
    render: () => deps.render(),
    now: () => deps.now(),
  });

  const yoursThere = (): { yours?: GuestInstance[] } => {
    const yours = guests.yours();
    return yours ? { yours } : {};
  };

  const tellFriendState = (): void => {
    if (!model.friend) return;
    toldBodies = allBodies();
    const threads = threadState(opts.threads);
    peer?.send({
      t: 'state',
      // Each persona once: the other player talks to a persona, and an older page knows no instances.
      running: model.running
        .filter((r, i) => model.running.findIndex((x) => x.id === r.id) === i)
        .map((r) => ({ ...r, bodies: bodiesOf(r.id) }))
        .concat(threads.running),
      // A page of before asks for the persona in its newest version, which may not be the one that runs.
      granted: model.running
        .filter((r) => hearsFriend(r.id))
        .flatMap((r) => [...new Set([r.rev, store.get(r.id)?.rev ?? r.rev])].map((rev) => ({ id: r.id, rev })))
        .concat(threads.granted),
      ...yoursThere(),
      parts: true,
      photos: true,
    });
  };

  const sendServices = (): void => {
    peer?.send({ t: 'offers', offers: forPeerOffers() });
    peer?.send({ t: 'services', stt: opts.stt?.() ?? [] });
  };
  /** What the friend shares, for the settings menu and for dictation. */
  let theirStt: Named[] = [];
  const tellServices = (): void => {
    services.setFriend(model.friend ? { name: model.friend.name, offers: model.theirs, stt: theirStt } : null);
  };
  // Only a change of the choices is sent: the friend's own shares come through the same store.
  let toldChoices = JSON.stringify(services.choices);
  const unshare = services.subscribe(() => {
    const now = JSON.stringify(services.choices);
    if (now === toldChoices) return;
    toldChoices = now;
    sendServices();
    tellFriendState();
  });

  const sendEverything = (): void => {
    sendServices();
    for (const entry of shares('persona') ? store.all() : []) peer?.send({ t: 'def', persona: 'deleted' in entry ? entry : forPeer(entry) });
    tellFriendState();
  };

  /** Their page takes photos; one from before says nothing of it. */
  let theyTakePhotos = false;

  /** What was sent to this player, or to a persona of theirs. */
  const takePhoto = (message: Extract<PeerMessage, { t: 'photo' }>): void => {
    const { mime, data, from, note, persona } = message;
    if (typeof data !== 'string' || data.length > MAX_PHOTO_CHARS || !PHOTO_MIMES.includes(mime)) return;
    const photo: Photo = { mime, data_b64: data, from: line(String(from), MAX_NAME * 2) || 'Your friend', ...(typeof note === 'string' && note ? { note: line(note, MAX_NOTE_CHARS) } : {}) };
    if (typeof persona === 'string') opts.sendBridge({ type: 'persona.photo', persona_id: persona.slice(0, 24), photo });
    else givePlayer(photo);
  };

  /** What this player's agents send them. */
  const photosThere = {
    personas: () => model.friendRunning,
    unavailable: () => (!model.friend ? 'the other player is not here' : theyTakePhotos ? null : "the other player's page is older and takes no photos; they have to reload it"),
    async send({ mime, data_b64, from, note }: Photo, persona?: string): Promise<void> {
      if (!peer) throw new Error('the other player is not here');
      await peer.sendLarge({ t: 'photo', mime, data: data_b64, from, ...(note ? { note } : {}), ...(persona ? { persona } : {}) });
    },
  };
  offerFriendPhotos(photosThere);

  /** Keeps the last few lines of each persona. */
  const addLine = (id: string, text: string): void => {
    const all = [...model.lines, { id, text }];
    model.lines = all.filter((l, i) => all.slice(i + 1).filter((later) => later.id === l.id).length < MAX_LINES);
  };

  const voice = createFriendVoice({
    model,
    opts,
    peer: () => peer,
    hearsFriend,
    said: (id, text) => {
      addLine(id, `You: ${text}`);
      deps.render();
    },
  });

  /** What was typed on their page, for a persona that runs here. */
  const passOnSaid = ({ id, text, own, instance }: Extract<PeerMessage, { t: 'say' }>): void => {
    if (typeof id !== 'string' || typeof text !== 'string') return;
    const frame: SayFrame = { type: 'persona.say', persona_id: id.slice(0, 24), text: block(text, MAX_SAY), ...(own === true ? { own } : {}), ...(typeof instance === 'string' ? { instance: instance.slice(0, 64) } : {}) };
    opts.sendBridge(frame);
  };

  const fromFriend = (message: PeerMessage): void => {
    switch (message.t) {
      case 'offers':
        model.theirs = message.offers === null ? null : readOffers(message.offers);
        tellServices();
        break;
      case 'services':
        theirStt = readStt(message.stt);
        tellServices();
        break;
      case 'def': {
        // A friend that compares what is kept says it that way (sync/), which keeps two edits apart.
        if (compared || !shares('persona')) break;
        const entry = readEntry(message.persona);
        if (entry && entry.id !== ASSISTANT_ID) store.merge(entry);
        break;
      }
      case 'state':
        model.friendRunning = Array.isArray(message.running)
          ? message.running.slice(0, MAX_THEIR_RUNNING).map((r) => ({
              id: String(r?.id),
              name: line(String(r?.name), MAX_NAME),
              rev: Number(r?.rev),
              // Said by a page that can hear the friend; an older one says none.
              ...(Array.isArray(r?.bodies) ? { bodies: r.bodies.slice(0, 16).map(String) } : {}),
            }))
          : [];
        model.granted = Array.isArray(message.granted)
          ? message.granted.slice(0, 200).map((g) => ({ id: String(g?.id), rev: Number(g?.rev) }))
          : [];
        guests.listed(message.yours);
        voice.takesParts(message.parts === true);
        theyTakePhotos = message.photos === true;
        break;
      case 'photo':
        return takePhoto(message);
      case 'instance':
        return guests.wished(message);
      case 'chat':
        return guests.told(message);
      case 'ask': {
        const persona = readPersona(message.persona);
        if (!persona || persona.id === ASSISTANT_ID) return;
        if (!compared || !store.get(persona.id)) store.merge(persona);
        // The own bridge makes the question, from this persona: what is allowed is what is shown.
        opts.sendBridge({ type: 'persona.ask', persona: deps.forBridge(persona), for_friend: true });
        break;
      }
      case 'say':
        return passOnSaid(message);
      case 'voice':
      case 'voice-part':
      case 'heard':
        voice.receive(message);
        return;
      case 'line': {
        if (typeof message.text !== 'string' || typeof message.name !== 'string') return;
        const text = `${line(message.name, MAX_NAME)}: ${block(message.text, MAX_SAY)}`;
        const id = String(message.id).slice(0, 24);
        addLine(id, text);
        const body = model.friendRunning.find((r) => r.id === id)?.bodies?.[0];
        opts.friendAgentSays(body, block(message.text, MAX_SAY), text);
        break;
      }
      case 'borrow': {
        const persona = readPersona(message.persona);
        if (!persona || typeof message.req !== 'string') return;
        const sent = opts.sendBridge({ type: 'persona.lend', req: message.req, persona: deps.forBridge(persona), call: message.call });
        if (!sent) peer?.send({ t: 'lent', req: message.req, ok: false, error: 'their lobby bridge is not connected' });
        return;
      }
      case 'lent': {
        const { t: _, ...lent } = message;
        opts.sendBridge({ type: 'persona.borrowed', lent });
        return;
      }
      default:
        return;
    }
    deps.render();
  };

  const friendGone = (): void => {
    peer = null;
    theyTakePhotos = false;
    voice.gone();
    services.setBorrow(null);
    theirStt = [];
    model.friend = null;
    model.theirs = null;
    model.friendRunning = [];
    guests.gone();
    model.granted = [];
    model.lines = [];
    tellServices();
    tellPeople();
    deps.render();
  };

  const startPeer = (): void => {
    if (!me || peer) return;
    peer = createPersonaPeer({
      key: me,
      send: opts.sendPeer,
      ...(opts.peerLine ? { line: opts.peerLine } : {}),
      fingerprints: opts.fingerprints,
      onProven: (friend) => {
        model.friend = { key: friend.key, name: line(opts.friendName(), 40) || 'Your friend' };
        tellPeople();
        services.setBorrow((id) => voice.dictate(id));
        // Their page is new, or was renewed: what was said to their persona and did not get there goes again,
        // and what its old one was saying to a persona here will not be ended.
        voice.renewed();
        theyTakePhotos = false;
        tellServices();
        sendEverything();
        deps.render();
      },
      onMessage: fromFriend,
    });
    peer.hello();
  };

  return {
    guests,
    voice,
    tellPeople,
    tellState: tellFriendState,
    sendServices,
    /** While set, what the friend's page says a persona is does not replace ours. */
    compare(on: boolean): void {
      compared = on;
    },
    /** A persona changed or was deleted here. */
    sendDef(entry: Entry): void {
      if (shares('persona')) peer?.send({ t: 'def', persona: 'deleted' in entry ? entry : forPeer(entry) });
    },
    /** Asks them to allow the persona there. */
    ask(persona: Persona): void {
      peer?.send({ t: 'ask', persona: forPeer(store.get(persona.id) ?? persona) });
      // In the window only: no caption for what the player just pressed.
      model.notice = `Asked ${model.friend?.name ?? 'your friend'}.`;
      deps.render();
    },
    /** What is typed in the window, to their persona. */
    say(persona: Persona, instance: string | undefined): void {
      if (model.say === '') return;
      // The friend can press this on their picture of the window: their persona then hears its own player.
      const theirs = guestActing();
      peer?.send({ t: 'say', id: persona.id, text: model.say, ...(theirs ? { own: true as const } : {}), ...(instance === undefined ? {} : { instance }) });
      addLine(persona.id, `${theirs ? model.friend?.name : 'You'}: ${model.say}`);
      model.say = '';
      deps.render();
    },
    /** A running persona's answer, which the friend hears of as well where they can talk to it. */
    answered(text: string, convo: string): void {
      const running = model.running.find((r) => r.convo === convo);
      if (!running || !hearsFriend(running.id)) return;
      peer?.send({ t: 'line', id: running.id, name: running.name, text });
    },
    /** The own bridge borrows a service of theirs for a persona. */
    borrow(req: string, persona: Persona, call: Extract<PeerMessage, { t: 'borrow' }>['call']): void {
      if (model.friend) peer?.send({ t: 'borrow', req, persona: forPeer(persona), call });
    },
    /** What was lent to them. */
    lent(lent: Omit<Extract<PeerMessage, { t: 'lent' }>, 't'>): void {
      // Sound is large: in pieces, as the line takes them.
      void peer?.sendLarge({ t: 'lent', ...lent }).catch((err: unknown) => console.warn('[vr-lobby] what was lent did not reach them:', err));
    },
    /** The own bridge is gone: nothing of this player's is on offer. */
    bridgeGone(): void {
      peer?.send({ t: 'offers', offers: null });
      tellFriendState();
    },
    /** This player's key is there. */
    identified(key: PersonKey): void {
      me = key;
      model.me = key.id;
      tellPeople();
      if (connected) startPeer();
    },
    arrived(): void {
      connected = true;
      startPeer();
    },
    left(): void {
      connected = false;
      if (peer) friendGone();
    },
    /** A `persona` control message of theirs. */
    async receive(chunk: PersonaChunk): Promise<void> {
      connected = true;
      startPeer();
      await peer?.receive(chunk);
    },
    /** Something of theirs is on the way in. */
    get receiving(): boolean {
      return peer?.receiving === true;
    },
    update(): void {
      // A body comes a moment after its persona, and the friend is told which it is.
      if (model.friend && deps.now() >= bodiesAt) {
        bodiesAt = deps.now() + 500;
        if (allBodies() !== toldBodies) tellFriendState();
      }
    },
    dispose(): void {
      unshare();
      if (friendPhotos() === photosThere) offerFriendPhotos(null);
      services.setBorrow(null);
      services.setFriend(null);
      // A recording still going out is given up with it.
      voice.dispose();
    },
  };
}
export type FriendLink = ReturnType<typeof createFriendLink>;
