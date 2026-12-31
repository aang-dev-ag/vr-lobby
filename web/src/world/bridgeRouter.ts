/**
 * Which bridge the page talks to. The legacy bridge (world/agentLink.ts) is used as ever; for a Minimal
 * Bridge's address the client of src/minimalBridge/ is loaded, and only then: it is not in the main
 * bundle. Which one it is shows at `connect`, so what the page gets is one `AgentLink` in front of both.
 */
import { NO_VOICE_LINK } from './voices/voiceLink.ts';
import { createAgentLink, type AgentLink, type AgentLinkOptions, type AgentLinkState, type RequestContext } from './agentLink.ts';
import { actingPlayer } from '../ui/guest.ts';

export type LoadMinimalBridge = () => Promise<{ createMinimalAgentLink: (opts: AgentLinkOptions) => AgentLink }>;

const loadAdapter: LoadMinimalBridge = () => import('../minimalBridge/adapter.ts');

const MAX_WAITING_REQUESTS = 10;

export function isMinimalBridgeUrl(url: string): boolean {
  try {
    const parsed = new URL(url.trim());
    return parsed.pathname.includes('/minimal/v1') || parsed.searchParams.get('bridge') === 'minimal';
  } catch {
    return false;
  }
}

export function createBridgeLink(opts: AgentLinkOptions, load: LoadMinimalBridge = loadAdapter): AgentLink {
  let disposed = false;
  /** The link in use; null while the Minimal Bridge's client is being loaded or could not be. */
  let active: AgentLink | null = null;
  let minimal: AgentLink | null = null;
  let loading: ReturnType<LoadMinimalBridge> | null = null;
  /** What `connect` asked for while loading. */
  let target: { url: string; token: string } | null = null;
  let waiting: Array<{ text: string; context: RequestContext | undefined }> = [];
  /** The state while neither link speaks for itself. */
  let own: AgentLinkState = 'off';

  /** A link that is not in use any more must not tell the page that the bridge is off. */
  const gated = (is: () => boolean): AgentLinkOptions => ({
    ...opts,
    onStatus: (state, agents) => {
      if (is()) opts.onStatus(state, agents);
    },
  });
  const legacy: AgentLink = createAgentLink(gated(() => active === legacy));
  active = legacy;

  const tell = (state: AgentLinkState): void => {
    own = state;
    opts.onStatus(state, 0);
  };

  const connectMinimal = (): void => {
    if (!minimal || !target) return;
    active = minimal;
    minimal.connect(target.url, target.token);
    const requests = waiting;
    waiting = [];
    for (const { text, context } of requests) minimal.sendRequest(text, context);
  };

  const useMinimal = (url: string, token: string): void => {
    target = { url, token };
    if (minimal) return connectMinimal();
    const before = active;
    active = null;
    if (before && before.state !== 'off') before.disconnect();
    tell('connecting');
    loading ??= load();
    loading.then(
      (module) => {
        // Disposed, turned off or connected to the legacy bridge meanwhile.
        if (disposed || minimal) return;
        minimal = module.createMinimalAgentLink(gated(() => active === minimal));
        if (target) connectMinimal();
      },
      (error: unknown) => {
        console.warn('[vr-lobby] the Minimal Bridge client could not be loaded', error);
        loading = null;
        if (disposed || !target) return;
        waiting = [];
        tell('unreachable');
      },
    );
  };

  const useLegacy = (url: string, token: string): void => {
    target = null;
    waiting = [];
    const before = active;
    active = legacy;
    if (before && before !== legacy && before.state !== 'off') before.disconnect();
    legacy.connect(url, token);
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
      return (active ?? minimal ?? legacy).chat;
    },
    connect(url, token) {
      if (disposed) return;
      if (isMinimalBridgeUrl(url)) useMinimal(url, token);
      else useLegacy(url, token);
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
      return (active ?? legacy).video;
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
    desktopConvo: (key) => active?.desktopConvo(key) ?? false,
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
    setAutoApprove: (wish) => active?.setAutoApprove(wish) ?? false,

    sendUiInput: (input) => active?.sendUiInput(input) ?? false,
    resolveChange: (action) => active?.resolveChange(action) ?? false,
    sendPersona: (frame) => active?.sendPersona(frame) ?? false,
    answerScript: (answer) => active?.answerScript(answer) ?? false,
    mayMove: (caller, target) => active?.mayMove?.(caller, target) ?? true,

    get hasSettings() {
      return active?.hasSettings ?? false;
    },
    get bridgeConfig() {
      return active?.bridgeConfig ?? null;
    },
    setBridgeSetting: (key, value) => active?.setBridgeSetting(key, value) ?? false,
    reloadBridge: () => active?.reloadBridge() ?? false,
    get voices() {
      return active?.voices ?? NO_VOICE_LINK;
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      target = null;
      waiting = [];
      // The one in use says that it is off, as it always did; the other goes quietly.
      const current = active;
      if (current) current.dispose();
      else if (own !== 'off') tell('off');
      active = null;
      for (const other of [legacy, minimal]) if (other && other !== current) other.dispose();
    },
  };
  return link;
}
