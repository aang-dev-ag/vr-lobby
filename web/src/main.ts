import './style.css';
import {
  SpatialTemplate,
} from './avatar/index.ts';
import { createPlayerVoice } from './audio/playerVoice.ts';
import { createAudioZones } from './audio/audioZones.ts';
import { zoneOutput } from './audio/zoneBus.ts';
import {
  BUILD_ID,
  createPageBoot,
  isHotLoading,
  shouldAutoUpdate,
  takeHandoff,
  watchForUpdates,
} from './live/hotUpdate.ts';
import { createFriendEvents } from './app/friendEvents.ts';
import { createPlayerAvatars } from './app/playerAvatars.ts';
import { createStatusLine } from './app/statusLine.ts';
import { wristMenuOf } from './app/wristMenu.ts';
import { createWristPanels } from './app/wristPanels.ts';
import { createBackdropChoice } from './scene/backdropChoice.ts';
import { createSharedChats } from './agents/chat/sharedChats.ts';
import { createScreenLimits } from './screen/screenLimits.ts';
import { createTelemetryHud } from './diag/telemetryHud.ts';
import { createHandover } from './live/handover.ts';
import { createVrButton } from './xr/vrButton.ts';
import { useLobbyStorage } from './net/tailcatSignaling.ts';
import { createConnection } from './app/connection.ts';
import { createLobbyDoor } from './app/lobbyDoor.ts';
import { createGames } from './games/games.ts';
import { createPcHelper } from './screen/pcHelper.ts';
import { element } from './ui/dom.ts';
import { createFlatHudGate } from './ui/flatHudGate.ts';
import { knowPlayers, peerOfSide } from './ui/guest.ts';
import { createLocalScreenControls } from './screen/localScreenControls.ts';
import { createLocalScreens, handedScreens } from './screen/localScreens.ts';
import { LobbyScene } from './scene/lobbyScene.ts';
import { DISPLAY_SETTINGS_KEY, type DisplaySettings } from './scene/displaySettings.ts';
import { createFireworks } from './scene/fireworks/door.ts';
import { readStored, writeStored } from './storedSettings.ts';
import { keepNetLimits } from './net/limits.ts';
import { createPlayerSettings } from './app/playerSettings.ts';
import { adoptOldSettings, bootKept, browserKeys } from './store/kept.ts';
import { DiagnosticsMonitor } from './diag/monitor.ts';
import { DeferredChangeBoard } from './changes/deferredBoard.ts';
import { createRoomPlacements } from './place/room.ts';
import { createFileShareDoor } from './fileShare/door.ts';
import { createPlugins } from './plugins/door.ts';
import { onRoom } from './shared/roomNow.ts';
import { createScreenLink } from './screen/screenLink.ts';
import { createAskAgents } from './agents/talk/askAgents.ts';
import { createPersonasPage } from './persona/personasPage.ts';
import { createReaderWindows } from './world/readerWindows.ts';
import type { Movable } from './ui/movable.ts';
import { createAssetOps } from './world/assets/assetOps.ts';
import { panelSessions } from './agents/agentChat.ts';
import { VOICE_CHOICES_KEY } from './agents/voices/choices.ts';
import { createVoiceTools } from './agents/voices/voiceTools.ts';
import { roomPresence } from './world/roomPresence.ts';
import { AgentWindows } from './agents/body/agentWindows.ts';
import { createTalkPanels } from './agents/talks/door.ts';
import { PanelStack } from './scene/panelStack.ts';
import { hostedPanelSource } from './agentUi/hostedPanelSource.ts';
import { createHostedAgentPanel } from './agentUi/hostedAgentPanel.ts';
import { HostedSection } from './agentUi/hostedSection.ts';
import { agentWords, createCaptions } from './world/captions.ts';
import { createOwnAgents, type OwnAgentsDeps } from './agents/ownAgents.ts';
import { createAgentsDrawer } from './agents/agentsDrawer.ts';
import { createPlayersInRoom } from './world/playersInRoom.ts';
import { createRoomPuppets } from './world/puppets/roomPuppets.ts';
import { createAgentPictures } from './agents/agentPictures.ts';
import { createRoomUi } from './world/roomUi.ts';
import { createOwnerQuestions } from './approval/ownerQuestions.ts';
import { listPhysicsEngines } from './world/physics/registry.ts';
import { createBuiltWorld } from './world/builtWorld.ts';
import { createRuleSets } from './world/rules/ruleSets.ts';
import type { AppHandoff } from './live/pageHandoff.ts';
import { createReloadKept, type Shown } from './live/reloadKept.ts';
import { browserKept, CHAT_WINDOWS_KEY, ROOM_WINDOWS_KEY } from './live/keptStore.ts';
import { checkEmit } from './world/rules/tableRules.ts';
import type { RulesSnapshot } from './world/rules/types.ts';
import { combineInteractables } from './world/worldInteract.ts';

export { HANDOFF_CONTRACT } from './live/hotUpdate.ts';

const FORWARDED_MOUSE_KEY = 'vr-lobby.forwardedMouse';
const SCREENS_KEY = 'vr-lobby.screens';

export function mountApp(handoff: AppHandoff | null = null): void {
  const pageBoot = createPageBoot(handoff !== null);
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
        arrived: (chatTrace) => friend.arrived(chatTrace),
        bye: () => {
          personas.peerLeft();
          keeping.peerLeft();
        },
        closing: () => friend.leaving(),
        closed: (ended) => friend.left(ended),
        inviteChanged: door.inviteChanged,
        opened: (transport) => door.opened(transport),
        control: (msg) => friend.control(msg),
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
        onWorldMessage: (msg) => friend.said(msg),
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

  const audioZones = createAudioZones({
    store: () => world.store,
    poseOf: (id, outPos, outRot) => {
      const obj = world.view.objectFor(id);
      if (!obj) return false;
      outPos[0] = obj.position.x;
      outPos[1] = obj.position.y;
      outPos[2] = obj.position.z;
      outRot[0] = obj.quaternion.x;
      outRot[1] = obj.quaternion.y;
      outRot[2] = obj.quaternion.z;
      outRot[3] = obj.quaternion.w;
      return true;
    },
    onMicMuteChange: (muted) => voice.setZoneMuted(muted),
  });
  cleanups.push(() => audioZones.dispose());
  const voice = createPlayerVoice(
    {
      session,
      kept: reloadKept,
      attach: (track) => link.peer?.attachLocalVoiceTrack(track),
      follow: (stream, context) => avatars.follow(stream, context),
      games: () => games,
      gamesChanged: () => helper.sync(),
      onContext: (ctx) => audioZones.attach(ctx),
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
    elements: () => [...roomUi.elements(), ...aiPanel.elements(), ...readers.elements(), ...personas.elements(), ...talkPanels.elements()],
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
    elements: () => [...screenLink.shared.screens, ...(plugins.part?.host.screens() ?? [])],
    // A pulled panel is painted again with who sees it.
    shareChanged: (id) => {
      if (pinned.has(id)) pinned.repaint(id);
    },
    settingsOptions: (id) => settings.screenOptions(id),
    helperConnects: () => helper.connects,
    syncHelper: helper.sync,
    status: status.say,
    sink: screenSink,
    // A forwarded screen of the build before this one is asked for again.
    resume: handed.flatMap((s) => (s.sourceId === undefined ? [] : [s.sourceId])),
    page: { share: btnShare, list: screenList, bridgeRow: aiVideo, bridgeList: aiVideoList, gone: () => handedOver },
  });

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
    isElsewhere: (key) => agentBodies.isElsewhere(key),
    bring: (key) => void agentWindows.bring(key),
    comesBack: (key) => agentBodies.comesBack(key),
    dismiss: (key) => agentWindows.putAway(key),
    personas: () => personas,
    windows: () => ({ openChat: (c) => agentWindows.openChat(c), isChatOpen: (c) => agentWindows.isChatOpen(c), callHere: (c) => agentWindows.callBody(c), stop: (c) => agentWindows.stop(c), resume: (c) => agentWindows.resume(c), isPaused: (c) => agentWindows.isPaused(c), hasPanel: (c) => agentWindows.hasPanel(c), togglePanel: (c) => agentWindows.togglePanelFor(c) }),
  });

  const wrist = createWristPanels({
    session,
    stage: () => lobbyScene,
    screens: localScreens,
    ...wristMenuOf(() => ({ session, voice, talk, settings, personasPage, requestPicture, monitor })),
    source: (view) => (view === 'hosted' ? hostedPanelSource(aiPanel) : settings.panelSource(view)),
    changed: () => screenControls.render(),
    say: status.say,
  });
  const { pinned } = wrist;

  let onDisplayChange: ((s: DisplaySettings) => void) | null = null;
  /** The fireworks show in the sky, which either player starts for both. */
  const fireworks = createFireworks(lobbyScene.scene, () => (void voiceEngine.ensureContext(), voiceEngine.audioContext), (on, at_ms) => session.send({ type: 'fireworks', on, at_ms }), () => wrist.poke(), () => backdrop.nightSky(), (text) => captions.show(text), (ctx) => zoneOutput(ctx, 'world'));
  // Every setting of this player (docs/CONFIG.md): the wrist menu, the config menu and their agents read it.
  const { comfort, display, settings } = createPlayerSettings({
    stage: lobbyScene,
    voice,
    wrist,
    fireworks,
    helper,
    screens: localScreens,
    screenControls,
    say: status.say,
    friendHere: () => session.connected,
    movables: () => ownMovables(),
    displayChanged: (chosen) => onDisplayChange?.(chosen),
    parts: () => ({ agents, backdrop, games, monitor, personas, questions, readers, roomVoices, ruleSets, voicePicker }),
  });
  element<HTMLButtonElement>('btn-config').onclick = () => settings.toggle();
  element<HTMLButtonElement>('btn-setup').onclick = () => settings.open('setup');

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
  lobbyScene.furniture.add(gameDesk.group);

  // Everything the player can move has one gizmo, with its menu (place/). What both see stays where either put it.
  let ownMovables = (): readonly Movable[] => [];
  const room = createRoomPlacements({
    storage: { getItem: readStored, setItem: writeStored },
    scene: lobbyScene,
    desk: gameDesk,
    deskShown: () => games.table.on && lobbyScene.furnished,
    putDeskAway: () => games.table.toggle(),
    own: () => ownMovables(),
    board: () => (lobbyScene.furnished ? changes.board : null),
    summaryBoard: () => (lobbyScene.furnished ? changes.summaryBoard : null),
    localPeerId: () => session.localPeerId,
    world: () => world,
    onGrab: (id) => puppets.taken(id),
    send: (msg) => session.send(msg),
    zoneBypass: audioZones.bypass,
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

  /** What can be pointed at and grabbed: whatever the agents made, and the table while it is there, or what a plugin has in its room. */
  function setInteractable(): void {
    const place = plugins.part?.host.interactable ?? (games.table.on && lobbyScene.furnished ? gameDesk : null);
    lobbyScene.interactable = place ? combineInteractables(place, world.interact) : world.interact;
  }

  const players = createPlayersInRoom({
    session,
    template: spatialTemplate,
    stage: lobbyScene,
    friend: () => (avatars.friendHead !== null && link.peer?.linked === true ? { head: avatars.friendHead, hands: avatars.friendHands } : null),
    connection: () => link.watch.summary(),
    puppets: () => roomPuppets.describeShown({ local: session.localPeerId, remote: session.remotePeerId }),
    entities: () => world.store.entities(),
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
    hasBodies: () => roomPuppets.bodies.size > 0 || roomPuppets.bodies.anyToCall,
    callBody: () => agentWindows.callBody(agents.frontKey()),
    traceOf: (convo) => agentWindows.traceOf(convo),
    openLink: (...opened) => readers.openOwnLink(...opened),
    send: (text, sinceMs) => sendWritten(text, sinceMs),
    gone: () => handedOver,
  });
  const captions = createCaptions(lobbyScene, () => aiPanel.obstacle);
  cleanups.push(() => captions.stop());
  // Windows, ready-made objects and notices in the room; what an agent's window asks goes to that agent.
  const readers = createReaderWindows(lobbyScene, () => agents.link, status.say);
  lobbyScene.scene.add(readers.group);
  const roomUi = createRoomUi(lobbyScene, () => world.store, (text, to) => agents.link.sendRequest(text, to ? { to } : {}), readers.openOwnLink, (name, data, player) => world.store.emit(checkEmit({ name, peer_id: peerOfSide(player, world.store.localPeerId), ...(data === undefined || data === null ? {} : { data }) }), true), roomPresence({ puppets: () => puppets, chat: () => agents.link.chat, bodyOf: (by) => roomPuppets.bodyOf({ by }), head: () => lobbyScene.getListenerPose().pos, isHeld: (id) => world.runtime.isHeld(id) }), browserKept(ROOM_WINDOWS_KEY), () => audioZones.gainFor('screens'));
  status.alsoInRoom(roomUi.note);
  // Personas (docs/PERSONAS.md): custom agents the two players set up together, and the approvals only the player answers.
  // Personas (docs/PERSONAS.md): custom agents the two players set up together. With them, the questions only the player answers.
  const { personas, questions } = createOwnerQuestions({ stage: lobbyScene, peer: () => link.peer, link: () => agents.link, storage: browserKeys, friendName: () => session.friendName, say: (text) => captions.show(text), recordVoice: () => voicePicker.openRecorder(), windows: () => ({ openChat: (c) => agentWindows.openChat(c), isChatOpen: (c) => agentWindows.isChatOpen(c), callHere: (c) => agentWindows.callBody(c), stop: (c) => agentWindows.stop(c), resume: (c) => agentWindows.resume(c), isPaused: (c) => agentWindows.isPaused(c), hasPanel: (c) => agentWindows.hasPanel(c), togglePanel: (c) => agentWindows.togglePanelFor(c) }), bodyOf: (convo) => agentBodies.bodyOf(convo), friendAgentSays: (body, text, named) => { if (body === undefined || !puppetView.say(body, text, performance.now(), true)) captions.onPage(named); }, threads: { list: () => agents.talkable().flatMap((t) => { const body = t.to ? agentBodies.bodyOf(t.key) : undefined; return body === undefined ? [] : [{ agent: t.key, name: t.name, body, thread: t.thread === true }]; }), say: (agent, text) => void agents.link.sendRequest(text, { to: agent }) } });
  const talkPanels = createTalkPanels({
    scene: lobbyScene.scene,
    getListenerPose: () => lobbyScene.getListenerPose(),
    over: (who, out) => roomPuppets.hangPanel(who, out),
    hanging: () => [...chatPanel.hanging(), ...friendChats.hanging()],
  });
  cleanups.push(() => talkPanels.dispose());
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
    talks: talkPanels.of,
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
  const shownNow = (): Shown => ({ panel: aiPanel.place, elsewhere: [...hosted.elsewhere], videos: [...new Set([...agents.link.video.wanted, ...screenControls.resume])] });
  listen('pagehide', keepForReload);
  // Fetched apart: it is the flat page's Storage drawer only, and the entry chunk has no room.
  void import('./store/controls.ts').then((m) => m.wireStorageControls(captions.show));

  const sharedChats = createSharedChats({ session, scene: lobbyScene.scene, own: chatPanel, onLink: readers.openFriendLink, over: (puppet, out) => puppetView.hangPanel(puppet, false, out) });
  const friendChats = sharedChats.windows;

  // --- The agent the bridge itself hosts, and the panel it wrote for this player (protocol/agent-ui.md) ---

  const hosted = createHostedAgentPanel({
    link: () => agents.link,
    frontKey: agents.frontKey,
    before: handoff ? (handoff.state.aiAgent?.panel ?? null) : reloadKept.shown().panel,
    elsewhere: reloadKept.shown().elsewhere ?? [],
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
  const changes = new DeferredChangeBoard(handoff !== null, lobbyScene.furniture, {
    announce: { settings: () => ({ on: comfort.settings.announce === 'on', volume: Number(comfort.settings.announceVolume) / 100 }), audio: () => (voice.paused ? null : voiceEngine.audioContext), caption: (text) => captions.show(text) },
  }, () => room.apply());
  lobbyScene.screens.elements = screenLink.shared;
  lobbyScene.agentPanel = new PanelStack(() => [aiPanel, chatPanel, friendChats, ...readers.panels, puppetView, ...(lobbyScene.furnished ? changes.panels() : []), ...(plugins.part?.panels() ?? []), ...(fileShare.part?.panels() ?? []), ...talkPanels.panels(), roomUi.panel, personas.panel, voicePicker.panel, keeping.panel, settings.panel], questions.question, (panel) => {
    if (panel !== personas.panel) personas.blur();
    if (panel !== settings.panel) settings.blur();
    if (panel !== voicePicker.panel) voicePicker.blur();
  });
  if (aiPanel.flatCanvas) element('ai-panel').replaceChildren(aiPanel.flatCanvas);
  cleanups.push(aiPanel.bindFlatPointer());
  ownMovables = () => [...screenControls.movables(), ...roomUi.movables(), ...readers.movables(), ...personas.movables(), ...voicePicker.movables(), ...keeping.movables(), ...settings.movables(), ...(plugins.part?.movables() ?? []), ...(fileShare.part?.movables() ?? []), ...talkPanels.movables(), ...roomVoices.movables(), ...chatPanel.movables(), ...aiPanel.movables(), ...agentWindows.movables()];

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
  /** What stands in the lobby itself is there or not: in another room, and in one that a plugin has furnished. */
  function surroundingsChanged(): void {
    setInteractable();
    if (lobbyScene.furnished) room.apply();
  }
  lobbyScene.furniture.visible = rooms.current() === 'lobby';
  cleanups.push(onRoom((entered) => {
    lobbyScene.furniture.visible = entered === 'lobby';
    surroundingsChanged();
    screenControls.render();
  }));
  const fileShare = createFileShareDoor({ session, stage: lobbyScene, peer: () => link.peer, say: captions.show });
  cleanups.push(() => fileShare.dispose());
  element<HTMLButtonElement>('btn-files').onclick = fileShare.toggle;
  // Places from the players' own files, each with its own surroundings (docs/PLUGINS.md).
  const plugins = createPlugins({
    session,
    stage: lobbyScene,
    peer: () => link.peer,
    rooms: () => rooms,
    world: () => world.store,
    audio: () => voiceEngine.ensureContext(),
    say: captions.show,
    changed: surroundingsChanged,
    screensChanged: () => screenControls.share(),
    sharing: fileShare.ready.then((part) => part.files),
  });
  cleanups.push(() => plugins.dispose());
  element<HTMLButtonElement>('btn-plugins').onclick = plugins.toggle;
  const pictures = createAgentPictures({
    stage: lobbyScene,
    world,
    roomPuppets,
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
      pageBoot,
      store: world.store,
      settings: settings.agents,
      getPlayers: players.describe,
      listEngines: listPhysicsEngines,
      asyncOps: {
        ...createAssetOps(world.store, world.media.assets),
        ...agentWindows.logged(roomPuppets.ops, (args) => agentBodies.keyOf(roomPuppets.bodyOf(args) ?? '')),
        ...roomVoices.ops,
        ...fileShare.ops,
        ...roomPuppets.bodyOps,
        ...roomUi.ops,
        ...talkPanels.ops,
        ...roomPuppets.roomOps(rooms.ops),
      },
      onTrace: (convo, pieces, reset) => (agentWindows.trace(convo, pieces, reset), drawer.renderChat()),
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
  const { requestPicture, talk, write: sendWritten } = createAskAgents({
    agents,
    roomPuppets,
    bring: (key) => agentWindows.bring(key),
    world,
    players,
    stage: lobbyScene,
    voice,
    friendName: () => session.friendName,
    friendsListener: personas.friendsListener,
    hidden: () => [captions.panel.group, friendChats.group],
    timed: (stream) => monitor.timed(stream),
    screens: screenControls,
    keyboard: agent,
    pointed: screenLink.pointed,
    isPanel: (id) => pinned.has(id),
    roomField: () => settings.typing() ?? voicePicker.typing() ?? personas.typing(),
    blurRoomField: () => (personas.blur(), voicePicker.blur(), settings.blur()),
    remoteField: screenLink.remoteField,
    targetName: () => personasPage.targetText(),
    say: captions.show,
    tellFriend: (talking) => link.peer?.sendWorld({ type: 'world_talk', on: talking }),
    gone: () => handedOver,
    listen,
    cleanup: (undo) => cleanups.push(undo),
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
  const friend = createFriendEvents({
    session,
    avatars,
    backdrop,
    fireworks,
    games,
    keeping,
    personas,
    plugins,
    room,
    roomPuppets,
    ruleSets,
    screenControls,
    screenLimits,
    screenLink,
    sharedChats,
    voice,
    world,
    screensGone: () => {
      remoteSharing = false;
      lobbyScene.screens.set('remote', []);
    },
  });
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
    audioZones.update(listener.pos);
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
    plugins.part?.update(dtSec, worldMs);
    fileShare.part?.update();
    // The first frames of a session move the player to their seat.
    hosted.showAsk(lobbyScene.inVR && lobbyScene.xrFramesRendered > 5);
    aiPanel.update(worldMs);
    pinned.update(worldMs);
    changes.update(!lobbyScene.inVR || lobbyScene.xrFramesRendered > 5, worldMs);
    agentWindows.update();
    friendChats.update(listener.pos);
    // Before the puppets: over one with a panel only its name is drawn.
    talkPanels.update();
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

  const handover = createHandover({
    ownUrl: import.meta.url,
    agents,
    agentWindows,
    avatars,
    captions,
    changes,
    door,
    drawer,
    games,
    helper,
    hosted,
    link,
    localScreens,
    personas,
    plugins,
    questions,
    readers,
    room,
    roomPuppets,
    roomUi,
    ruleSets,
    screenControls,
    screenLink,
    screenSink,
    sharedChats,
    stage: lobbyScene,
    status,
    talk,
    voice,
    vr,
    world,
    wrist,
    remoteSharing: () => remoteSharing,
    shownNow,
    cleanUp: () => {
      cleanups.forEach((fn) => fn());
      cleanups.length = 0;
    },
    stopped: () => {
      handedOver = true;
    },
    gone: () => handedOver,
  });
  const { updater } = handover;
  cleanups.push(() => updater.dispose());
  if (shouldAutoUpdate(window.location.search)) cleanups.push(watchForUpdates(updater.apply, captions.show));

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

  // Nothing of the lobby needs it, so it does not hold the page up.
  const pageState = {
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
    plugins,
    fileShare,
    roomPuppets,
    room,
    roomUi,
    ruleSets,
    screenLimits,
    stage: lobbyScene,
    talk,
    updater,
    voice,
    audioZones,
    voicePicker,
    world,
  };
  let replaced = false;
  cleanups.push(() => (replaced = true));
  void import('./diag/pageState.ts').then(({ exposePageState }) => replaced || exposePageState(pageState), (err: unknown) => console.warn('[vr-lobby] no page state:', err));

  // The panels that stood in the room stand there again.
  pinned.restore();

  if (handoff) {
    void handover.adopt(handoff).catch((err) => {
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
    plugins.dispose();
    talk.stop();
    link.close();
    agent.disconnect();
    avatars.dispose();
    audioZones.dispose();
    voice.dispose();
    ruleSets.host.dispose();
    agents.close();
    world.dispose();
    handover.disposeWindows();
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
