/**
 * The page's end of the Minimal Bridge (docs/MINIMAL-BRIDGE-PLAN.md §4.3, I2): the `AgentLink` of
 * world/agentLink.ts, which is all the rest of the page knows of it. The connection is transport.ts;
 * what the bridge leaves to the page is hosts.ts.
 *
 * Loaded with a dynamic `import()` by world/bridgeLink.ts: nothing may import it statically.
 */
import type { BridgeConfig } from '../../world/bridgeSettings.ts';
import { PERSONA_CHOICE, type AgentInfo, type ChatMessage } from '../../world/agentChat.ts';
import {
  MAX_REQUEST_CHARS,
  type AgentLink,
  type AgentLinkOptions,
  type AgentLinkState,
  type WorldNotice,
} from '../../world/agentLink.ts';
import type { BridgeVideoState } from '../../world/bridgeVideo.ts';
import type { WorldChange } from '../../world/types.ts';
import { actingPlayer, changeSide, ownWords, peerOfSide } from '../../ui/guest.ts';
import type { PlayerMessage } from './mcp/sessions.ts';
import { buildBridgeConfig, prefsChange } from '../../minimalBridge/bridgeConfigView.ts';
import type { FederationManager, MinimalBridgePrefs, MinimalStorage, MinimalTransport } from '../../minimalBridge/contracts.ts';
import { createBridgeFiles } from '../../games/folder/bridgeFiles.ts';
import { createFederationManager } from '../../minimalBridge/federation.ts';
import { createHosts, type Hosts } from './hosts.ts';
import { createPageOps } from './pageOps.ts';
import type { SpeechDsp } from '../../speech/dsp.ts';
import { sttPrefsOf } from '../../speech/sources.ts';
import { createMemoryMinimalStorage, defaultPrefs, openMinimalStorage, updatePrefs } from '../../minimalBridge/storage.ts';
import { createMinimalTransport, type MinimalTransportOptions } from '../../minimalBridge/transport.ts';
import { NO_VOICE_LINK } from '../../world/voices/voiceLink.ts';
import { MINIMAL_DEFAULT_PORT, MINIMAL_WS_PATH, type BridgeFrame } from '../../minimalBridge/wire.ts';

export const DEFAULT_MINIMAL_URL = `ws://127.0.0.1:${MINIMAL_DEFAULT_PORT}${MINIMAL_WS_PATH}`;
const MAX_WAITING_REQUESTS = 10;

/** For tests. */
export interface MinimalAdapterDeps {
  openStorage?: () => Promise<MinimalStorage>;
  transport?: MinimalTransportOptions;
  createTransport?: (opts: MinimalTransportOptions) => MinimalTransport;
  dsp?: SpeechDsp;
  /** For tests: see `HostsOptions.plainConversation`. */
  plainConversation?: boolean;
}

const EMPTY_VIDEO: BridgeVideoState = { sources: [], wanted: [], pictures: [] };

/** A bridge's address may leave out the path of its socket. */
function socketUrl(url: string): string {
  const text = url.trim() || DEFAULT_MINIMAL_URL;
  try {
    const parsed = new URL(text);
    if (!parsed.pathname.includes(MINIMAL_WS_PATH)) parsed.pathname = MINIMAL_WS_PATH;
    return parsed.toString();
  } catch {
    return text;
  }
}

export function createMinimalAgentLink(opts: AgentLinkOptions, deps: MinimalAdapterDeps = {}): AgentLink {
  const { store } = opts;
  const transportOptions: MinimalTransportOptions = {
    ...(opts.WebSocket ? { WebSocket: opts.WebSocket as unknown as NonNullable<MinimalTransportOptions['WebSocket']> } : {}),
    ...deps.transport,
  };
  const primary = (deps.createTransport ?? createMinimalTransport)(transportOptions);
  const federation: FederationManager = createFederationManager(primary, {
    transport: transportOptions,
    ...(deps.createTransport ? { createTransport: deps.createTransport } : {}),
  });
  const ops = createPageOps(opts);

  let disposed = false;
  let wanted = false;
  let state: AgentLinkState = 'off';
  let agents = 0;
  let agentList: AgentInfo[] = [];
  let chat: readonly ChatMessage[] = [];
  let waiting: PlayerMessage[] = [];
  let hosts: Hosts | null = null;
  let storage: MinimalStorage | null = null;
  let prefs: MinimalBridgePrefs = defaultPrefs();
  let storageProblem = '';
  /** Why the last setting that was pressed did nothing, or did not last. */
  let settingProblem = '';
  /** Null when it has to be built again. */
  let config: BridgeConfig | null = null;
  let offManifest = (): void => {};
  /** Which connection of the transport this is: what an earlier one still does is dropped. */
  let generation = 0;

  const connected = (): boolean => state === 'connected';
  const live = (): Hosts | null => (connected() ? hosts : null);

  const setStatus = (next: AgentLinkState, list: AgentInfo[] = []): void => {
    const changed = next !== state || list.length !== agents;
    const listChanged = JSON.stringify(list) !== JSON.stringify(agentList);
    state = next;
    agents = list.length;
    if (listChanged) agentList = list;
    config = null;
    if (changed) opts.onStatus(state, agents);
    if (listChanged) opts.onAgents?.(agentList);
  };

  const onAgents = (list: AgentInfo[]): void => {
    if (connected()) setStatus('connected', list);
  };

  /** What is stored, and what could not be, is shown with the bridge's settings. */
  const watched = (inner: MinimalStorage): MinimalStorage => {
    const failed = (error: unknown): never => {
      storageProblem = 'This browser’s storage failed: what is said and set now may be lost. Reload the page.';
      config = null;
      throw error;
    };
    return {
      get: (name, key) => inner.get(name, key).catch(failed),
      async put(name, key, value) {
        await inner.put(name, key, value).catch(failed);
        if (name === 'prefs') {
          prefs = value as MinimalBridgePrefs;
          config = null;
        }
      },
      delete: (name, key) => inner.delete(name, key).catch(failed),
      list: (name) => inner.list(name).catch(failed),
      close: () => inner.close(),
    };
  };

  const flushWaiting = (): void => {
    const requests = waiting;
    waiting = [];
    for (const request of requests) hosts?.request(request);
  };

  /** The bridge said what it has: the parts that use it are told, and then the page. */
  const arrived = async (at: number): Promise<void> => {
    const current = hosts;
    const manifest = primary.manifest;
    if (!current || !manifest) return;
    current.video.sources(manifest);
    opts.gamesFolder?.attach(createBridgeFiles(primary));
    for (const remote of prefs.remotes) federation.add(remote);
    try {
      await current.acp.attach();
    } catch (error) {
      console.warn('[vr-lobby] the agent could not be taken up', error);
    }
    if (at !== generation || disposed || primary.state !== 'connected') return;
    setStatus('connected', current.mcp.hub.agents());
    current.personas?.refresh();
    void current.refreshOffers().catch((error: unknown) => console.warn('[vr-lobby] offers could not be refreshed', error));
    opts.onPersonaBridge?.(true);
    chat = current.chat();
    if (chat.length) opts.onChat?.(chat);
    flushWaiting();
  };

  const lost = (next: AgentLinkState): void => {
    const was = connected();
    for (const remote of federation.remotes) if (next === 'off') federation.remove(remote.id);
    hosts?.mcp.host.drop('');
    opts.gamesFolder?.attach(null);
    // Nothing is kept for a link that is not being made any more.
    if (next === 'off' || next === 'unauthorized') {
      wanted = false;
      waiting = [];
    }
    if (was) opts.onPersonaBridge?.(false);
    setStatus(next);
    // After the page heard: what was watched is still named while it does, to be resumed.
    hosts?.gone();
  };

  const transportState = (next: AgentLinkState): void => {
    const at = ++generation;
    if (next === 'connected') void arrived(at).catch((error: unknown) => console.warn('[vr-lobby] the bridge could not be used', error));
    else lost(next);
  };
  const offState = primary.onState(transportState);

  const frame = (bridge: string, message: BridgeFrame): void => {
    switch (message.type) {
      case 'mcp.session_open':
      case 'mcp.request':
      case 'mcp.notify':
      case 'mcp.session_close':
      case 'mcp.cancel':
        hosts?.mcp.host.frame(bridge, message);
        return;
      case 'video.offer':
      case 'video.state':
        // Only the first bridge's screens are offered.
        if (bridge === '') hosts?.video.frame(message);
        return;
      default:
        return;
    }
  };
  const offFrame = primary.onFrame((message) => frame('', message));

  /** The further bridges, by id. */
  const remotes = new Map<string, { transport: MinimalTransport; off: () => void }>();
  const offFederation = federation.onChange((all) => {
    for (const [id, known] of remotes) {
      if (all.some((entry) => entry.id === id && entry.transport === known.transport && entry.transport.state === 'connected')) continue;
      known.off();
      remotes.delete(id);
      hosts?.mcp.host.drop(id);
    }
    for (const { id, transport } of all) {
      if (id === '' || remotes.has(id) || transport.state !== 'connected') continue;
      remotes.set(id, { transport, off: transport.onFrame((message) => frame(id, message)) });
    }
  });

  const build = async (): Promise<void> => {
    let opened: MinimalStorage;
    try {
      opened = await (deps.openStorage ?? openMinimalStorage)();
    } catch (error) {
      console.warn('[vr-lobby] no storage in this browser; nothing will be kept', error);
      storageProblem = 'This browser keeps nothing for the bridge: history and settings last until the page closes.';
      opened = createMemoryMinimalStorage();
    }
    if (disposed) return opened.close();
    storage = watched(opened);
    try {
      prefs = (await storage.get('prefs', 'prefs')) ?? prefs;
    } catch (error) {
      console.warn('[vr-lobby] the preferences could not be read', error);
    }
    const made = await createHosts({
      page: opts,
      ops,
      primary,
      federation,
      transportOf: (bridge) => federation.transport(bridge),
      storage,
      prefs: () => prefs,
      settings: opts.settings,
      onAgents,
      onChat: (next) => {
        chat = next;
        opts.onChat?.(chat);
      },
      onHostedChange: () => {
        config = null;
        hosts?.personas?.refresh();
      },
      ...(deps.dsp ? { onLinkDsp: deps.dsp } : {}),
      ...(deps.plainConversation ? { plainConversation: true } : {}),
    });
    if (disposed) {
      await made.dispose();
      storage.close();
      return;
    }
    hosts = made;
    // What a further bridge has is part of what is shown.
    offManifest = made.federated.onManifest(() => {
      config = null;
      if (disposed || !connected()) return;
      made.personas?.refresh();
      void made.refreshOffers().catch((error: unknown) => console.warn('[vr-lobby] offers could not be refreshed', error));
    });
  };

  const ready = build().catch((error: unknown) => {
    console.warn('[vr-lobby] the minimal bridge client could not start', error);
    if (!disposed && wanted) setStatus('unreachable');
  });

  /** Updates and ownership are mostly motion: the agent asks with world_get. */
  const notice = (change: WorldChange): WorldNotice | null => {
    const source = ops.inOp ? 'agent' : changeSide(change, store.localPeerId) === 'friend' ? 'friend' : 'local';
    switch (change.kind) {
      case 'spawn':
        return { kind: 'spawn', source, entity: change.entity };
      case 'remove':
        return { kind: 'remove', source, id: change.entity.id };
      case 'reset':
        return { kind: 'reset', source };
      case 'physics':
        return { kind: 'physics', source, physics: change.physics };
      case 'event':
        return { kind: 'event', source, event: change.event };
      default:
        return null;
    }
  };
  const unsubscribe = store.subscribe((change) => {
    const hub = live()?.mcp.hub;
    const event = hub ? notice(change) : null;
    if (hub && event) hub.worldEvent(event);
  });

  /** A page that goes away leaves the agent's processes to the next one. */
  const onPageHide = (event: Event): void => {
    if (!(event as PageTransitionEvent).persisted) hosts?.acp.dispose();
  };
  if (typeof window !== 'undefined') window.addEventListener('pagehide', onPageHide);

  const sendUnlessGone = (run: (acp: Hosts['acp']) => boolean): boolean => {
    const current = live();
    return current !== null && run(current.acp);
  };

  const bridgeConfig = (): BridgeConfig | null => {
    const current = live();
    const manifest = current?.federated.manifest;
    if (!current || !manifest || !primary.manifest) return null;
    config ??= buildBridgeConfig({
      manifest,
      primary: primary.manifest,
      remotes: current.federated.remoteStatuses(),
      prefs,
      agents: current.acp.providers.providers.map((p) => p.id),
      agent: current.acp.providers.active,
      permissions: current.acp.providers.active === null ? null : current.acp.permissionsOf(current.acp.providers.active),
      problem: settingProblem || storageProblem,
    });
    return config;
  };

  /** Shown as chosen at once; storing it says the same. */
  const report = (problem: string): void => {
    if (problem === settingProblem) return;
    settingProblem = problem;
    config = null;
  };
  const failed = (what: string) => (error: unknown): void => {
    console.warn(`[vr-lobby] ${what}`, error);
    report(`${what}: ${error instanceof Error ? error.message : String(error)}`);
  };

  const savePrefs = (change: (before: MinimalBridgePrefs) => MinimalBridgePrefs): void => {
    if (!storage) return;
    prefs = change(prefs);
    config = null;
    // The screens that play follow at once; speech and the offers read the preferences each time they are used.
    hosts?.video.prefsChanged(prefs);
    void updatePrefs(storage, change)
      .then(() => hosts?.personas?.refresh())
      .catch(failed('The setting could not be saved'));
  };

  const applySetting = (key: string, value: string): boolean => {
    const current = live();
    const manifest = current?.federated.manifest;
    const setting = bridgeConfig()?.settings.find((s) => s.key === key);
    if (!current || !manifest || !storage || !setting?.options.some((o) => o.value === value)) return false;
    if (key === 'agent') return current.acp.selectProvider(value);
    if (key === 'permissions') {
      const agent = current.acp.providers.active;
      const done = agent !== null && current.acp.choosePermission(agent, value);
      config = null;
      // A mode that does not ask about everything is confirmed on a persona's window, so there has to be one.
      if (!done) report('That permission mode is confirmed on a persona’s window: add a persona, then choose it.');
      return done;
    }
    const change = prefsChange(key, value, manifest);
    if (!change) return false;
    savePrefs(change);
    if (key.startsWith('mcp.') || key.startsWith('voice.') || key === 'tts') {
      void current.refreshOffers().catch(failed('The voices and tools could not be looked up'));
    }
    if (key.startsWith('remote.')) {
      const id = key.slice('remote.'.length);
      const remote = prefs.remotes.find((r) => r.id === id);
      if (remote) federation.add(remote);
      else federation.remove(id);
    }
    return true;
  };

  const setBridgeSetting = (key: string, value: string): boolean => {
    report('');
    try {
      const done = applySetting(key, value);
      if (!done && !settingProblem) report('That could not be set just now. Try again once your bridge is connected.');
      return done;
    } catch (error) {
      failed('That could not be set')(error);
      return false;
    }
  };

  let url = '';
  let token = '';

  return {
    personasOnly: !deps.plainConversation,
    get state() {
      return state;
    },
    get agents() {
      return agents;
    },
    get agentList() {
      return agentList;
    },
    get chat() {
      return chat;
    },

    connect(address, pairingToken) {
      if (disposed) return;
      wanted = true;
      url = socketUrl(address);
      token = pairingToken;
      // While connected, the transport says itself that the link drops, and what hangs on it goes then.
      if (!connected()) setStatus('connecting');
      void ready.then(() => {
        if (wanted && !disposed && hosts) primary.connect(url, token);
      });
    },

    disconnect() {
      wanted = false;
      waiting = [];
      primary.disconnect();
      // The transport says nothing when it was off already, as while the page is still getting ready.
      if (state !== 'off') lost('off');
    },

    sendRequest(text, context = {}) {
      const trimmed = text.trim().slice(0, MAX_REQUEST_CHARS);
      if (!trimmed || !wanted || disposed) return false;
      const [picture, ...more] = context.pictures ?? [];
      const player = context.player ?? actingPlayer();
      const request: PlayerMessage = {
        text: trimmed,
        peer_id: peerOfSide(player, store.localPeerId),
        player,
        at_ms: Date.now(),
        source: context.source ?? 'typed',
        ...(context.to !== undefined ? { to: context.to } : {}),
        // Stamped here, where the page's own player sends it, and nowhere else.
        ...(player === 'mine' && ownWords() ? { own: true as const } : {}),
        ...(context.pointing_at !== undefined ? { pointing_at: context.pointing_at } : {}),
        ...(context.head ? { head: context.head } : {}),
        ...(picture ? { picture } : {}),
        ...(more.length ? { more_pictures: more } : {}),
      };
      const current = live();
      if (current) current.request(request);
      else if (waiting.length >= MAX_WAITING_REQUESTS) return false;
      else waiting.push(request);
      return true;
    },

    sendWake(text, { rules, convo, to, player }) {
      const trimmed = text.trim().slice(0, MAX_REQUEST_CHARS);
      const current = live();
      if (!trimmed || !current) return false;
      current.mcp.hub.wake({
        text: trimmed,
        rules,
        peer_id: peerOfSide(player ?? 'mine', store.localPeerId),
        ...(player !== undefined ? { player } : {}),
        at_ms: Date.now(),
        ...(convo !== undefined ? { convo } : {}),
        ...(to !== undefined ? { to } : {}),
      });
      return true;
    },

    get canListen() {
      return live()?.speech.canListen ?? false;
    },
    listen(onText, stt) {
      const current = live();
      if (stt === undefined) return current?.speech.listen(onText) ?? null;
      const manifest = current?.federated.manifest;
      const chosen = manifest ? sttPrefsOf(manifest, prefs, stt) : null;
      return chosen ? (current!.speech.listen(onText, chosen) ?? null) : null;
    },
    get canSendPictures() {
      return connected();
    },
    get canSendSeveralPictures() {
      return connected();
    },
    get canFetchLinks() {
      return live()?.links.canFetchLinks ?? false;
    },
    fetchLink(address, allowLocal) {
      const current = live();
      return current ? current.links.fetchLink(address, allowLocal) : Promise.resolve({ ok: false, error: 'Bridge disconnected.' });
    },
    openLinkExternal: (address) => live()?.links.openLinkExternal(address) ?? false,
    get ideas() {
      return live()?.ideas ?? null;
    },

    get video() {
      return hosts?.video.state ?? EMPTY_VIDEO;
    },
    // Not `live()`: what was watched is asked for again as soon as the screens are listed, before the agent is taken up.
    startVideo: (sourceId) => hosts?.video.start(sourceId) ?? false,
    stopVideo: (sourceId) => hosts?.video.stop(sourceId),
    videoPointer: (sourceId, input) => live()?.video.pointer(sourceId, input) ?? false,
    videoKeyboard: (sourceId, input) => live()?.video.keyboard(sourceId, input) ?? false,

    get hostedAgent() {
      return live()?.acp.hostedAgent ?? null;
    },
    get providers() {
      return live()?.acp.providers ?? { active: null, providers: [] };
    },
    get sessions() {
      return live()?.acp.sessions ?? null;
    },
    get agentChange() {
      return live()?.agentUi.agentChange ?? null;
    },
    openSession: (id) =>
      sendUnlessGone((acp) => (id?.startsWith(PERSONA_CHOICE) ? acp.frontConvo(id.slice(PERSONA_CHOICE.length)) : acp.openSession(id))),
    frontConvo: (key) => sendUnlessGone((acp) => acp.frontConvo(key)),
    archiveSession: (id, archived) => sendUnlessGone((acp) => acp.archiveSession(id, archived)),
    get canControlConvo() {
      return live()?.acp.canControlConvo ?? false;
    },
    interrupt: (key) => live()?.interrupt(key),
    cancelAgent() {
      live()?.speech.stopSpeaking();
      return sendUnlessGone((acp) => acp.cancelAgent());
    },
    restartAgent: () => sendUnlessGone((acp) => acp.restartAgent()),
    stopConvo(key) {
      live()?.speech.stopSpeaking();
      return sendUnlessGone((acp) => acp.stopConvo(key));
    },
    resumeConvo: (key, fallbackRestart) => sendUnlessGone((acp) => acp.resumeConvo(key, fallbackRestart)),
    selectProvider: (id) => sendUnlessGone((acp) => acp.selectProvider(id)),
    putAway: (key) => live()?.mcp.hub.putAway(key),
    setAgentConfig: (kind, value) => sendUnlessGone((acp) => acp.setAgentConfig(kind, value)),
    answerPermission: (id, optionId) => sendUnlessGone((acp) => acp.answerPermission(id, optionId)),
    setPermissionMode: (wish) => sendUnlessGone((acp) => acp.setPermissionMode(wish)),

    sendUiInput: (input) => live()?.agentUi.sendUiInput(input) ?? false,
    resolveChange: (action) => live()?.agentUi.resolveChange(action) ?? false,
    sendPersona: (message) => live()?.personas?.sendPersona(message) ?? false,
    // This bridge runs no scripts of its own, so it never asks.
    mayMove: (caller, target) => live()?.mayMove(caller, target) ?? false,

    speechPrefs: {
      get: () => ({ stt: prefs.stt, tts: prefs.tts }),
      setWord(kind, field, value) {
        savePrefs((before) => {
          const chosen = before[kind];
          if (!chosen) return before;
          const next: Record<string, unknown> = { ...chosen };
          if (value.trim() === '') delete next[field];
          else next[field] = value.trim();
          return { ...before, [kind]: next } as MinimalBridgePrefs;
        });
      },
    },
    get hasSettings() {
      return connected();
    },
    get bridgeConfig() {
      return bridgeConfig();
    },
    setBridgeSetting,
    get settingNote() {
      const current = live();
      return current ? [current.video.note, current.acp.waitingNote].filter(Boolean).join(' ') : '';
    },
    // Here a voice is a persona's or the player's usual one (docs/AGENT-LAYERS.md): there is none per puppet to pick.
    voices: NO_VOICE_LINK,
    get voiceTemplates() {
      return live()?.voiceTemplates;
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      wanted = false;
      waiting = [];
      if (state !== 'off') lost('off');
      unsubscribe();
      if (typeof window !== 'undefined') window.removeEventListener('pagehide', onPageHide);
      offState();
      offFrame();
      offFederation();
      offManifest();
      for (const { off } of remotes.values()) off();
      remotes.clear();
      const closing = hosts?.dispose() ?? Promise.resolve();
      hosts = null;
      federation.dispose();
      primary.dispose();
      void closing.then(() => storage?.close()).catch((error: unknown) => console.warn('[vr-lobby] not all was closed', error));
    },
  };
}
