/**
 * Everything between the personas here and the friend's page: the connection, what is sent to them and what
 * arrives from them. A new peer message is read in `fromFriend`, and what sends one is a method of the link.
 */
import { shares } from '../store/sharing.ts';
import { friendPhotos, givePlayer, offerFriendPhotos, type Photo } from '../photos/channel.ts';
import { services, sharedOffers, type Named } from '../services/store.ts';
import { guestActing } from '../ui/guest.ts';
import type { PageMessage } from '../agents/linkFrames.ts';
import { line, type Entry, type GuestInstance, type PeerMessage, type PeerMessageOf, type Persona } from './messages.ts';
import { offerFriendTalk, friendTalk, type FriendTalk } from './friendTalk.ts';
import { createFriendVoice } from './friendVoice.ts';
import { createGuestControl } from './guestControl.ts';
import type { PersonKey } from './identity.ts';
import { ASSISTANT_ID, type SayFrame } from './instances.ts';
import type { PersonaOptions } from './options.ts';
import { createPersonaPeer, type PersonaChunk, type PersonaPeer } from './peer.ts';
import type { PersonaStore } from './store.ts';
import { AGENT_PREFIX, THREAD_PREFIX, threadState } from './threadPuppets.ts';
import { downgradeOffersV1, downgradePersonaV1 } from './types.ts';
import type { PanelModel } from './view.ts';

const MAX_LINES = 6;

export function createFriendLink(deps: {
  model: PanelModel;
  store: PersonaStore;
  opts: PersonaOptions;
  forBridge: (persona: Persona) => Persona;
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

  const forPeer = (p: Persona): Persona => (peer?.version === 1 ? downgradePersonaV1(p) : p);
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
      tells: true,
      groups: true,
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
  const takePhoto = ({ mime, data, from, note, persona }: PeerMessageOf<'photo'>): void => {
    const photo: Photo = { mime, data_b64: data, from, ...(note ? { note } : {}) };
    if (persona !== undefined) opts.sendBridge({ type: 'persona.photo', persona_id: persona, photo });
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

  /** Their page takes what one persona says to another; one from before says nothing of it. */
  let theyTakeTells = false;
  let theyTakeGroups = false;
  /** What this player's personas say to the friend's. Their other agents get no turn by it. */
  const talkThere: FriendTalk = {
    personas: () => (model.friend ? model.friendRunning.filter((r) => !r.id.startsWith(THREAD_PREFIX) && !r.id.startsWith(AGENT_PREFIX)) : []),
    unavailable: () => (!model.friend ? 'the other player is not here' : theyTakeTells ? null : "the other player's page is older and does not pass it on; they have to reload it"),
    groups: () => theyTakeGroups,
    tell({ id, instance }, told) {
      if (!peer || !model.friend) return false;
      peer.send({ t: 'tell', id, ...(instance === undefined ? {} : { instance }), ...told });
      return true;
    },
  };
  offerFriendTalk(talkThere);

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
  const passOnSaid = ({ t: _t, id, ...said }: PeerMessageOf<'say'>): void => {
    const frame: SayFrame = { type: 'persona.say', persona_id: id, ...said };
    opts.sendBridge(frame);
  };

  const fromFriend = (message: PeerMessage): void => {
    switch (message.t) {
      case 'offers':
        model.theirs = message.offers;
        tellServices();
        break;
      case 'services':
        theirStt = message.stt;
        tellServices();
        break;
      case 'def': {
        // A friend that compares what is kept says it that way (sync/), which keeps two edits apart.
        if (compared || !shares('persona')) break;
        if (message.persona.id !== ASSISTANT_ID) store.merge(message.persona);
        break;
      }
      case 'state':
        model.friendRunning = message.running;
        model.granted = message.granted;
        guests.listed(message.yours ?? null);
        voice.takesParts(message.parts === true);
        theyTakePhotos = message.photos === true;
        theyTakeTells = message.tells === true;
        theyTakeGroups = message.groups === true;
        break;
      case 'photo':
        return takePhoto(message);
      case 'tell': {
        const { t: _t, id, instance, ...told } = message;
        opts.sendBridge({ type: 'persona.told', to: { id, ...(instance === undefined ? {} : { instance }) }, told });
        return;
      }
      case 'instance':
        return guests.wished(message);
      case 'chat':
        return guests.told(message);
      case 'ask': {
        const { persona } = message;
        if (persona.id === ASSISTANT_ID) return;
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
        const { id, text } = message;
        const shown = `${message.name}: ${text}`;
        addLine(id, shown);
        opts.friendAgentSays(model.friendRunning.find((r) => r.id === id)?.bodies?.[0], text, shown);
        break;
      }
      case 'borrow': {
        const { req, persona, call } = message;
        const sent = opts.sendBridge({ type: 'persona.lend', req, persona: deps.forBridge(persona), call });
        if (!sent) peer?.send({ t: 'lent', req, ok: false, error: 'their lobby bridge is not connected' });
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
    borrow(req: string, persona: Persona, call: PeerMessageOf<'borrow'>['call']): void {
      if (model.friend) peer?.send({ t: 'borrow', req, persona: forPeer(persona), call });
    },
    /** What was lent to them. */
    lent(lent: Omit<PeerMessageOf<'lent'>, 't'>): void {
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
      if (friendTalk() === talkThere) offerFriendTalk(null);
      services.setBorrow(null);
      services.setFriend(null);
      // A recording still going out is given up with it.
      voice.dispose();
    },
  };
}
export type FriendLink = ReturnType<typeof createFriendLink>;
