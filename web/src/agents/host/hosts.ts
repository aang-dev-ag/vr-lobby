/**
 * Everything the bridge leaves to the page, put together from its parts: the
 * MCP server, the hosted agent, its panel, speech, links, personas and video. adapter.ts runs them over
 * the connection and shows them to the page as an `AgentLink`.
 */
import type { AgentInfo, AgentRef, ChatMessage } from '../agentChat.ts';
import { HOSTED_AGENT_ID } from '../agentChat.ts';
import type { AgentLinkOptions, PageBoot, PageOps, PlayerRequest, IdeasSource } from '../agentLink.ts';
import type { OpCaller } from '../body/agentBodies.ts';
import { createSettingsTools, isSettingsTool } from '../../persona/host/assistant/settingsTools.ts';
import type { AgentSettings } from '../../settings/agentAccess.ts';
import { assistantPick, keepPick, offeredPick } from '../../persona/host/assistant/runsOn.ts';
import { createSummoner } from '../../persona/host/assistant/summon.ts';
import { ASSISTANT_INSTRUCTIONS, assistantPersona } from '../../persona/host/assistant/template.ts';
import type { MinimalAcpHost } from './acp/hostContract.ts';
import { createAcpHost } from './acp/slots.ts';
import { createAgentSetup } from './acp/inspect.ts';
import { provideAgentSetup } from '../../persona/agentSetup.ts';
import { handedOverNote, wakeContextNote } from './acp/prompts.ts';
import { createAgentUiHost, type AgentUiPanels } from '../../agentUi/host/runtime.ts';
import type { FederationManager, LinkReaderHost, McpSession, McpToolResult, MinimalBridgePrefs, MinimalStorage, MinimalTransport, SpeechHost } from '../../minimalBridge/contracts.ts';
import { createAgentVoices } from '../../persona/host/agentVoices.ts';
import { createFederatedTransport, type FederatedTransport } from '../../minimalBridge/federatedTransport.ts';
import { forgetConvos } from './forget.ts';
import { createIdeasRepo } from '../../minimalBridge/ideasRepo.ts';
import { createLinkReaderHost } from '../../minimalBridge/linkReader.ts';
import { createLobbyCommands, type RunCommand } from './lobbyCommands.ts';
import { createDebugRecorder, createDebugTool } from './mcp/toolsDebug.ts';
import { createRoomMcp, type RoomMcp } from './mcp/roomMcp.ts';
import { aboutMemory, createMemoryTools, isMemoryTool } from './mcp/toolsMemory.ts';
import { aboutWakes, createWakeTools, isWakeTool } from './mcp/toolsWakes.ts';
import type { FiredWake } from './mcp/wakes.ts';
import type { PlayerMessage, Wake } from './mcp/sessions.ts';
import { pictureOwner } from './mcp/tools.ts';
import { createReplyVoice } from './replyVoice.ts';
import { createPersonaTalk } from './personaTalk.ts';
import { openTalkStore } from './talkStore.ts';
import { createPersonaTools } from './mcp/toolsPersonas.ts';
import { createPhotoShare } from './photoShare.ts';
import { moverOf, type Mover, type MoveTarget } from './moveGate.ts';
import type { PageOpsRunner } from './pageOps.ts';
import { debugEvent } from '../../diag/debugLog.ts';
import { createEndpointServers } from '../../minimalBridge/endpointServers.ts';
import { createOfferCatalog } from '../../persona/host/offerCatalog.ts';
import { createPersonaLender, createPersonaStage, offerId, personaOffers } from '../../persona/host/personaStage.ts';
import { createPersonaHost, hasRoomTool, type MinimalPersonaHost } from '../../persona/host/personas.ts';
import { MAX_FILE_BYTES } from '../../fileShare/messages.ts';
import { readBlob } from '../../games/folder/bridgeFiles.ts';
import { fromBase64 } from '../../shared/bytes.ts';
import { createSpeechDsp, type SpeechDsp } from '../../speech/dsp.ts';
import { createSpeechHost } from '../../speech/sttClient.ts';
import { createVoiceTemplates } from '../../speech/voiceTemplates.ts';
import type { VoiceTemplateAccess } from '../voices/templateLink.ts';
import { createMinimalVideoHost, type MinimalVideoAdapter } from '../../minimalBridge/videoAdapter.ts';
import { createHttpMcpClient } from '../../minimalBridge/mcpClient.ts';
import { updatePrefs } from '../../minimalBridge/storage.ts';
import { createThreadLink } from './mcp/guests.ts';
import { aboutThreads, createThreadTools, isThreadTool } from './t3/tools.ts';
import { createThreadWatcher, t3Endpoint } from './t3/watcher.ts';
import { createProactiveWakeHub, type ProactiveWakeHub } from './wakeHub.ts';
import { actingPlayer } from '../../ui/guest.ts';
import { aboutOwner } from './acp/prompts.ts';
import { lineOf } from './mcp/sessions.ts';

export interface HostsOptions {
  page: AgentLinkOptions;
  ops: PageOpsRunner;
  primary: MinimalTransport;
  federation: FederationManager;
  /** The transport of a bridge by its id in the federation. */
  transportOf: (bridge: string) => MinimalTransport | null;
  storage: MinimalStorage;
  /** The preferences as last stored. */
  prefs: () => MinimalBridgePrefs;
  /** The page's config map, for the player's agents to read and change. */
  settings?: AgentSettings | undefined;
  onAgents: (agents: AgentInfo[]) => void;
  onChat: (chat: readonly ChatMessage[]) => void;
  /** The hosted agent, its conversations or the agents to choose from changed. */
  onHostedChange: () => void;
  onLinkDsp?: SpeechDsp;
  /**
   * For tests of the conversation machinery: keep a conversation that is no persona's. A player only ever
   * meets instances of personas, so the app does not set it.
   */
  plainConversation?: boolean;
}

export interface Hosts {
  /** All bridges as one. */
  federated: FederatedTransport;
  mcp: RoomMcp;
  acp: MinimalAcpHost;
  agentUi: AgentUiPanels;
  speech: SpeechHost;
  voiceTemplates: VoiceTemplateAccess;
  links: LinkReaderHost;
  ideas: IdeasSource;
  /** Null for a page without personas. */
  personas: MinimalPersonaHost | null;
  video: MinimalVideoAdapter;
  wakeHub: ProactiveWakeHub;
  /** What the player typed or said: a command for the lobby, or on to the agent it is for. */
  request(request: PlayerMessage): void;
  /**
   * A player slapped a puppet (`key`: its conversation, or else its agent): it falls silent, and the turn of one
   * the page hosts is stopped, which then goes on with what was asked of it meanwhile. A T3 Code thread is never
   * stopped: its puppet is only silenced.
   */
  interrupt(key: string): void;
  /** Whether a rule script of `caller`'s may move another agent's body now; a false answer asks the player. */
  mayMove(caller: OpCaller, target: MoveTarget): boolean;
  /** Re-probes configured voice sources and opted-in MCP endpoints. */
  refreshOffers(): Promise<void>;
  chat(): readonly ChatMessage[];
  /** The bridge is gone: what was shown of it goes. */
  gone(): void;
  dispose(): Promise<void>;
}

const CONVO_KEY = /^c\d{1,9}$/;

/** The words alone: "Ready!" says what "ready." said. */
const wordsOf = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** So much of an answer's words said already, and it is the same again. */
const REPEATS = 0.6;

/** Whether an answer says only what its agent said for itself in the turn, in the same words or nearly. */
function repeats(answer: string, lines: readonly string[]): boolean {
  const words = new Set(wordsOf(answer).split(' '));
  const before = new Set(lines.flatMap((line) => line.split(' ')));
  // A number that was not said is news, however alike the rest is.
  if ([...words].some((word) => /\p{N}/u.test(word) && !before.has(word))) return false;
  return [...words].filter((word) => before.has(word)).length >= words.size * REPEATS;
}

const warn = (what: string) => (error: unknown): void => console.warn(`[vr-lobby] ${what}`, error);

const VOICES_MUTED = 'Not heard: persona voices are muted. Turn on Hear personas speak on the wrist menu.';

const randomBootId = (): string => `boot-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

function refreshDetail(boot: PageBoot, prevBuild?: string): string {
  const action = boot.kind === 'live_update' ? 'The page applied a live update' : 'The page reloaded';
  if (prevBuild && boot.build && prevBuild !== boot.build) return `${action} (build ${prevBuild} -> ${boot.build}).`;
  return boot.build ? `${action} (build ${boot.build}).` : `${action}.`;
}

export async function createHosts(options: HostsOptions): Promise<Hosts> {
  const { page, ops, primary, storage, prefs } = options;
  const pageBoot: PageBoot = page.pageBoot ?? { id: randomBootId(), kind: 'reload' };
  const dsp = options.onLinkDsp ?? createSpeechDsp();
  const federated = createFederatedTransport(options.federation);
  /** What the agent of a conversation said for itself in its turn, as `wordsOf` has it. */
  const said = new Map<string, string[]>();
  /** Conversations whose turn is the greeting: it says once that it is there. */
  const greeting = new Set<string>();
  let personas: MinimalPersonaHost | null = null;
  let acp: MinimalAcpHost | null = null;
  let wakeHub: ProactiveWakeHub | null = null;
  let stoodOnBoot: Set<string> | null = null;
  let front: string | null = null;
  let command: RunCommand = () => null;
  const recorder = createDebugRecorder();

  const deliverScheduledWake = ({ wake, overdueMs }: FiredWake): void => {
    wakeHub?.fire(wake.convo, {
      source: 'schedule',
      name: wake.name,
      text: wake.text,
      ...(overdueMs !== undefined ? { overdueMs } : {}),
    });
  };

  const deliverPageRefreshHooks = (convo: string): void => {
    if (!acp?.sessions?.open.some((o) => o.key === convo)) return;
    const fired = mcp.wakes.fireEvent('page_refresh', convo);
    if (fired.length === 0) return;
    const prevBuild = fired.map((w) => w.build).find((b) => b !== undefined && b !== pageBoot.build) ?? fired.find((w) => w.build !== undefined)?.build;
    const name = fired.length > 1 ? `${fired.length}-page_refresh-hooks` : fired[0]!.name;
    const text = fired.length > 1 ? fired.map((w) => `${w.name}: ${w.text}`).join('\n') : fired[0]!.text;
    wakeHub?.fire(convo, { source: 'hook', event: 'page_refresh', name, text, detail: refreshDetail(pageBoot, prevBuild) });
  };

  const t3 = createHttpMcpClient(federated);
  const threads = createThreadWatcher({
    endpoint: () => t3Endpoint(federated.manifest),
    open: (endpoint) => t3.connect(endpoint),
    stored: prefs().thread_watches ?? [],
    save: (watches) => updatePrefs(storage, (before) => ({ ...before, thread_watches: watches })),
    wake: (convo, text) => wakeHub?.fire(convo, { source: 'external', name: 't3-code', text }) ?? false,
    onError: warn('the T3 Code threads could not be looked at'),
  });

  /** A tag is made by the page for one process, whichever bridge runs it. */
  const convoOf = (session: McpSession): string | null => (session.tag !== undefined ? (acp?.convoOfMcpTag(session.tag) ?? null) : null);

  /** What each speaker was last told of its voice: said once, and again only after it was heard or the reason changed. */
  const voiceTold = new Map<string, string>();
  /**
   * A line that the player did not hear leaves a line in its conversation saying why (null: it was heard), so
   * that a voice which is muted, not chosen or broken does not look like an agent that says nothing.
   */
  const voiceNote = (why: string | null, about: { agent?: AgentRef; convo?: string }): void => {
    const key = about.convo ?? about.agent?.id ?? '';
    if (why === null) return void voiceTold.delete(key);
    if (voiceTold.get(key) === why) return;
    voiceTold.set(key, why);
    mcp.hub.chat.add({ from: 'player', event: 'Lobby', text: why, ...(about.agent ? { agent: about.agent } : {}), ...(about.convo !== undefined ? { convo: about.convo } : {}) });
  };

  const play = async (args: Parameters<Parameters<typeof createSpeechHost>[0]['play']>[0]) => {
    const speak = page.asyncOps?.['speak'];
    if (!speak) return { seconds: 0, from: 'nowhere' as const, waiting: 0 };
    const agent = args.agent;
    try {
      const played = (await speak({ ...args, ...(agent ? { by: agent.id } : {}) })) as PageOps['speak']['result'];
      voiceNote('muted' in played ? VOICES_MUTED : null, args);
      return played;
    } catch (error) {
      voiceNote(`Not heard: ${error instanceof Error ? error.message : String(error)}.`.slice(0, 300), args);
      throw error;
    }
  };

  // Voice engines and other servers that run only while they are used; the catalog's looking starts none.
  const servers = createEndpointServers(federated, {
    onStarted: (id, ms) => {
      debugEvent('server.started', { id, ms });
      void catalog.refresh({ voices: true, mcp: false });
    },
  });
  const speech = createSpeechHost({ transport: servers.transport, prefs, play, dsp, unspoken: voiceNote });
  const catalog = createOfferCatalog({
    transport: federated,
    storage,
    prefs,
    onChange: () => personas?.refresh(),
  });

  const voices = createAgentVoices({ speech, catalog, prefs, personas: () => personas, unspoken: voiceNote, ...(page.onSaying ? { saying: page.onSaying } : {}) });
  const aloud = voices.aloud;
  const replies = createReplyVoice({
    begin: (agent, convo) => voices.beginStream(agent, convo),
    // A greeting is said once, and what personas tell each other is heard alone: whether the answer is to be heard shows at its end.
    atOnce: (convo) => !greeting.has(convo) && !talk.talkedIn(convo) && !talk.asked(convo),
  });
  /** An agent said something for itself: its answer does not say that again. */
  const spoke = (convo: string, text: string): void => {
    replies.leave(convo);
    said.set(convo, [...(said.get(convo) ?? []), wordsOf(text)]);
  };

  /**
   * Whether it is a conversation the page hosts, which can be woken by a thread. Asked of the agent host, which
   * knows a conversation before the persona host does.
   */
  const mayWatch = (convo: string | null): boolean => convo !== null && acp?.instanceOf(convo) != null;

  const mover = (caller: OpCaller): Mover | null => moverOf(caller, (convo) => acp?.instanceOf(convo) ?? null, mcp.hub.agents());

  const mcp = await createRoomMcp({
    storage,
    wakeBoot: { id: pageBoot.id, ...(pageBoot.build !== undefined ? { build: pageBoot.build } : {}) },
    friendBehaviors: page.friendBehaviors,
    gamesFolder: page.gamesFolder,
    page: ops,
    send: (bridge, frame) => void options.transportOf(bridge)?.send(frame),
    hosted: (session) => {
      const convo = convoOf(session);
      if (convo === null) return null;
      const name = acp?.agentOf(convo)?.name;
      return { convo, ...(name !== undefined ? { name } : {}) };
    },
    // The puppets of T3 Code threads, kept across a reload.
    guests: {
      stored: prefs().thread_guests ?? [],
      save: (guests) => void updatePrefs(storage, (before) => ({ ...before, thread_guests: guests })).catch(warn('the guests were not saved')),
      link: createThreadLink({ endpoint: () => t3Endpoint(federated.manifest), open: (endpoint) => t3.connect(endpoint) }),
    },
    // The names agents gave themselves, for the sessions that outlive the page.
    names: {
      stored: prefs().agent_names ?? [],
      save: (names) => void updatePrefs(storage, (before) => ({ ...before, agent_names: names })).catch(warn('the names of the agents were not saved')),
    },
    // With no agent of the page's own, requests wait for one that connects by itself.
    control: () => (acp && acp.hostedAgent !== null ? { ask, handOver: (request, from, line) => ask(request, undefined, { from, line }) } : null),
    allows: (session, tool) => {
      const convo = convoOf(session);
      const persona = convo === null ? null : (personas?.of(convo)?.persona ?? null);
      return persona === null || tool.includes('__') || isMemoryTool(tool) || isWakeTool(tool) || isThreadTool(tool) || isSettingsTool(tool) || hasRoomTool(persona.room_tools, tool);
    },
    // A file is on the computer of the agent that names it.
    readFile: async (session, path) => {
      const bridge = options.transportOf(session.bridge);
      if (!bridge?.manifest?.features.file_read) {
        throw Object.assign(new Error('this bridge does not read files'), { code: 'disabled' });
      }
      const file = await bridge.request<'fs.read'>({ type: 'fs.read', path });
      if (!file.ok) throw Object.assign(new Error(file.error ?? 'that file cannot be read'), { code: 'not_found' });
      return fromBase64(file.body_b64 ?? '');
    },
    readLarge: (session, path) => readBlob(options.transportOf(session.bridge), path, MAX_FILE_BYTES),
    aloud: (text, caller) => aloud(text, { id: caller.id, name: caller.name }, caller.convo),
    voice: (caller, name) => voices.choose(caller, name),
    mayMove: async (caller, target) => {
      const who = mover({ by: caller.id, ...(caller.convo !== undefined ? { convo: caller.convo } : {}) });
      return who !== null && personas !== null && (await personas.moves.wait(who, target));
    },
    sharePhoto: (from, to, photo) => photos.send(from, to, photo),
    spoke,
    onAgents: (agents) => {
      recorder.agents(agents);
      options.onAgents(agents);
    },
    onChatMessage: () => options.onChat(mcp.hub.chat.history()),
    onChatHistory: options.onChat,
    onError: warn('the lobby could not keep something'),
  });
  const chat = mcp.hub.chat;
  // All of it is read late: the agent host and the wakes are made below.
  const photos = createPhotoShare({ acp: () => hosted, pictures: () => mcp.pictures, wakes: () => activeWakeHub, page: ops });

  const talks = await openTalkStore(storage, warn('a conversation between personas could not be kept'));
  const talk = createPersonaTalk({
    acp: () => hosted,
    chat,
    page: ops,
    talks,
    aloud,
    heardFriend: (convo) => {
      personas?.setTurnBy(convo, 'friend');
      photos.turn(convo, 'friend');
    },
    spoke,
  });

  // Those of before are found in the personas' menus again.
  for (const past of talks.list()) void ops.run('talk_show', { ...past, turn: null, past: true }).catch(() => undefined);

  const hostedRef = (convo: string): AgentRef => acp?.agentOf(convo) ?? { id: HOSTED_AGENT_ID, name: 'Persona' };

  /**
   * A request, or a wake of a rule set, for the agent the page hosts. `handed`: the player said it to the
   * puppet of another agent, which did not take it, and its line is in the conversation already.
   */
  function ask(request: PlayerMessage, wake?: Wake, handed?: { from: AgentRef; line: number }): void {
    const key = wake?.convo ?? acp?.sessions?.front ?? undefined;
    const pictures = [request.picture, ...(request.more_pictures ?? [])].filter((p) => p !== undefined);
    const line = handed?.line ?? chat.add({
      from: 'player',
      text: lineOf(request),
      ...(key !== undefined ? { agent: hostedRef(key), convo: key } : {}),
      ...(request.source === 'voice' ? { spoken: true as const } : {}),
      ...(pictures.length ? { picture: true as const } : {}),
      ...(wake ? { rules: wake.rules } : {}),
    });
    const notes: string[] = [];
    if (request.pointing_at !== undefined && /^[\w-]{1,64}$/.test(request.pointing_at)) notes.push(`The player was pointing at the entity "${request.pointing_at}".`);
    if (request.source === 'voice') notes.push('This was written down from speech, so words may be misheard.');
    for (const picture of pictures) {
      const stored = key === undefined ? null : mcp.pictures.save(`convo:${key}`, { source: 'player', mime: picture.mime, data_b64: picture.data_b64 });
      if (stored) notes.push(`The player sent a picture of what they saw: it is "${stored.id}"; call picture_get to see it.`);
    }
    if (handed) notes.push(handedOverNote(handed.from));
    if (key !== undefined) talk.interrupt(key);
    const delivered = acp?.prompt(request.text, { notes, ...(request.player ? { player: request.player } : {}), ...(key !== undefined ? { convo: key } : {}), ...(wake ? { rules: wake.rules } : { said: true as const }) });
    if (!delivered) {
      chat.amend(line, (m: ChatMessage) => ({ ...m, undelivered: true }));
      if (key === undefined && !wake && !options.plainConversation) page.onSay('Nobody is in the room to hear you. Add a persona on the Personas tab of the wrist menu.');
    } else if (handed && key !== undefined) chat.amend(line, (m: ChatMessage) => ({ ...m, taken_by: hostedRef(key) }));
  }

  const about = (convo: string): string =>
    [aboutOwner(), aboutMemory(mcp.memory, convo), aboutWakes(mcp.wakes, convo), mayWatch(convo) ? aboutThreads(threads, convo) : ''].filter(Boolean).join('\n');
  acp = createAcpHost({
    transport: federated,
    mcpIngressFor: (source) => federated.mcpIngressFor(source),
    personasOnly: !options.plainConversation,
    about,
    onSuccessor(from, to, name, bring) {
      // Only what was said: the successor is told it, and does not take the old conversation up.
      const lines = bring.history ? chat.carry(from, to, hostedRef(to)) : [];
      mcp.memory.carry(from, to, name, bring.memory, lines.map((m) => ({ from: m.from, text: m.text })));
      if (bring.memory) {
        mcp.wakes.carry(from, to);
        threads.carry(from, to);
      } else {
        mcp.wakes.dropConvo(from);
        threads.unwatch(from);
      }
    },
    onCatalog: (source, discovered) => catalog.recordAgentOptions(source, discovered),
    onManifest: (listener) => federated.onManifest(listener),
    retired: (source) => federated.retired(source),
    storage,
    callbacks: {
      onSay: (text, agent, about) => {
        if (!about?.reply) return page.onSay(text, agent, about);
        const { stream, heard } = replies.take(about.convo);
        // The players hear what personas say to each other, and not what one tells about it.
        if (talk.talkedIn(about.convo)) {
          stream?.cancel();
          return;
        }
        if (stream) {
          page.onSay(text, agent, about);
          stream.finish();
          return;
        }
        const rest = text.slice(heard);
        if (heard > 0 && !wordsOf(rest)) return;
        const lines = said.get(about.convo) ?? [];
        // It has greeted already, or only repeats itself. What is new is said, however much it said before: it stands
        // in the conversation, and a line there that nobody hears looks like a voice that failed.
        if (lines.length > 0 && (greeting.has(about.convo) || repeats(rest, lines))) return;
        page.onSay(text, agent, about);
        if (agent) aloud(rest, agent, about.convo);
      },
      onHostedAgent: (agent) => {
        mcp.hub.setHosted(agent ? { id: HOSTED_AGENT_ID, name: agent.name, listening: agent.status === 'idle' && !agent.paused } : null);
        page.onHostedAgent?.(agent);
        options.onHostedChange();
      },
      onProviders: (providers) => {
        if (stoodOnBoot === null && providers.providers.length > 0 && acp) {
          stoodOnBoot = new Set(acp.putAway().filter((p) => p.live === true).map((p) => p.instance));
        }
        if (providers.active !== null) chat.switchBucket(providers.active);
        page.onProviders?.(providers);
        personas?.refresh();
        options.onHostedChange();
      },
      onSessions: (sessions) => {
        recorder.sessions(sessions);
        // Each one in the room has its own lines, whichever agent is in use (docs/AGENT-LAYERS.md).
        if (sessions) chat.keep(sessions.open.map((o) => o.key));
        if (sessions && sessions.open.length > 0) {
          mcp.wakes.start(deliverScheduledWake);
          threads.start();
          if (options.plainConversation) {
            for (const o of sessions.open) if (o.state !== 'starting' && o.state !== 'error') deliverPageRefreshHooks(o.key);
          }
        } else {
          mcp.wakes.stop();
          threads.stop();
        }
        const next = sessions?.front ?? null;
        if (next !== front) {
          front = next;
          chat.setFront(next ?? '');
          agentUi.front(next);
        }
        page.onSessions?.(sessions);
      },
      onTrace: (convo, pieces, reset) => page.onTrace?.(convo, pieces, reset),
      onAgentReply: (reply) => page.onAgentReply?.(reply),
    },
    onAnswer: (convo, { text, agent }) => chat.add({ from: 'agent', text, agent, convo }),
    stillOpen: (convo) => talk.stillOpen(convo),
    onReplyPiece: (convo, piece, agent, again) => replies.piece(convo, piece, agent, again),
    onTurn: (convo, phase, player) => {
      voices.unhush(convo);
      replies.drop(convo);
      if (phase === 'begin') {
        personas?.setTurnBy(convo, player);
        photos.turn(convo, player);
        talk.begin(convo, player);
        said.delete(convo);
        agentUi.beginTurn(convo);
      } else {
        greeting.delete(convo);
        personas?.setTurnBy(convo);
        photos.turn(convo);
        talk.end(convo);
        agentUi.endTurn(convo);
      }
    },
    onPast: (convo, lines) => {
      // What the lobby heard itself is here already.
      if (chat.has(convo)) return;
      for (const line of lines) chat.add({ from: line.from, text: line.text, convo, past: true, ...(line.from === 'agent' ? { agent: hostedRef(convo) } : {}) });
    },
  });
  const hosted = acp;
  // What the persona windows show of it (persona/view/inspect.ts).
  provideAgentSetup(createAgentSetup({
    manifest: () => federated.manifest,
    sourceOf: (offer) => hosted.providers.providers.find((p) => offerId(p.id) === offer)?.id ?? null,
    about,
  }));

  const activeWakeHub = createProactiveWakeHub({
    canDeliver: (convo) => {
      const open = hosted.sessions?.open.find((o) => o.key === convo);
      return open !== undefined && open.paused !== true;
    },
    deliver: (convo, wake) => {
      const wakeNote = wakeContextNote({
        kind: wake.source,
        name: wake.name,
        ...(wake.event !== undefined ? { event: wake.event } : {}),
        ...(wake.detail !== undefined ? { detail: wake.detail } : {}),
        ...(wake.overdueMs !== undefined ? { overdueMs: wake.overdueMs } : {}),
      });
      const { player } = wake;
      const line = chat.add({
        from: 'player',
        text: wake.text,
        ...(wake.source === 'timer' ? { panel: true as const } : {}),
        ...(wake.source === 'external' ? { event: 'T3 Code' } : {}),
        ...(wake.source === 'photo' ? { event: 'Photo' } : {}),
        ...(wake.source === 'hook' ? { event: wake.event === 'page_refresh' ? 'Page refresh' : 'Hook' } : {}),
        agent: hostedRef(convo),
        convo,
      });
      const delivered = hosted.prompt(wake.text, { convo, notes: [wakeNote], ...(player ? { player } : {}) });
      if (!delivered) chat.amend(line, (m) => ({ ...m, undelivered: true }));
      return delivered;
    },
  });
  wakeHub = activeWakeHub;
  if (hosted.sessions && hosted.sessions.open.length > 0) {
    mcp.wakes.start(deliverScheduledWake);
    threads.start();
  }

  const invoke = async (op: string, args: Record<string, unknown>, { convo }: { convo: string }): Promise<unknown> => {
    if (op === 'say') {
      const agent = hostedRef(convo);
      const result = await ops.run('room_caption', { text: args['text'], agent, convo });
      const text = String(args['text']).trim();
      chat.add({ from: 'agent', text, agent, convo });
      aloud(text, agent, convo);
      return result;
    }
    if (op === 'spawn') return ops.run(op, { spec: args });
    if (op === 'rules_load') {
      // The agent wrote the button, so what it loads is its own: it needs its yes to move another's body.
      const owner = { by: HOSTED_AGENT_ID, convo };
      if (typeof args['behavior'] !== 'string') return ops.run(op, { ...args, ...owner });
      const { behavior, ...rest } = args;
      const found = await mcp.behaviors.get(behavior as string);
      return ops.run(op, { ...rest, script: found.script, vars: found.vars, ...owner });
    }
    return ops.run(op, args);
  };

  const agentUi = createAgentUiHost({
    storage,
    convoOf,
    ...(page.onUi ? { onUi: page.onUi } : {}),
    ...(page.onAgentChange ? { onAgentChange: page.onAgentChange } : {}),
    ...(page.takeUiScreenshot ? { takeUiScreenshot: page.takeUiScreenshot } : {}),
    prompt: (text, { convo }) => {
      // A press does not wait behind a turn: the panel says so.
      if (hosted.busy(convo)) return false;
      // A press on the panel is run at once, so who is acting now is who pressed.
      const player = actingPlayer();
      const line = chat.add({ from: 'player', text: lineOf({ text, player, peer_id: 0, at_ms: 0 }), panel: true, agent: hostedRef(convo), convo });
      talk.interrupt(convo);
      const delivered = hosted.prompt(text, { convo, player });
      if (!delivered) chat.amend(line, (m) => ({ ...m, undelivered: true }));
      return delivered;
    },
    cancel: (convo) => hosted.cancelConvo(convo),
    invoke,
    onTimerWake: (convo, { key, text, player }) => {
      activeWakeHub.fire(convo, { source: 'timer', name: key, text, ...(player ? { player } : {}) });
    },
  });

  // The panel's tools, and its pictures kept with the others.
  mcp.host.addTools({
    tools: (session) => agentUi.tools(session),
    async call(session, name, args, signal): Promise<McpToolResult> {
      const result = await agentUi.call(session, name, args, signal);
      const image = name === 'panel_take_picture' && !result.isError ? result.content.find((c) => c.type === 'image') : undefined;
      const convo = convoOf(session);
      if (image?.type !== 'image' || convo === null) return result;
      const stored = mcp.pictures.save(pictureOwner(session, { id: HOSTED_AGENT_ID, name: '', convo }), {
        source: 'panel',
        mime: image.mimeType,
        data_b64: image.data,
      });
      if (!stored) return result;
      return { ...result, content: [...result.content, { type: 'text', text: `Saved as "${stored.id}"; call picture_get to fetch or share it.` }] };
    },
  });
  // The player's settings, for every agent of theirs.
  if (options.settings) mcp.host.addTools(createSettingsTools(options.settings, (session) => mcp.hub.caller(session).name));
  // Each instance's own notes and scheduled wake-ups.
  const hostedInstance = (session: McpSession) => {
    const convo = convoOf(session);
    const agent = convo === null ? null : hosted.agentOf(convo);
    return convo !== null && agent ? { convo, name: agent.name } : null;
  };
  mcp.host.addTools(createMemoryTools(mcp.memory, hostedInstance));
  mcp.host.addTools(createWakeTools(mcp.wakes, hostedInstance));
  mcp.host.addTools(createPersonaTools(talk, (session) => (mayWatch(convoOf(session)) ? hostedInstance(session) : null)));
  mcp.host.addTools(createThreadTools(threads, (session) => (mayWatch(convoOf(session)) ? hostedInstance(session) : null)));
  // For a coding agent on the computer that looks into the page; no agent of the page's own is offered it.
  mcp.host.addTools(createDebugTool({ storage, acp: hosted, agents: () => mcp.hub.agents() }));
  // What a persona picked of MCP servers.
  mcp.host.addTools({
    tools: (session) => {
      const convo = convoOf(session);
      return convo === null ? [] : (personas?.tools(convo) ?? []);
    },
    async call(session, name, args): Promise<McpToolResult> {
      const convo = convoOf(session);
      const run = convo === null ? null : (personas?.callTool(convo, name, args) ?? null);
      return run ?? { content: [{ type: 'text', text: 'this persona does not have that tool' }], isError: true };
    },
  });

  command = createLobbyCommands({ acp: hosted, agentUi, stopSpeaking: () => speech.stopSpeaking() });

  if (page.onPersona) {
    const offers = () => personaOffers(hosted.providers.providers.map((p) => p.id), prefs(), catalog);
    personas = createPersonaHost({
      storage,
      memory: mcp.memory,
      // Whether the bridge is there is the adapter's to say.
      callbacks: { onPersona: page.onPersona },
      photo: (persona, photo) => photos.arrived(persona, photo),
      told: (to, told) => talk.arrived(to, told),
      assistant: (roomTools) => {
        const agent = hosted.providers.active;
        return agent === null ? null : assistantPersona(assistantPick(agent, prefs(), offers().agents), roomTools);
      },
      builtIn: (p) => p.instructions === ASSISTANT_INSTRUCTIONS,
      // Chosen on its page: the agent as under Bridge, Configure, and a model and effort of that agent.
      setAssistant: async (pick) => {
        const agent = hosted.providers.providers.find((p) => offerId(p.id) === pick.offer)?.id;
        if (agent === undefined || (agent !== hosted.providers.active && !hosted.selectProvider(agent))) return;
        // Looked up before it is kept: once kept, a model counts as one the agent has while it lists none.
        await updatePrefs(storage, keepPick(agent, offeredPick(pick, offers().agents)));
      },
      offers,
      stage: createPersonaStage({
        acp: hosted,
        greeting: (convo) => greeting.add(convo),
        heard: (convo, text, from) => {
          talk.attended();
          talk.interrupt(convo);
          return chat.add({
            from: 'player',
            text,
            ...(from !== undefined ? { speaker: from, speaker_side: 'friend' as const } : {}),
            agent: hostedRef(convo),
            convo,
          });
        },
        lost: (line) => chat.amend(line, (m) => ({ ...m, undelivered: true })),
        modeOf: (convo) => personas?.modeOf(convo) ?? null,
        history: (convo) => chat.history().filter((m) => m.convo === convo && m.event === undefined).map((m) => ({ from: m.from, text: m.text })),
        forget: (convo) =>
          forgetConvos(
            { acp: hosted, mcp, threads, watching: () => (prefs().thread_watches ?? []).map((w) => w.convo), agentUi, wakeHub },
            convo,
          ),
        onReady: (convo) => {
          if (stoodOnBoot?.delete(convo)) deliverPageRefreshHooks(convo);
        },
      }),
      modesOf: (offer) => {
        const source = hosted.providers.providers.find((p) => offerId(p.id) === offer)?.id;
        return source === undefined ? [] : hosted.modesOf(source);
      },
      lender: createPersonaLender({ transport: servers.transport, dsp, prefs, catalog }),
    });
  }

  const links = createLinkReaderHost({ transport: primary });
  const voiceTemplates = createVoiceTemplates({
    transport: servers.transport,
    prefs,
    refreshVoices: async () => {
      await catalog.refresh({ voices: true, mcp: false });
      personas?.refresh();
    },
    listen: () => speech.listen(),
  });
  // Of the federation: the clone may be on a computer this bridge forwards to.
  const ideas = createIdeasRepo(federated);
  const video = createMinimalVideoHost({
    transport: primary,
    storage,
    prefs,
    onChange: (state) => page.onVideo?.(state),
    onSoundProblem: options.onHostedChange,
    ...(page.createPeer ? { createPeer: page.createPeer } : {}),
  });

  // The owner's own words to an empty room call the Assistant, which hears them first (assistant/summon.ts).
  const host = personas;
  const summoner = host
    ? createSummoner({
        empty: () => (hosted.sessions?.open.length ?? 0) === 0 && mcp.hub.agents().length === 0,
        summon: (waitedMs) => host.summon(waitedMs),
        deliver: (request) => mcp.hub.playerRequest(request satisfies PlayerRequest),
        lost: (request, why) => {
          chat.add({ from: 'player', text: lineOf({ ...request, peer_id: 0, at_ms: 0 }), ...(request.source === 'voice' ? { spoken: true } : {}), undelivered: true });
          chat.add({ from: 'player', event: 'Lobby', text: why });
          page.onSay(why);
        },
        say: (text) => page.onSay(text),
      })
    : null;

  /** What the player typed or said. */
  const takeRequest = (request: PlayerMessage): void => {
    // Right after a reload it is for the one they had in front, which may not stand yet.
    const back = hosted.returning;
    if (back) return void back.then(() => takeRequest(request));
    // Only the owner's own voice commands the lobby.
    talk.attended();
    const outcome = request.source === 'voice' && request.player !== 'friend' ? command(request.text) : null;
    if (outcome === null && summoner?.takes(request)) return;
    if (outcome === null) return mcp.hub.playerRequest(request satisfies PlayerRequest);
    const convo = hosted.sessions?.front;
    chat.add({ from: 'player', text: request.text, spoken: true, host: outcome, ...(convo && CONVO_KEY.test(convo) ? { convo } : {}) });
  };

  return {
    federated,
    mcp,
    acp: hosted,
    agentUi,
    speech,
    voiceTemplates,
    links,
    ideas,
    personas,
    video,
    wakeHub: activeWakeHub,
    request: takeRequest,
    interrupt(key) {
      replies.drop(key);
      voices.hush(key, hosted.busy(key));
      talk.stopped(key);
      if (hosted.instanceOf(key)) hosted.cancelConvo(key);
    },
    mayMove(caller, target) {
      const who = mover(caller);
      return who !== null && personas !== null && personas.moves.now(who, target);
    },
    refreshOffers: () => catalog.refresh(),
    chat: () => chat.history(),
    gone() {
      mcp.wakes.stop();
      threads.stop();
      replies.dropAll();
      speech.stopSpeaking();
      video.reset();
      if (front !== null) {
        front = null;
        agentUi.front(null);
      }
    },
    async dispose() {
      mcp.wakes.stop();
      threads.stop();
      replies.dropAll();
      // Personas first: they let go of their conversations, which the agent host then leaves to the next page.
      provideAgentSetup(null);
      summoner?.dispose();
      personas?.dispose();
      catalog.dispose();
      agentUi.dispose();
      hosted.dispose();
      speech.dispose();
      servers.dispose();
      links.dispose();
      video.reset();
      federated.dispose();
      mcp.dispose();
      await Promise.all([chat.flush(), mcp.pictures.flush(), mcp.memory.flush(), mcp.wakes.flush(), threads.flush(), agentUi.flushed()]).catch(warn('not all was saved'));
    },
  };
}
