/**
 * The page's link to the player's bridge. The client is src/minimalBridge/, which is loaded at the
 * first `connect` and only then: it is not in the main bundle. Until it is there, this stands in for it.
 */
import { NO_VOICE_LINK } from './voices/voiceLink.ts';
import type { AgentLink, AgentLinkOptions, AgentLinkState, RequestContext } from './agentLink.ts';
import type { BridgeVideoState } from './bridgeVideo.ts';
import { actingPlayer } from '../ui/guest.ts';

export type LoadMinimalBridge = () => Promise<{ createMinimalAgentLink: (opts: AgentLinkOptions) => AgentLink }>;

const loadAdapter: LoadMinimalBridge = () => import('../minimalBridge/adapter.ts');

const MAX_WAITING_REQUESTS = 10;
const NO_VIDEO: BridgeVideoState = { sources: [], wanted: [], pictures: [] };

export function createBridgeLink(opts: AgentLinkOptions, load: LoadMinimalBridge = loadAdapter): AgentLink {
  let disposed = false;
  /** The client; null while it is being loaded or could not be. */
  let active: AgentLink | null = null;
  let loading: ReturnType<LoadMinimalBridge> | null = null;
  /** What `connect` asked for while loading. */
  let target: { url: string; token: string } | null = null;
  let waiting: Array<{ text: string; context: RequestContext | undefined }> = [];
  /** The state while the client does not speak for itself. */
  let own: AgentLinkState = 'off';

  const tell = (state: AgentLinkState): void => {
    own = state;
    opts.onStatus(state, 0);
  };

  const connectActive = (): void => {
    if (!active || !target) return;
    active.connect(target.url, target.token);
    const requests = waiting;
    waiting = [];
    for (const { text, context } of requests) active.sendRequest(text, context);
  };

  const connect = (url: string, token: string): void => {
    target = { url, token };
    if (active) return connectActive();
    tell('connecting');
    loading ??= load();
    loading.then(
      (module) => {
        if (disposed || active) return;
        active = module.createMinimalAgentLink(opts);
        // Turned off meanwhile: the client is there for the next `connect`.
        if (target) connectActive();
      },
      (error: unknown) => {
        console.warn('[vr-lobby] the bridge client could not be loaded', error);
        loading = null;
        if (disposed || !target) return;
        waiting = [];
        tell('unreachable');
      },
    );
  };

  const link: AgentLink = {
    get state() {
      return active?.state ?? own;
    },
    get agents() {
      return active?.agents ?? 0;
    },
    get agentList() {
      return active?.agentList ?? [];
    },
    get personasOnly() {
      return active?.personasOnly ?? false;
    },
    get chat() {
      return active?.chat ?? [];
    },
    connect(url, token) {
      if (!disposed) connect(url, token);
    },
    disconnect() {
      target = null;
      waiting = [];
      if (active) active.disconnect();
      else if (own !== 'off') tell('off');
    },
    sendRequest(text, context) {
      if (active) return active.sendRequest(text, context);
      if (!target || own !== 'connecting' || !text.trim() || waiting.length >= MAX_WAITING_REQUESTS) return false;
      // Stamped now: by the time it is sent, nobody is acting.
      waiting.push({ text, context: { ...context, player: context?.player ?? actingPlayer() } });
      return true;
    },
    sendWake: (text, wake) => active?.sendWake(text, wake) ?? false,

    get canListen() {
      return active?.canListen ?? false;
    },
    listen: (onText, stt) => active?.listen(onText, stt) ?? null,
    get canSendPictures() {
      return active?.canSendPictures ?? false;
    },
    get canSendSeveralPictures() {
      return active?.canSendSeveralPictures ?? false;
    },
    get canFetchLinks() {
      return active?.canFetchLinks ?? false;
    },
    fetchLink: (url, allowLocal) => active?.fetchLink(url, allowLocal) ?? Promise.resolve({ ok: false, error: 'Bridge disconnected.' }),
    openLinkExternal: (url) => active?.openLinkExternal(url) ?? false,
    get ideas() {
      return active?.ideas ?? null;
    },

    get video() {
      return active?.video ?? NO_VIDEO;
    },
    startVideo: (sourceId) => active?.startVideo(sourceId) ?? false,
    stopVideo: (sourceId) => active?.stopVideo(sourceId),
    videoPointer: (sourceId, input) => active?.videoPointer(sourceId, input) ?? false,
    videoKeyboard: (sourceId, input) => active?.videoKeyboard(sourceId, input) ?? false,

    get hostedAgent() {
      return active?.hostedAgent ?? null;
    },
    get providers() {
      return active?.providers ?? { active: null, providers: [] };
    },
    get sessions() {
      return active?.sessions ?? null;
    },
    get agentChange() {
      return active?.agentChange ?? null;
    },
    openSession: (id) => active?.openSession(id) ?? false,
    frontConvo: (key) => active?.frontConvo(key) ?? false,
    archiveSession: (id, archived) => active?.archiveSession(id, archived) ?? false,
    get canControlConvo() {
      return active?.canControlConvo ?? false;
    },
    cancelAgent: () => active?.cancelAgent() ?? false,
    interrupt: (key) => active?.interrupt(key),
    restartAgent: () => active?.restartAgent() ?? false,
    stopConvo: (key) => active?.stopConvo(key) ?? false,
    resumeConvo: (key, fallbackRestart) => active?.resumeConvo(key, fallbackRestart) ?? false,
    selectProvider: (id) => active?.selectProvider(id) ?? false,
    setAgentConfig: (kind, value) => active?.setAgentConfig(kind, value) ?? false,
    answerPermission: (id, optionId) => active?.answerPermission(id, optionId) ?? false,
    setPermissionMode: (wish) => active?.setPermissionMode(wish) ?? false,

    sendUiInput: (input) => active?.sendUiInput(input) ?? false,
    resolveChange: (action) => active?.resolveChange(action) ?? false,
    sendPersona: (frame) => active?.sendPersona(frame) ?? false,
    mayMove: (caller, target) => active?.mayMove?.(caller, target) ?? true,

    get hasSettings() {
      return active?.hasSettings ?? false;
    },
    get bridgeConfig() {
      return active?.bridgeConfig ?? null;
    },
    setBridgeSetting: (key, value) => active?.setBridgeSetting(key, value) ?? false,
    get settingNote() {
      return active?.settingNote ?? '';
    },
    // Without it the words of the speech services (language, model, voice) could not be set.
    get speechPrefs() {
      return active?.speechPrefs;
    },
    get voices() {
      return active?.voices ?? NO_VOICE_LINK;
    },
    get voiceTemplates() {
      return active?.voiceTemplates;
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      target = null;
      waiting = [];
      if (active) active.dispose();
      else if (own !== 'off') tell('off');
      active = null;
    },
  };
  return link;
}
