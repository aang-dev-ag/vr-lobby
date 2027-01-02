import './style.css';
import {
  SpatialTemplate,
} from './avatar/index.ts';
import { createPlayerVoice, type VoiceHandoff } from './audio/playerVoice.ts';
import { playEarcon } from './audio/earcon.ts';
import {
  BUILD_ID,
  isHotLoading,
  shouldAutoUpdate,
  takeHandoff,
  watchForUpdates,
} from './live/hotUpdate.ts';
import { createPlayerAvatars } from './app/playerAvatars.ts';
import { createStatusLine } from './app/statusLine.ts';
import { createWristPanels } from './app/wristPanels.ts';
import { createBackdropChoice } from './scene/backdropChoice.ts';
import { createSharedChats } from './agents/chat/sharedChats.ts';
import { createScreenLimits } from './screen/screenLimits.ts';
import { createTelemetryHud } from './diag/telemetryHud.ts';
import { exposePageState } from './diag/pageState.ts';
import { createUpdater } from './live/updater.ts';
import { createVrButton } from './xr/vrButton.ts';
import { useLobbyStorage } from './net/tailcatSignaling.ts';
import { type ControlMessage } from './protocol/controlMessages.ts';
import { createConnection, type ConnectionHandoff, type ConnectionState } from './app/connection.ts';
import { createLobbyDoor } from './app/lobbyDoor.ts';
import { createGames, type GamesHandoff } from './games/games.ts';
import { createPcHelper } from './screen/pcHelper.ts';
import { element } from './ui/dom.ts';
import { createFlatHudGate } from './ui/flatHudGate.ts';
import { knowPlayers, peerOfSide } from './ui/guest.ts';
import { createLocalScreenControls } from './screen/localScreenControls.ts';
import { createLocalScreens, handedScreens, type LocalScreen } from './screen/localScreens.ts';
import { type ScreenShareHandle } from './screen/screenCapture.ts';
import { LobbyScene, type SceneHandoff } from './scene/lobbyScene.ts';
import { DISPLAY_SETTINGS_KEY, displaySettingsStore, type DisplaySettings } from './scene/displaySettings.ts';
import { createFireworks } from './scene/fireworks/door.ts';
import { readStored, writeStored } from './storedSettings.ts';
import { keepNetLimits } from './net/limits.ts';
import { createSettings } from './settings/lazy.ts';
import { adoptOldSettings, bootKept, browserKeys } from './store/kept.ts';
import { DiagnosticsMonitor } from './diag/monitor.ts';
import { DeferredChangeBoard } from './changes/deferredBoard.ts';
import { createRoomPlacements } from './place/room.ts';
import { createScreenLink } from './screen/screenLink.ts';
import { createTalkControl } from './agents/talk/talkControl.ts';
import { createPersonasPage } from './persona/personasPage.ts';
import { createReaderWindows } from './world/readerWindows.ts';
import { comfortStore } from './xr/comfort.ts';
import type { Movable } from './ui/movable.ts';
import { createRequestPicture, pictureActions } from './agents/requestPicture.ts';
import { createAssetOps } from './world/assets/assetOps.ts';
import { panelSessions } from './agents/agentChat.ts';
import { VOICE_CHOICES_KEY } from './agents/voices/choices.ts';
import { createVoiceTools } from './agents/voices/voiceTools.ts';
import { roomPresence } from './world/roomPresence.ts';
import { AgentWindows } from './agents/body/agentWindows.ts';
import { friendsListenerOf, heardOf } from './agents/talk/talkAim.ts';
import { PanelStack } from './scene/panelStack.ts';
import { hostedPanelSource } from './agentUi/hostedPanelSource.ts';
import type { PanelPlace } from './agentUi/agentPanel.ts';
import { createHostedAgentPanel } from './agentUi/hostedAgentPanel.ts';
import { HostedSection } from './agentUi/hostedSection.ts';
import { agentWords, createCaptions } from './world/captions.ts';
import { createOwnAgents, type OwnAgentsDeps, type OwnAgentsHandoff } from './agents/ownAgents.ts';
import { createAgentsDrawer } from './agents/agentsDrawer.ts';
import { createPlayersInRoom } from './world/playersInRoom.ts';
import { createRoomPuppets, type PuppetsHandoff } from './world/puppets/roomPuppets.ts';
import { createAgentPictures } from './agents/agentPictures.ts';
import { createRoomUi } from './world/roomUi.ts';
import { createOwnerQuestions } from './approval/ownerQuestions.ts';
import { listPhysicsEngines } from './world/physics/registry.ts';
import { createBuiltWorld, type WorldAssetsHandoff, type WorldHandoff } from './world/builtWorld.ts';
import { createRuleSets } from './world/rules/ruleSets.ts';
import { createReloadKept, type Shown } from './live/reloadKept.ts';
import { browserKept, CHAT_WINDOWS_KEY, ROOM_WINDOWS_KEY } from './live/keptStore.ts';
import { checkEmit } from './world/rules/tableRules.ts';
import type { RulesSnapshot } from './world/rules/types.ts';
import { combineInteractables } from './world/worldInteract.ts';
import { peerEngines } from './world/worldStore.ts';

export { HANDOFF_CONTRACT } from './live/hotUpdate.ts';

/**
 * Everything a newer build needs to carry on where this one left off (see live/hotUpdate.ts).
 * Platform objects and plain data only; every field of `state` is optional to the reader.
 */
export interface AppHandoff extends ConnectionHandoff {
  state: ConnectionState & VoiceHandoff & {
    remoteSharing?: boolean;
    /** Absent when handed over by a build that predates backdrops. */
    backdrop?: string;
    avatarSeq: number;
    agentWanted: boolean;
    statusText: string;
    /** Game shelf (absent when handed over by a build that predates it). */
    games?: GamesHandoff;
    /** The page was opened from a lobby link and is waiting for the click that joins it. */
    autoJoinPending?: boolean;
    /** Agent world (absent when handed over by a build that predates it). */
    world?: WorldHandoff;
    /** The player's own AI agent, not the desktop helper (`agentWanted`). Same absence. */
    aiAgent?: OwnAgentsHandoff & PuppetsHandoff & {
      /** The hosted agent's panel was open in the room. */
      panel?: PanelPlace | null;
      /** The forwarded screens that were showing, to be asked for again. Same absence. */
      videos?: string[];
      /** From a build that showed one screen of the bridge at a time. */
      video?: string | null;
    };
    /** Assets of the agent world; the bytes themselves are in IndexedDB. Same absence. */
    worldAssets?: WorldAssetsHandoff;
    /** Rule sets that this player's agent loaded. Same absence. */
    rules?: RulesSnapshot;
  };
  localMicStream: MediaStream | null;
  /** From a build that shared one window. */
  screen?: ScreenShareHandle | null;
  screens?: LocalScreen[];
  screenSink: { onEnded: (id?: string) => void };
  scene: SceneHandoff;
  /** Frees the previous build's WebGL context once the new one is rendering. */
  releaseOld: () => void;
}

const FORWARDED_MOUSE_KEY = 'vr-lobby.forwardedMouse';
const SCREENS_KEY = 'vr-lobby.screens';
/** What the wrist menu's Settings page changes (xr/comfort.ts). */
const COMFORT_KEY = 'vr-lobby.comfort';

export function mountApp(handoff: AppHandoff | null = null): void {
  adoptOldSettings();
  useLobbyStorage(browserKeys);
  /** Listeners and timers to undo when this build hands over to a newer one. */
  const cleanups: Array<() => void> = [];
  function listen<K extends keyof WindowEventMap>(type: K, fn: (ev: WindowEventMap[K]) => void): void {
    window.addEventListener(type, fn);
    cleanups.push(() => window.removeEventListener(type, fn));
  }

  const status = createStatusLine();
  cleanups.push(() => status.dispose());

  const btnShare = element<HTMLButtonElement>('btn-share');
  const screenList = element<HTMLElement>('screen-list');
  const btnRecenter = element<HTMLButtonElement>('btn-recenter');
  const aiVideo = element<HTMLElement>('ai-video');
  const aiVideoList = element<HTMLElement>('ai-video-list');
  const btnAiPanel = element<HTMLButtonElement>('btn-ai-panel');
  const btnAiClear = element<HTMLButtonElement>('btn-ai-clear');
  const aiTalkStatus = element<HTMLSpanElement>('ai-talk-status');
  const hud = createFlatHudGate();
  const buildLabel = element<HTMLSpanElement>('build-label');
  const canvas = element<HTMLCanvasElement>('scene-canvas');

  buildLabel.textContent = `build ${BUILD_ID}`;

  const door = createLobbyDoor({
    fresh: handoff === null,
    link: () => link,
    say: status.say,
    renamed: () => gameDesk.setNames(session.localName, session.friendName),
  });
  cleanups.push(() => door.dispose());
  const link = createConnection(
    {
      say: status.say,
      typedName: door.typedName,
      firstName: door.storedName || 'Player',
      peerOptions: () => ({ iceServers: door.iceServers(), shareBitrate: display.settings.sendBitrate }),
      ensureMic: () => voice.ensureMic(),
      on: {
        starting: door.stopWaiting,
        seated: takeSeat,
        peerMade: (peer) => {
          if (voice.track) peer.attachLocalVoiceTrack(voice.track);
          screenControls.share();
          screenControls.refreshControl();
        },
        linked: () => pinned.repaint(),
        arrived: friendArrived,
        bye: () => {
          personas.peerLeft();
          keeping.peerLeft();
        },
        closing: friendLeaving,
        closed: friendLeft,
        inviteChanged: door.inviteChanged,
        opened: (transport) => door.opened(transport),
        control: handleControlMessage,
      },
      arriving: {
        onRemoteVoiceTrack: (track) => voice.friendTrack(track),
        onRemoteScreens: (list) => {
          remoteSharing = list.length > 0;
          screenLink.show(list);
        },
        onAvatarPacket: (packet, recvMs) => avatars.receive(packet, recvMs),
        onWorldOpen: () => {
          keeping.worldOpened();
          world.store.peerOpened();
        },
        onWorldClose: () => {
          world.store.peerClosed();
          rooms.peerClosed();
          puppets.peerClosed();
          roomVoices.share.peerClosed();
        },
        onWorldMessage: handleWorldMessage,
        onAssetsOpen: () => world.media.assets.channelOpened(),
        onAssetsClose: () => world.media.assets.channelClosed(),
        onAssetsDrained: () => world.media.assets.channelDrained(),
        onAssetChunk: (bytes) => world.media.assets.handleChunk(bytes),
        onWorldState: (packet) => world.runtime.applyRemoteStates(packet, performance.now()),
      },
      gone: () => handedOver,
    },
    handoff,
  );
  const { session } = link;
  knowPlayers(() => ({ mine: session.localName, friend: session.friendName }));
  let remoteSharing = handoff?.state.remoteSharing ?? false;
  // What a reload would otherwise lose of what a live update hands over (live/reloadKept.ts).
  const reloadKept = createReloadKept(browserKeys, () => window.sessionStorage);

  const screenSink: { onEnded: (id?: string) => void } = handoff?.screenSink ?? { onEnded: () => {} };
  // A forwarded screen belongs to the old build's link to the bridge: it is asked for again.
  const handed = handedScreens(handoff?.screens, handoff?.screen);
  const localScreens = createLocalScreens(
    handed.filter((s) => !s.forwarded),
    readStored(SCREENS_KEY),
    (value) => writeStored(SCREENS_KEY, value),
  );
  let handedOver = false;

  const voice = createPlayerVoice(
    {
      session,
      kept: reloadKept,
      attach: (track) => link.peer?.attachLocalVoiceTrack(track),
      follow: (stream, context) => avatars.follow(stream, context),
      games: () => games,
      gamesChanged: () => helper.sync(),
    },
    handoff ? { ...handoff.state, stream: handoff.localMicStream } : undefined,
  );
  const { engine: voiceEngine } = voice;
  const spatialTemplate = new SpatialTemplate();
  const avatars = createPlayerAvatars(
    {
      session,
      peer: () => link.peer,
      template: spatialTemplate,
      stage: () => lobbyScene,
      voice: () => voice,
      keepsSpace: () => comfort.settings.space === 'on',
      friendHand: (side, pos, rot) => gameDesk.setRemoteHand(side, pos, rot),
    },
    handoff?.state.avatarSeq,
  );
  const vr = createVrButton({ stage: () => lobbyScene, say: status.say, startSound: () => voiceEngine.ensureContext() });

  // --- This PC's desktop helper, and what the page needs it for ---
  const helper = createPcHelper({
    fresh: handoff === null,
    hud,
    say: status.say,
    sharing: () => localScreens.all.some((s) => !s.forwarded && !s.panel),
    shelf: () => games.wanted,
    gameTalks: () => voice.gameTalks,
    connected: () => games.helperConnected(),
    stateChanged: (ready) => {
      if (!ready) voice.helperGone();
      screenControls.refreshControl();
      games.setLabel();
    },
    says: (msg) => {
      if (msg.t === 'voice') voice.gamesTalk(msg.games);
      else games.helperSays(msg);
    },
    optedIn: () => screenControls.refreshControl(),
    synced: () => screenControls.syncTarget(),
    gone: () => handedOver,
  });
  const { client: agent } = helper;
  cleanups.push(() => helper.upkeep.dispose());

  // `roomUi` is made below; nothing is asked of it before the first frame.
  const screenLink = createScreenLink({
    peerId: () => session.localPeerId,
    remotePeerId: () => session.remotePeerId,
    remoteName: () => session.friendName,
    connected: () => session.connected,
    send: (m) => session.send(m),
    say: (text) => captions.show(text),
    elements: () => [...roomUi.elements(), ...aiPanel.elements(), ...readers.elements(), ...personas.elements()],
    // All made below; nothing here is reached before they are.
    scene: () => lobbyScene,
    controls: () => screenControls,
    pinned: () => pinned,
    field: () => settings.field ?? voicePicker.field ?? personas.field,
    blurRoomField: () => (personas.blur(), voicePicker.blur()),
    screenTouched: () => talk.dictation.screenTouched(),
  });
  const screenControls = createLocalScreenControls({
    talking: () => voice.friendPeak() > 0.03 || roomVoices.agentVoice.speaking.length > 0,
    screens: localScreens,
    // Made below; nothing here is reached before it is.
    get scene() {
      return lobbyScene;
    },
    agent,
    peer: () => link.peer,
    audio: () => voiceEngine.ensureContext(),
    bridge: {
      video: () => agents.link.video,
      start: (id) => agents.link.startVideo(id),
      stop: (id) => agents.link.stopVideo(id),
      pointer: (id, event) => agents.link.videoPointer(id, event),
      keyboard: (id, input) => agents.link.videoKeyboard(id, input),
      agentOn: () => agents.on,
      storedMouse: readStored(FORWARDED_MOUSE_KEY),
      storeMouse: (value) => writeStored(FORWARDED_MOUSE_KEY, value),
    },
    elements: () => screenLink.shared.screens,
    // A pulled panel is painted again with who sees it.
    shareChanged: (id) => {
      if (pinned.has(id)) pinned.repaint(id);
    },
    panelOptions: (id) => settings.panelOptions(id),
    helperConnects: () => helper.connects,
    syncHelper: helper.sync,
    status: status.say,
    sink: screenSink,
    // A forwarded screen of the build before this one is asked for again.
    resume: handed.flatMap((s) => (s.sourceId === undefined ? [] : [s.sourceId])),
    page: { share: btnShare, list: screenList, bridgeRow: aiVideo, bridgeList: aiVideoList, gone: () => handedOver },
  });
  const { forwarded } = screenControls;

  // A live update replaces the page markup, so this build always renders into the canvas it found.
  const lobbyScene = new LobbyScene(canvas, {
    onFrame: (dtSec, nowMs) => tick(dtSec, nowMs),
    onFrameDone: (timeMs, cpuMs, refreshHz) => monitor.frame(timeMs, cpuMs, refreshHz),
    onXRVisibilityChange: (vis) => {
      status.say(`WebXR visibility: ${vis} (session & WebRTC kept alive)`);
      // Buttons are not reported while SteamVR's own menu is in front, so a release would be missed.
      if (vis !== 'visible') talk.cancel('VR was interrupted');
    },
    onXRSessionChange: (active) => {
      vr.sessionChanged(active);
      if (!active) {
        avatars.redraw();
        telemetryHud.redraw();
      }
      talk.cancel(active ? 'VR started' : 'VR ended');
      hud.session(active);
      // Behind the headset nobody looks at the page; what the panel does there has to be seen in the room.
      if (active) hosted.askInVR();
      hosted.sync();
    },
    onXRReset: () => {
      status.say('Height and seat recalibrated');
    },
    onXRStatus: (msg, level) => {
      status.say(msg);
      vr.setBanner(msg, level);
    },
    ...screenLink.events,
    onScreenPlaced: (id, placement, done) => screenControls.placed(id, placement, done),
    onWristMenu: (target) => wrist.press(target),
    onTalkButton: (side, down, aimed) => {
      talk.vrButton(side, down, aimed);
    },
  }, readStored(DISPLAY_SETTINGS_KEY));

  // What is declared further down is asked for only when the page is shown or pressed.
  const personasPage = createPersonasPage({
    link: () => agents.link,
    on: () => agents.on,
    paired: () => Boolean(agents.pairing) || helper.connects,
    talkable: () => agents.talkable(),
    talkKey: () => agents.talkKey(),
    talkTo: (key) => void agents.talkTo(key),
    pick: () => agents.pick,
    setPick: (pick) => agents.setPick(pick),
    target: () => agents.target,
    setTarget: (target) => agents.setTarget(target),
    dismiss: (key) => agentWindows.putAway(key),
    personas: () => personas,
  });

  const wrist = createWristPanels({
    session,
    stage: () => lobbyScene,
    screens: localScreens,
    actions: () => ({
      mic: voice.press,
      talk_to_agent: () => talk.toggle(),
      dictation_undo: () => talk.dictation.undo(),
      dictation_clear: () => talk.dictation.clear(),
      config: () => settings.toggle(),
      // The search field is typed into as it opens, and listened for at once: one press, then say it.
      config_search: () => void settings.search().then(() => talk.idle && talk.toggle()),
      cfg: (what) => settings.wristPress(what),
      set: (change) => settings.change(change),
      ...personasPage.actions,
      ...pictureActions(() => requestPicture),
      clipboard_paste: (id) => talk.dictation.pasteEntry(id),
      clipboard_delete: (id) => talk.dictation.deleteEntry(id),
      clipboard_clear: () => talk.dictation.clearHistory(),
      diag_report: () => monitor.press('diag_report'),
      diag_audio: () => monitor.press('diag_audio'),
      diag_reset: () => monitor.press('diag_reset'),
    }),
    state: () => ({
      mic: { muted: voice.muted, paused: voice.paused },
      friend: { connected: session.connected, name: session.friendName },
      ...settings.menu(),
      ...talk.menu(),
      ...requestPicture.menu(),
      ...personasPage.menu(),
      clipboard: talk.dictation.clipboard(),
      diagnostics: monitor.view,
    }),
    source: (view) => (view === 'hosted' ? hostedPanelSource(aiPanel) : settings.panelSource(view)),
    changed: () => screenControls.render(),
    say: status.say,
  });
  const { pinned } = wrist;

  const comfort = comfortStore(readStored(COMFORT_KEY), (settings) => {
    lobbyScene.setComfort(settings);
    voiceEngine.setVolume(Number(settings.voice) / 100);
    writeStored(COMFORT_KEY, JSON.stringify(settings));
  });
  let onDisplayChange: ((s: DisplaySettings) => void) | null = null;
  const display = displaySettingsStore(readStored(DISPLAY_SETTINGS_KEY), lobbyScene.hardwareProfileId, (s) => {
    lobbyScene.setDisplaySettings(s);
    onDisplayChange?.(s);
    writeStored(DISPLAY_SETTINGS_KEY, JSON.stringify(s));
  });

  // Every setting of this player (docs/CONFIG.md): the wrist menu, the config menu and their agents read it.
  /** The fireworks show in the sky, which either player starts for both. */
  const fireworks = createFireworks(lobbyScene.scene, () => (void voiceEngine.ensureContext(), voiceEngine.audioContext), (on, at_ms) => session.send({ type: 'fireworks', on, at_ms }), () => wrist.poke(), () => backdrop.nightSky(), (text) => captions.show(text));
  const settings = createSettings({
    stage: lobbyScene,
    ask: (question) => questions.askSetting(question),
    changed: () => wrist.poke(),
    panels: () => pinned,
    menuState: () => wrist.state,
    status: status.say,
    el: element,
    comfort,
    display,
    background: () => lobbyScene.backdropId,
    thumbnails: lobbyScene.thumbnails,
    setBackground: (id) => backdrop.choose(id),
    fireworks: () => fireworks.on,
    setFireworks: (on) => fireworks.choose(on),
    gameTable: () => games.table.on,
    shelf: () => games.wanted,
    shelfText: () => games.menuText(),
    loadGames: () => void games.load(),
    savedGames: () => ruleSets.saved.shown(),
    assetFolders: () => ruleSets.saved.folders(),
    fileSavedGame: (name, folder) => ruleSets.saved.file(name, folder),
    addAssetFolder: (folder) => ruleSets.saved.addFolder(folder),
    lookForGames: () => void ruleSets.folder.refresh(),
    toggleSavedGame: (name) => void ruleSets.saved.toggle(name),
    deleteSavedGame: (name) => ruleSets.saved.delete(name),
    ideas: () => (agents.link.ideas?.available ? () => readers.openIdeas() : null),
    micOn: () => voice.on,
    restartSound: () => monitor.press('diag_audio'),
    inVR: () => lobbyScene.inVR,
    flipMic: voice.press,
    get voices() { return roomVoices; },
    movables: () => ownMovables(),
    forwarded,
    screens: localScreens,
    screenControls,
    link: () => agents.link,
    on: () => agents.on,
    talkPick: () => agents.pick,
    setTalkPick: (pick) => agents.setPick(pick),
    get personas() { return personas; },
    openVoiceRecorder: () => voicePicker.openRecorder(),
    paired: () => Boolean(agents.pairing),
    helper: helper.upkeep,
  });
  element<HTMLButtonElement>('btn-config').onclick = () => settings.toggle();

  const backdrop = createBackdropChoice(lobbyScene, session, handoff?.state.backdrop);

  avatars.addTo(lobbyScene.scene);

  const games = createGames(
    {
      session,
      helper: agent,
      upkeep: helper.upkeep,
      optIn: helper.optIn,
      syncHelper: helper.sync,
      showHelper: helper.show,
      hud,
      tableSwitched: (on) => {
        if (on) room.apply();
        else room.arranger.releaseAll();
        setInteractable();
      },
      gone: () => handedOver,
    },
    handoff?.state.games,
  );
  const { desk: gameDesk } = games.table;
  lobbyScene.scene.add(gameDesk.group);

  // Everything the player can move has one gizmo, with its menu (place/). What both see stays where either put it.
  let ownMovables = (): readonly Movable[] => [];
  const room = createRoomPlacements({
    storage: { getItem: readStored, setItem: writeStored },
    scene: lobbyScene,
    desk: gameDesk,
    deskShown: () => games.table.on,
    putDeskAway: () => games.table.toggle(),
    own: () => ownMovables(),
    board: () => changes.board,
    summaryBoard: () => changes.summaryBoard,
    localPeerId: () => session.localPeerId,
    world: () => world,
    onGrab: (id) => puppets.taken(id),
    send: (msg) => session.send(msg),
  });
  lobbyScene.gizmos = room.arranger;

  // The objects the players and their agents build in the room (docs/AGENT-WORLD.md).
  const world = createBuiltWorld(
    {
      session,
      peer: () => link.peer,
      stage: lobbyScene,
      audio: () => voiceEngine.audioContext,
      room,
      personas: () => personas,
      joined: link.greeted,
      channelWasOpen: Boolean(handoff?.peer?.worldDc),
      grabbed: (id) => puppets.taken(id),
      friendAdded: (id) => {
        const text = `${session.friendName} added objects to the room`;
        roomUi.near(text, { things: [id] }, () => status.write(text));
      },
      gone: () => handedOver,
    },
    handoff && { world: handoff.state.world, assets: handoff.state.worldAssets },
  );
  const { keeping } = world;

  /** This player turned out to be the guest (or the host again): the room is carried over to a world made for that side. */
  function rebuildWorld(): void {
    let running: RulesSnapshot | undefined;
    world.rebuild(() => {
      running = ruleSets.stop();
      agents.close();
    });
    setInteractable();
    ruleSets.start(running);
    agents.open();
    agents.sync();
    world.render();
  }

  /** The table while it is there, and whatever the agents made: both can be pointed at and grabbed. */
  function setInteractable(): void {
    lobbyScene.interactable = games.table.on ? combineInteractables(gameDesk, world.interact) : world.interact;
  }

  const players = createPlayersInRoom({
    session,
    template: spatialTemplate,
    stage: lobbyScene,
    friend: () => (avatars.friendHead !== null && link.peer?.linked === true ? { head: avatars.friendHead, hands: avatars.friendHands } : null),
    connection: () => link.watch.summary(),
    puppets: () => roomPuppets.describeShown({ local: session.localPeerId, remote: session.remotePeerId }),
  });

  // --- The players' agents, through the bridge on this player's computer. Not the Windows helper (`agent`). ---

  const agents = createOwnAgents(
    {
      linkOptions: agentLinkOptions,
      connecting: () => {
        // An agent may name assets from an earlier visit; know them before it asks.
        void world.cache.ready;
        roomUi.preload();
      },
      status: (state) => {
        // What was said while the bridge was away goes out now.
        if (state === 'connected') talk.retry();
        // Still named here: the link forgets it after this.
        else if (state === 'connecting' || state === 'unreachable') screenControls.setResume([...screenControls.resume, ...agents.link.video.wanted]);
        else screenControls.setResume([]);
        if (state === 'unauthorized') abandonSaid('The bridge refused the pairing, so what you said was not sent.');
      },
      sessions: (all) => {
        agentWindows.sessionsChanged();
        agentWindows.frontChanged(all?.front ?? null);
        aiPanel.model.setSessions(panelSessions(all));
      },
      abandon: abandonSaid,
      changed: () => drawer.render(),
      targetChanged: () => drawer.renderAgents(),
      sessionsChanged: () => drawer.renderSessions(),
      chatChanged: () => drawer.renderChat(),
    },
    handoff?.state.aiAgent ?? null,
  );
  function abandonSaid(text: string): void {
    talk.abandon({ kind: 'problem', text });
  }
  const drawer = createAgentsDrawer({
    agents: () => agents,
    pairsItself: () => helper.connects,
    say: status.say,
    said: () => status.text,
    setDrawer: (open) => hosted.setDrawer(open),
    changed: () => agentWindows.changed(),
    hasBodies: () => roomPuppets.bodies.size > 0 || roomPuppets.bodies.anyDismissed,
    callBody: () => agentWindows.callBody(agents.frontKey()),
    openLink: (...opened) => readers.openOwnLink(...opened),
    send: sendWritten,
    gone: () => handedOver,
  });
  const captions = createCaptions(lobbyScene, () => aiPanel.obstacle);
  cleanups.push(() => captions.stop());
  // Windows, ready-made objects and notices in the room; what an agent's window asks goes to that agent.
  const readers = createReaderWindows(lobbyScene, () => agents.link, status.say);
  lobbyScene.scene.add(readers.group);
  const roomUi = createRoomUi(lobbyScene, () => world.store, (text, to) => agents.link.sendRequest(text, to ? { to } : {}), readers.openOwnLink, (name, data, player) => world.store.emit(checkEmit({ name, peer_id: peerOfSide(player, world.store.localPeerId), ...(data === undefined || data === null ? {} : { data }) }), true), roomPresence({ puppets: () => puppets, chat: () => agents.link.chat, bodyOf: (by) => roomPuppets.bodyOf({ by }), head: () => lobbyScene.getListenerPose().pos, isHeld: (id) => world.runtime.isHeld(id) }), browserKept(ROOM_WINDOWS_KEY));
  status.alsoInRoom(roomUi.note);
  // Personas (docs/PERSONAS.md): custom agents the two players set up together, and the approvals only the player answers.
  // Personas (docs/PERSONAS.md): custom agents the two players set up together. With them, the questions only the player answers.
  const { personas, questions } = createOwnerQuestions({ stage: lobbyScene, peer: () => link.peer, link: () => agents.link, storage: browserKeys, friendName: () => session.friendName, say: (text) => captions.show(text), recordVoice: () => voicePicker.openRecorder(), bodyOf: (convo) => agentBodies.bodyOf(convo), friendAgentSays: (body, text, named) => { if (body === undefined || !puppetView.say(body, text, performance.now(), true)) captions.onPage(named); }, threads: { list: () => agents.talkable().flatMap((t) => { const body = t.to ? agentBodies.bodyOf(t.key) : undefined; return body === undefined ? [] : [{ agent: t.key, name: t.name, body, thread: t.thread === true }]; }), say: (agent, text) => void agents.link.sendRequest(text, { to: agent }) } });
  // The conversations' windows, each owned by its agent's body (agents/body/agentWindows.ts).
  const agentWindows: AgentWindows = new AgentWindows({
    scene: lobbyScene,
    link: () => agents.link,
    on: () => agents.on,
    puppets: { get: (id) => puppets.get(id), has: (id) => puppets.has(id), moveTo: (id, to, speed) => puppets.moveTo(id, to, speed), lookAt: (id, at) => puppets.lookAt(id, at), setPose: (id, pos, rot) => puppets.setPose(id, pos, rot), remove: (id) => puppets.remove(id) },
    toggleMenu: (key) => room.arranger.toggleMenu(key),
    view: () => puppetView,
    bodies: () => agentBodies,
    talkable: () => agents.talkable(),
    talkKey: () => agents.talkKey(),
    talkTo: (key) => agents.talkTo(key),
    frontKey: () => agents.frontKey(),
    panel: {
      visible: () => aiPanel.visible,
      unread: () => hosted.news.unread,
      open: (place) => hosted.open(place),
      close: () => hosted.close(),
    },
    get personas() { return personas; },
    status: status.say,
    onLink: readers.openOwnLink,
    kept: { seat: () => session.localPeerId, store: browserKept(CHAT_WINDOWS_KEY) },
  });
  const chatPanel = agentWindows.windows;
  lobbyScene.scene.add(chatPanel.group);

  const roomPuppets = createRoomPuppets(
    {
      session,
      stage: lobbyScene,
      world,
      peer: () => link.peer,
      audio: voiceEngine,
      template: spatialTemplate,
      agents,
      players,
      friendHead: () => avatars.friendHead,
      personas: () => personas,
      pressed: (puppet) => agentWindows.pressBody(puppet),
      talk: () => talk,
      changed: () => {
        drawer.renderChat();
        world.render();
      },
    },
    handoff ? handoff.state.aiAgent : null,
  );
  const { puppets, bodies: agentBodies, view: puppetView, voices: roomVoices } = roomPuppets;

  /** The player's choice of what each of their agents speaks in, and the window it is made in (agents/voices/voicePicker.ts). */
  const voicePicker = createVoiceTools({
    stage: lobbyScene,
    link: () => agents.link,
    bodies: () => agents.talkable().flatMap((t) => { const puppet = agentBodies.bodyOf(t.key); return puppet !== undefined && puppets.has(puppet) ? [{ puppet, home: t.home ?? '', name: t.name }] : []; }),
    facing: () => { const choice = roomPuppets.talkChoice(); return agentBodies.bodyOf('key' in choice ? choice.key : (agents.talkKey() ?? '')) ?? null; },
    play: (puppet, sound) => roomVoices.sample(puppet, sound),
    voicesOn: () => roomVoices.on,
    setVoices: (on) => roomVoices.set(on),
    storage: { read: () => readStored(VOICE_CHOICES_KEY), write: (value) => writeStored(VOICE_CHOICES_KEY, value) },
    templates: () => agents.link.voiceTemplates,
    ensureMic: voice.ensureMic,
    micTrack: () => voice.track,
    ensureAudioContext: () => voiceEngine.ensureContext(),
  });
  element<HTMLButtonElement>('btn-agent-voice').onclick = () => voicePicker.toggle();
  cleanups.push(() => { voicePicker.dispose(); roomVoices.dispose(); keeping.dispose(); settings.dispose(); });
  /** The page is being left. Once, by whichever comes first: `beforeunload` takes apart what `pagehide` would look at. */
  let left = false;
  function keepForReload(): void {
    if (left) return;
    left = true;
    keeping.save();
    ruleSets.keep();
    reloadKept.keepShown(shownNow());
  }
  /** What shows through the lobby bridge, for the tab's next page or the next build. */
  const shownNow = (): Shown => ({ panel: aiPanel.place, videos: [...new Set([...agents.link.video.wanted, ...screenControls.resume])] });
  listen('pagehide', keepForReload);
  // Fetched apart: it is the flat page's Storage drawer only, and the entry chunk has no room.
  void import('./store/controls.ts').then((m) => m.wireStorageControls(captions.show));

  const sharedChats = createSharedChats({ session, scene: lobbyScene.scene, own: chatPanel, onLink: readers.openFriendLink });
  const friendChats = sharedChats.windows;

  // --- The agent the bridge itself hosts, and the panel it wrote for this player (protocol/agent-ui.md) ---

  const hosted = createHostedAgentPanel({
    link: () => agents.link,
    frontKey: agents.frontKey,
    before: handoff ? (handoff.state.aiAgent?.panel ?? null) : reloadKept.shown().panel,
    section: (callbacks) => new HostedSection(element('ai-hosted'), callbacks),
    page: { drawer: drawer.element, chat: drawer.chat, panelButton: btnAiPanel },
    gone: () => handedOver,
    inVR: () => lobbyScene.inVR,
    pose: () => lobbyScene.getListenerPose(),
    moved: () => reloadKept.keepShown(shownNow()),
    pull: (at) => wrist.pull('hosted', at),
    keptShared: () => localScreens.prefs('w-hosted').shared,
    toggleKeptShare: () => screenControls.control('w-hosted', 'share'),
    windows: agentWindows,
    renderAgent: drawer.render,
    renderSessions: drawer.renderSessions,
  });
  const aiPanel = hosted.panel;
  lobbyScene.scene.add(aiPanel.group);
  // The agent's panel and the conversations' windows share the one pointer the scene gives to a panel.
  const changes = new DeferredChangeBoard(handoff !== null, lobbyScene.scene, {
    announce: { settings: () => ({ on: comfort.settings.announce === 'on', volume: Number(comfort.settings.announceVolume) / 100 }), audio: () => (voice.paused ? null : voiceEngine.audioContext), caption: (text) => captions.show(text) },
  }, () => room.apply());
  lobbyScene.screens.elements = screenLink.shared;
  lobbyScene.agentPanel = new PanelStack(() => [aiPanel, chatPanel, friendChats, ...readers.panels, puppetView, ...changes.panels(), roomUi.panel, personas.panel, voicePicker.panel, keeping.panel, settings.panel], questions.question, (panel) => {
    if (panel !== personas.panel) personas.blur();
    if (panel !== settings.panel) settings.blur();
    if (panel !== voicePicker.panel) voicePicker.blur();
  });
  if (aiPanel.flatCanvas) element('ai-panel').replaceChildren(aiPanel.flatCanvas);
  cleanups.push(aiPanel.bindFlatPointer());
  ownMovables = () => [...screenControls.movables(), ...roomUi.movables(), ...readers.movables(), ...personas.movables(), ...voicePicker.movables(), ...keeping.movables(), ...settings.movables(), ...roomVoices.movables(), ...chatPanel.movables(), ...aiPanel.movables(), ...agentWindows.movables()];

  btnAiPanel.onclick = hosted.toggle;

  // What agents load to run in this page, the games that are saved, and the rooms behind the portals.
  const ruleSets = createRuleSets(
    {
      world,
      send: (msg) => link.peer?.sendWorld(msg),
      players: players.describe,
      puppet: roomPuppets.act,
      wake: roomPuppets.wake,
      roomUi,
      caption: captions.show,
      room,
      head: () => lobbyScene.getListenerPose().pos,
      gone: () => handedOver,
    },
    handoff && { rules: handoff.state.rules },
  );
  const { rooms } = ruleSets;
  const pictures = createAgentPictures({
    stage: lobbyScene,
    world,
    roomPuppets: roomPuppets,
    panel: aiPanel,
    hidden: () => [captions.panel.group, chatPanel.group, friendChats.group, aiPanel.group, talk.group, roomUi.hidden, ...questions.groups(), ...voicePicker.groups(), ...keeping.groups(), ...settings.groups()],
    gone: () => handedOver,
  });
  const agentSays = agentWords({
    captions,
    inVR: () => lobbyScene.inVR,
    bodyOf: roomPuppets.bodyOf,
    view: puppetView,
    noted: (from, text) => agentWindows.said(from, text),
    sessions: () => agents.link.sessions,
    reading: () => drawer.open,
  });

  /** What the link asks of the page for the agents. */
  function agentLinkOptions(): ReturnType<OwnAgentsDeps['linkOptions']> {
    return {
      store: world.store,
      settings: settings.agents,
      getPlayers: players.describe,
      listEngines: listPhysicsEngines,
      asyncOps: {
        ...createAssetOps(world.store, world.media.assets),
        ...agentWindows.logged(roomPuppets.ops, (args) => agentBodies.keyOf(roomPuppets.bodyOf(args) ?? '')),
        ...roomVoices.ops,
        ...roomPuppets.bodyOps,
        ...roomUi.ops,
        ...rooms.ops,
      },
      onTrace: (convo, pieces, reset) => agentWindows.trace(convo, pieces, reset),
      requireAssets: (change) => world.media.assets.requireKnown(change),
      onSay: personas.hears(agentSays),
      onSaying: (text, about) => roomVoices.saying(text, about),
      ...questions.link,
      takeScreenshot: pictures.ofRoom,
      onVideo: (video) => screenControls.onBridgeVideo(video),
      rules: ruleSets.saved.agentRules,
      friendBehaviors: ruleSets.friends,
      gamesFolder: ruleSets.folder,
      ...hosted.answers,
      takeUiScreenshot: pictures.ofPanel,
    };
  }
  // Before what follows, which already asks who can be talked to while it is being made.
  agents.open();
  const requestPicture = createRequestPicture({
    on: () => agents.on,
    link: () => agents.link,
    say: (text) => captions.show((aiTalkStatus.textContent = text)),
    room: () => ({ lobbyScene, world, puppets, puppetView }),
    // The panels the player reads stay in: they may be what is meant.
    hidden: () => [captions.panel.group, friendChats.group, talk.group],
  });
  cleanups.push(() => requestPicture.drop());

  /** Sends what was written on the page, about what the player rested on before they went to type it. */
  function sendWritten(text: string, sinceMs: number): { about: string | null } | false {
    const id = world.pointedAt(sinceMs);
    const sent = requestPicture.send((pictures) => agents.link.sendRequest(text, { pictures, ...(agents.target ? { to: agents.target.id } : {}), ...aboutNow(id) }));
    return sent && { about: id };
  }

  /** What goes with a request: what it is about, and where the player stands. */
  function aboutNow(id: string | null) {
    const head = players.head();
    return {
      ...(id ? { pointing_at: id } : {}),
      head: { pos: head.pos as [number, number, number], rot: head.rot as [number, number, number, number] },
    };
  }

  // --- Talking to the agent (agents/talk/agentTalk.ts), and the pictures it takes of the room ---

  /** Push-to-talk, and dictation into a text field (agents/talk/talkControl.ts). */
  const talk = createTalkControl({
    on: () => agents.on,
    link: () => agents.link,
    friends: () => friendsListenerOf(roomPuppets.talkChoice(), puppets.shown(), session.friendName, personas.friendsListener),
    address: () => {
      // The puppet that is pointed at or faced, or else the agent that was talked to before.
      const choice = roomPuppets.talkChoice();
      const chosen = choice.kind === 'pointed' || choice.kind === 'faced' ? agents.talkTo(choice.key) : null;
      const key = chosen?.key ?? agents.talkKey();
      const heard = chosen ?? agents.talkable().find((t) => t.key === key);
      return {
        heard: heardOf(choice, chosen, heard?.name ?? personasPage.targetText()),
        body: key === null ? null : (agentBodies.bodyOf(key) ?? null),
        context: {
          ...(agents.target ? { to: agents.target.id } : {}),
          ...(heard?.convo !== undefined ? { convo: heard.convo } : {}),
          ...aboutNow(world.pointedAt(performance.now())),
        },
      };
    },
    selectConvo: agents.selectConvo,
    send: (text, context) => requestPicture.send((pictures) => agents.link.sendRequest(text, { ...context, source: 'voice', pictures })),
    targetName: () => personasPage.targetText(),
    facing: () => agents.pick === 'puppet',
    timed: (stream) => monitor.timed(stream),
    voice: voiceEngine,
    micTrack: () => voice.track,
    ensureMic: voice.ensureMic,
    scene: lobbyScene,
    screens: screenControls,
    keyboard: agent,
    pointed: screenLink.pointed,
    isPanel: (id) => pinned.has(id),
    roomField: () => settings.typing() ?? voicePicker.typing() ?? personas.typing(),
    blurRoomField: () => (personas.blur(), voicePicker.blur(), settings.blur()),
    remoteField: screenLink.remoteField,
    say: captions.show,
    tellFriend: (talking) => link.peer?.sendWorld({ type: 'world_talk', on: talking }),
    gone: () => handedOver,
    listen,
    cleanup: (undo) => cleanups.push(undo),
    page: { button: element<HTMLButtonElement>('btn-ai-talk'), status: aiTalkStatus, undo: element<HTMLButtonElement>('btn-ai-undo'), clear: element<HTMLButtonElement>('btn-ai-clear-field') },
  });

  element<HTMLButtonElement>('btn-personas').onclick = () => personas.toggle();
  btnAiClear.onclick = () => {
    // Puppets that are nobody's body go with the objects; an agent's body is taken away by its own button.
    const count = world.store.size + puppets.list().filter((a) => !a.agent).length;
    const what = count === 1 ? 'the one object' : `all ${count} objects`;
    if (count > 0 && window.confirm(`Remove ${what} from the room, for both players?`)) {
      world.store.clear();
      puppets.clear();
      status.say('Cleared the room');
    }
  };

  // The link opened in a tab that already shows the lobby changes only the fragment.
  listen('hashchange', (ev) => drawer.takePairingFromAddress(ev.oldURL));

  games.table.set(games.table.on);
  lobbyScene.setLocalSeat(session.localPeerId);

  const screenLimits = createScreenLimits(session, display.settings);
  onDisplayChange = (s) => {
    world.media.visuals.setProfile(lobbyScene.graphics);
    world.view.setProfile(lobbyScene.graphics);
    captions.panel.setProfile(lobbyScene.graphics);
    link.peer?.setShareBitrateProfile(s.sendBitrate);
    screenLimits.setPolicy(s);
  };
  const monitor: DiagnosticsMonitor = new DiagnosticsMonitor({
    scene: () => lobbyScene,
    peer: () => link.peer,
    audio: () => voiceEngine.audioContext,
    ensureAudio: () => voiceEngine.ensureContext(),
    read: () => ({
      build: BUILD_ID,
      mic: voice.state,
      bridge: agents.on ? agents.link.state : null,
      friendEvents: link.friendLog.events,
      connectionEvents: link.log.events,
    }),
  });

  wrist.sync();

  function tick(dtSec: number, nowMs: number): void {
    screenLimits.update(nowMs, remoteSharing && lobbyScene.screens.remotePlaying, lobbyScene.inVR);
    const localFace = avatars.watchFace(dtSec, nowMs);
    screenLink.flushPointer(nowMs);
    avatars.send(nowMs);

    // A friend who is not in the room is not shown in it: neither their bust nor their puppets.
    const { peer } = link;
    const friendLinked = peer?.linked === true;
    puppets.setPeerAway(!friendLinked);
    avatars.updateFriend(dtSec, friendLinked);

    // Sync HRTF voice listener + remote mouth source position every frame.
    const listener = lobbyScene.getListenerPose();
    voice.update({ listener, friendMouth: avatars.friendMouth() });
    screenControls.hear();
    avatars.showFriend(listener.pos);

    wrist.update(nowMs);
    games.update({ nowMs, dtSec, head: listener.pos, friendHead: avatars.friend.object.position });

    // The clock that arriving body states are stamped with, which a headset's frame time may not be.
    const worldMs = performance.now();
    fireworks.update(worldMs);
    room.arranger.update(worldMs);
    world.interact.update(dtSec, worldMs);
    const puppetFrame = { dtSec, worldMs };
    roomPuppets.beforeStep(puppetFrame);
    world.runtime.step(dtSec, worldMs);
    roomPuppets.afterStep(puppetFrame);
    ruleSets.host.update(world.runtime.timeMs); // Without the jitter of `worldMs`, which scripts would move things by.
    world.view.update(dtSec, listener.pos);
    world.media.sounds.update();
    roomVoices.update({ held: talk.holding, heard: localFace.speaking && voice.on, friend: voice.friendPeak() });
    roomPuppets.watchSlaps(worldMs);
    voicePicker.update();
    settings.update(lobbyScene.getListenerPose().pos, nowMs);
    keeping.update(worldMs, lobbyScene.getListenerPose().pos);
    // The first frames of a session move the player to their seat.
    hosted.showAsk(lobbyScene.inVR && lobbyScene.xrFramesRendered > 5);
    aiPanel.update(worldMs);
    pinned.update(worldMs);
    changes.update(!lobbyScene.inVR || lobbyScene.xrFramesRendered > 5, worldMs);
    agentWindows.update();
    friendChats.update();
    puppetView.update(puppets.shown(), listener.pos, worldMs);
    if (peer) sharedChats.share();
    captions.panel.update(worldMs, aiPanel.obstacle);
    roomUi.update(dtSec);
    readers.update();
    screenLink.update(worldMs);
    questions.update();
    talk.update(dtSec);
  }

  /** Who is who is settled, and with it the player's side of the room. */
  function takeSeat(): void {
    if (world.store.localPeerId !== session.localPeerId) rebuildWorld();
    lobbyScene.setLocalSeat(session.localPeerId);
    games.refresh();
    // Joining is a click or key press, which is what the browser needs to start the helper.
    if (games.wanted) void helper.upkeep.startIfMissing();
  }

  /** The friend's page can hear this one: bring it up to date with how things stand here. */
  function friendArrived(): void {
    personas.peerArrived();
    sharedChats.peerArrived();
    keeping.peerArrived();
    screenLimits.send();
    backdrop.peerArrived();
    // A friend who comes in during the show sees the rest of it, from the same moment.
    fireworks.greet();
    voice.peerArrived();
    games.peerArrived();
  }

  /** The connection is about to be closed. */
  function friendLeaving(): void {
    sharedChats.peerLeft();
    puppets.peerClosed();
    roomVoices.share.peerClosed();
    personas.peerLeft();
    screenLink.peerLeft();
    keeping.peerLeft();
  }

  /** `ended`: the lobby is closed too, and not only the connection with this friend. */
  function friendLeft(ended: boolean): void {
    avatars.peerLeft();
    voice.peerLeft();
    remoteSharing = false;
    lobbyScene.screens.set('remote', []);
    if (ended) world.forgetFriend();
    games.peerLeft();
    screenControls.refreshControl();
  }

  function handleControlMessage(msg: ControlMessage): void {
    if (screenLink.receive(msg) || voice.receive(msg) || games.receive(msg) || sharedChats.receive(msg)) return;
    switch (msg.type) {
      case 'persona':
        personas.receive(msg);
        break;
      case 'sync':
        keeping.receive(msg);
        break;
      case 'layout_change':
        // Seats can no longer be changed. A build from before still can: it is put back.
        if (msg.layout !== 'co-watch') session.send({ type: 'layout_change', layout: 'co-watch' });
        break;
      case 'placement':
        room.receive(msg.items);
        break;
      case 'backdrop_change':
        backdrop.show(msg.backdrop);
        break;
      case 'fireworks':
        fireworks.receive(msg.on, msg.at_ms);
        break;
    }
  }

  /** What the friend's page says of the built things, in the order of who knows it. */
  function handleWorldMessage(msg: unknown): void {
    if (rooms.handleMessage(msg) || puppets.handleMessage(msg) || roomVoices.share.handleMessage(msg)) return;
    const { type, on } = (msg ?? {}) as { type?: unknown; on?: unknown };
    if (type === 'world_talk') {
      // The friend began or stopped speaking to their agent: their chime, from where their voice
      // comes from. Before their voice is here it has no place, and plays a little softer.
      const out = voiceEngine.peerOutput(voice.friendId);
      if (typeof on === 'boolean') playEarcon(voiceEngine.audioContext, on ? 'start' : 'stop', out, out ? 1 : 0.6);
      return;
    }
    if (world.media.assets.handleMessage(msg) || ruleSets.host.handleMessage(msg) || ruleSets.friends.handleMessage(msg)) return;
    world.store.handleMessage(msg);
    // A friend who is new, or back, hears of every body again.
    if (type === 'world_hello') {
      puppets.peerJoined();
      roomVoices.share.peerJoined();
    }
  }

  // --- UI bindings ---

  btnShare.onclick = () =>
    // Looked for without waiting, so that getDisplayMedia() runs inside the click (preserving user activation, 0 ms
    // delay, and no competing modal dialog).
    void screenControls.addWindow(helper.startForShare);

  btnRecenter.onclick = () => {
    lobbyScene.recenter();
    status.say('Height and seat recalibrated');
  };

  vr.watch();
  cleanups.push(() => vr.dispose());

  // --- Live update: swap in a newer build without dropping the connection or the VR session ---

  /** What the player reads and presses in the room. */
  function disposeWindows(): void {
    captions.panel.dispose();
    roomUi.dispose();
    questions.dispose();
    chatPanel.dispose();
    sharedChats.dispose();
    readers.dispose();
    aiPanel.dispose();
    changes.dispose();
    room.arranger.dispose();
    talk.dispose();
  }

  /** Stops this build and returns its live resources, leaving them all running. */
  function detachForHandoff(): AppHandoff {
    handedOver = true;
    // Gives the friend the player's voice back before the microphone and the connection move on.
    talk.stop();
    const autoJoinPending = door.waiting;
    const puppetsHanded = roomPuppets.stop();
    cleanups.forEach((fn) => fn());
    cleanups.length = 0;
    // Before the connection goes: letting go is something the friend's side has to hear.
    room.arranger.releaseAll();
    world.interact.releaseAll();
    const worldHandoff = world.handOver();
    const rules = ruleSets.stop();
    // Closing the link closes the panel and ends the forwarded screen, so both are noted first.
    const aiShown = shownNow();
    // The bridge has room for one page, so this one leaves before the next build connects.
    agents.close();
    const worldAssets = world.handOverAssets();
    const connection = link.handOver();
    screenSink.onEnded = () => {};
    const agentWanted = agent.enabled;
    helper.dispose();
    gameDesk.releaseAll();
    world.dispose();
    world.cache.close();
    pinned.dispose();
    screenLink.dispose();
    screenControls.dispose();
    disposeWindows();
    const scene = lobbyScene.detachForHandoff();
    games.dispose();
    avatars.dispose();
    voice.dispose();
    return {
      state: {
        ...link.state(),
        remoteSharing,
        ...voice.handOver(),
        backdrop: lobbyScene.backdropId,
        avatarSeq: avatars.handOver(),
        agentWanted,
        statusText: status.text,
        games: games.handOver(),
        autoJoinPending,
        world: worldHandoff,
        aiAgent: { ...agents.handOver(), ...aiShown, ...puppetsHanded },
        worldAssets,
        rules,
      },
      ...connection,
      localMicStream: voice.stream,
      screens: [...localScreens.all],
      screenSink,
      scene,
      releaseOld: () => lobbyScene.renderer.forceContextLoss(),
    };
  }

  /** Something is under way that a swap would cut off or lose. */
  function busyForUpdate(): boolean {
    return (
      lobbyScene.isInteracting ||
      games.busy ||
      world.holding ||
      !talk.idle ||
      personas.hearing ||
      link.busy ||
      screenControls.picking ||
      helper.busy ||
      vr.starting ||
      // Ticks in the game list are not saved until they are applied.
      (!lobbyScene.inVR && games.reviewing)
    );
  }

  const updater = createUpdater<AppHandoff>({
    ownUrl: import.meta.url,
    inVR: () => lobbyScene.inVR,
    busy: busyForUpdate,
    inUse: () => link.signaling !== null || localScreens.all.some((s) => !s.panel) || lobbyScene.inVR,
    detach: detachForHandoff,
    gone: () => handedOver,
  });
  cleanups.push(() => updater.dispose());
  if (shouldAutoUpdate(window.location.search)) cleanups.push(watchForUpdates(updater.apply, captions.show));

  /** Resumes the session handed over by the previous build. */
  async function adoptHandoff(h: AppHandoff): Promise<void> {
    games.render();
    voice.render();
    lobbyScene.restoreViewState(h.scene?.view);
    screenControls.bindSink();

    if (link.signaling) {
      link.adopt(h.peer, world.lost);
      if (!world.lost) {
        if (h.peer) {
          personas.peerArrived();
          keeping.peerArrived();
        }
        // The friend's hello came to the build before this one: what it knew of who listens is asked for by saying it.
        if (peerEngines(world.store) !== null) roomVoices.share.peerJoined();
        world.media.assets.resume(h.state.worldAssets?.serving ?? []);
      }
    }
    screenControls.render();

    if (h.state.worldAssets) world.media.sounds.restore(h.state.worldAssets.sounds);

    drawer.takePairingFromAddress();
    const shown = h.state.aiAgent?.videos ?? (h.state.aiAgent?.video ? [h.state.aiAgent.video] : []);
    screenControls.setResume([...screenControls.resume, ...shown]);
    agents.sync();

    if (h.scene?.xrSession) {
      try {
        await lobbyScene.adoptXRSession(h.scene.xrSession);
      } catch (err) {
        console.error('[vr-lobby][xr] Could not adopt the running VR session:', err);
        status.say('Update applied — press Enter VR to return to VR');
      }
    }
    h.releaseOld?.();

    try {
      await voice.restart();
    } catch (err) {
      console.warn('[vr-lobby] Audio restart after update deferred:', err);
    }

    // Game shelf: same cartridges, covers and console as before the update (nothing relaunches).
    games.adopt(h.state.games);

    helper.sync();
    screenControls.refreshControl();
    if (!world.lost && !session.connected) status.say(h.state.statusText || `Updated to build ${BUILD_ID}`);
    if (h.state.autoJoinPending) door.waitAgain();
    console.info(`[vr-lobby] Live update applied: now running build ${BUILD_ID}`);
  }

  const telemetryHud = createTelemetryHud({
    inVR: () => lobbyScene.inVR,
    peer: () => link.peer,
    voice,
    watch: link.watch,
    sample: (telemetry) => monitor.sample(telemetry),
    second: () => {
      if (remoteSharing) screenLimits.repeat();
    },
  });
  cleanups.push(() => telemetryHud.dispose());

  exposePageState({
    agents,
    agentWindows,
    avatars,
    canvas,
    captions,
    changes,
    display,
    fireworks,
    games,
    helper,
    hosted,
    link,
    localScreens,
    monitor,
    personasPage,
    pictures,
    roomPuppets: roomPuppets,
    room,
    roomUi,
    ruleSets,
    screenLimits,
    stage: lobbyScene,
    talk,
    updater,
    voice,
    voicePicker,
    world,
  });

  // The panels that stood in the room stand there again.
  pinned.restore();

  if (handoff) {
    void adoptHandoff(handoff).catch((err) => {
      console.error('[vr-lobby] Could not resume after live update; reloading:', err);
      window.location.reload();
    });
  } else {
    games.render();
    // As they were before the page was reloaded: the microphone, and the screens of the bridge once it is there.
    voice.render();
    screenControls.setResume(reloadKept.shown().videos);
    // The game shelf was on last time: reconnect to the helper if it is still running. If it is
    // not, joining the lobby (a click or key press) starts it.
    if (games.wanted) helper.sync();
    drawer.takePairingFromAddress();

    door.openFromAddress();
    // Joining as the guest has made a new link and connected it already.
    if (agents.link.state === 'off') agents.sync();
  }

  listen('beforeunload', () => {
    keepForReload();
    talk.stop();
    link.close();
    agent.disconnect();
    avatars.dispose();
    voice.dispose();
    ruleSets.host.dispose();
    agents.close();
    world.dispose();
    disposeWindows();
    lobbyScene.dispose();
    games.dispose();
  });
}

// A build that takes this one's place waits for this too, before it is mounted.
await bootKept();
keepNetLimits(readStored, writeStored);
if (!isHotLoading()) {
  mountApp(takeHandoff<AppHandoff>());
}
