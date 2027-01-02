/**
 * What the page is doing, for automated tests and for looking into a fault from the browser's console:
 * `__vrLobbyDiag()`. Nothing of the lobby itself reads it.
 */
import { Vector3 } from 'three';
import type { HostedAgentPanel } from '../agentUi/hostedAgentPanel.ts';
import type { Connection } from '../app/connection.ts';
import type { PlayerVoice } from '../audio/playerVoice.ts';
import type { AudioZones } from '../audio/audioZones.ts';
import type { PlayerAvatars } from '../app/playerAvatars.ts';
import type { DeferredChangeBoard } from '../changes/deferredBoard.ts';
import type { Games } from '../games/games.ts';
import { BUILD_ID } from '../live/hotUpdate.ts';
import type { FileShareDoor } from '../fileShare/door.ts';
import type { Plugins } from '../plugins/door.ts';
import type { createRoomPlacements } from '../place/room.ts';
import type { DisplaySettings } from '../scene/displaySettings.ts';
import type { Fireworks } from '../scene/fireworks/door.ts';
import type { LobbyScene } from '../scene/lobbyScene.ts';
import type { LocalScreens } from '../screen/localScreens.ts';
import type { PcHelper } from '../screen/pcHelper.ts';
import type { createScreenLimits } from '../screen/screenLimits.ts';
import type { MenuTarget } from '../xr/wristMenu.ts';
import type { PuppetSpec } from '../world/puppets/puppets.ts';
import type { createAgentPictures } from '../agents/agentPictures.ts';
import type { AgentWindows } from '../agents/body/agentWindows.ts';
import type { BuiltWorld } from '../world/builtWorld.ts';
import type { Captions } from '../world/captions.ts';
import type { OwnAgents } from '../agents/ownAgents.ts';
import type { createPersonasPage } from '../persona/personasPage.ts';
import type { RoomPuppets } from '../world/puppets/roomPuppets.ts';
import type { createRoomUi } from '../world/roomUi.ts';
import type { createRuleSets } from '../world/rules/ruleSets.ts';
import type { createTalkControl } from '../agents/talk/talkControl.ts';
import type { createVoiceTools } from '../agents/voices/voiceTools.ts';
import type { DiagnosticsMonitor } from './monitor.ts';

export interface PageParts {
  agents: OwnAgents;
  agentWindows: AgentWindows;
  avatars: PlayerAvatars;
  canvas: HTMLCanvasElement;
  captions: Captions;
  changes: DeferredChangeBoard;
  display: { readonly settings: DisplaySettings };
  fireworks: Fireworks;
  games: Games;
  helper: PcHelper;
  hosted: HostedAgentPanel;
  link: Connection;
  localScreens: LocalScreens;
  monitor: DiagnosticsMonitor;
  personasPage: ReturnType<typeof createPersonasPage>;
  plugins: Plugins;
  fileShare: FileShareDoor;
  pictures: ReturnType<typeof createAgentPictures>;
  roomPuppets: RoomPuppets;
  room: ReturnType<typeof createRoomPlacements>;
  roomUi: ReturnType<typeof createRoomUi>;
  ruleSets: ReturnType<typeof createRuleSets>;
  screenLimits: ReturnType<typeof createScreenLimits>;
  stage: LobbyScene;
  talk: ReturnType<typeof createTalkControl>;
  updater: { apply(): Promise<boolean> };
  voice: PlayerVoice;
  audioZones?: AudioZones;
  voicePicker: ReturnType<typeof createVoiceTools>;
  world: BuiltWorld;
}

export function exposePageState(parts: PageParts): void {
  const {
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
    roomPuppets,
    room,
    roomUi,
    plugins,
    fileShare,
    ruleSets,
    screenLimits,
    stage,
    talk,
    updater,
    voice,
    audioZones,
    voicePicker,
    world,
  } = parts;
  (window as unknown as { __vrLobbyDiag?: () => unknown }).__vrLobbyDiag = () => ({
    buildId: BUILD_ID,
    inVR: stage.inVR,
    xrFramesRendered: stage.xrFramesRendered,
    xrPoseFramesRendered: stage.xrPoseFramesRendered,
    xrDiagnostics: stage.xrDiagnostics,
    baseLayerName: stage.baseLayerName,
    graphics: stage.graphics.id,
    display: display.settings,
    render: { ...stage.renderer.info.render },
    xrRigPose: stage.xrRigPose,
    seatLocalHead: stage.getSeatLocalHead(),
    remoteAvatarPosition: avatars.friend.object.position.toArray(),
    remoteAvatarVisible: avatars.friend.object.visible,
    headWorld: stage.getListenerPose().pos.toArray(),
    headForward: stage.getListenerPose().forward.toArray(),
    localHands: stage.localHandModes,
    remoteHands: avatars.friend.getHandModes?.() ?? { left: 'hidden', right: 'hidden' },
    remoteVoicePeak: voice.friendPeak(),
    voice: voice.diagnostics(),
    peerState: link.peer?.connectionState ?? 'none',
    /** Where the connection with the friend stands and what happened to it (diag/link.watch.ts, diag/connectionLog.ts). */
    connection: { ...link.watch.summary(), events: link.log.events, text: link.watch.text() },
    agentState: helper.client.state,
    controllable: [...stage.screens.controllable],
    screenPositions: stage.screens.positions(),
    screens: localScreens.all.map((s) => ({ id: s.id, label: s.label, ...localScreens.prefs(s.id) })),
    backdrop: stage.backdropId, backdropBaked: stage.backdropBaked,
    wristMenu: stage.wristMenuSide,
    /** The lobby's own table and boards are there. */
    furnished: stage.furnished,
    elements: [...roomUi.elements()].map((e) => ({ title: e.title, shared: e.shared, placement: e.placement(), canvas: [e.picture()?.canvas.width ?? 0, e.picture()?.canvas.height ?? 0] })),
    role: link.role,
    gameShelf: games.diagnostics(),
    tools: { gameTable: games.table.on, deskVisible: games.table.desk.group.visible, ...games.menuText(), ...helper.upkeep.menuText() },
    wristMenuTarget: (target: MenuTarget) => stage.wristMenuTarget(target),
    /** The hosted agent's panel, for finding its buttons from automated tests. */
    aiPanel: hosted.panel,
    summaryBoard: changes.summaryBoard,
    /** The desk itself, for driving grabs from automated tests. */
    gameDesk: games.table.desk,
    world: {
      entities: world.store.size,
      /** The engine running now; `none` while the room's is loading for the first time. */
      engine: world.runtime.engine,
      engineState: world.engineState,
      /** `pick`: how the talk control finds whom it is for; `nextPick` is the wrist menu's button, for automated tests. */
      link: { state: agents.link.state, agents: agents.link.agents, list: agents.link.agentList, target: agents.target, pick: agents.pick, nextPick: personasPage.cycle },
      chat: { messages: agents.link.chat, panel: agentWindows.windows.visible },
      /** Agents with a body, and the means to give the conversation that is talked to one, for automated tests. */
      actors: { shown: roomPuppets.puppets.shown(), spawn: (spec: PuppetSpec) => roomPuppets.puppets.spawn(spec).id, bodies: Object.fromEntries(roomPuppets.bodies.entries()), without: roomPuppets.bodies.without, keeper: roomPuppets.bodies, eyeContact: roomPuppets.eyeContact.with, windows: agentWindows.diag(), menu: room.arranger.menuFor, call: () => agentWindows.callBody(agents.frontKey()) },
      voice: { speaking: roomPuppets.voices.agentVoice.speaking, context: voice.engine.audioContext?.state ?? null, on: roomPuppets.voices.on, friendListens: roomPuppets.voices.share.friendListens, speak: roomPuppets.voices.speakOp, pause: (puppet: string, own: boolean) => roomPuppets.voices.pressPause(puppet, own), picker: { open: voicePicker.picker.open, choices: voicePicker.picker.choices, model: voicePicker.picker.model(), actions: voicePicker.picker.actions, bridge: agents.link.voices.state } },
      hosted: { agent: agents.link.hostedAgent, change: agents.link.agentChange, panel: hosted.panel.visible, unread: hosted.news.unread },
      video: { sources: agents.link.video.sources.map((s) => s.id), wanted: agents.link.video.wanted, shown: localScreens.all.some((s) => s.forwarded) },
      ids: Array.from(world.store.entities(), (e) => e.id),
      caption: captions.panel.visible,
      assets: {
        ...world.media.assets.summary(),
        list: world.media.assets.list().assets,
        shown: world.media.visuals.shown,
        playing: world.media.sounds.playingIds,
        transferred: world.media.assets.transferred,
        persistent: world.cache.persistent,
        /** On the GPU, the whole scene's. */
        memory: { ...stage.renderer.info.memory },
      },
      talk: { ...talk.snapshot(), choice: roomPuppets.talkChoice() },
      screenshots: { ...pictures.shots },
      rules: { sets: ruleSets.host.list(), friend: ruleSets.host.friendSets(), copies: ruleSets.host.copies() },
      audioZones: audioZones?.state() ?? null,
    },
    /** The world itself, for reading and driving it from automated tests. */
    worldStore: world.store,
    /** Its games, rule sets and gizmo, and what is kept of it, for the same (scripts/check-room-cycles.mjs). */
    roomCheck: { games: ruleSets.saved, rules: () => ruleSets.host, arranger: room.arranger, keeping: world.keeping, media: () => world.media, fireworks, rooms: ruleSets.rooms, plugins, fileShare, windows: roomUi.ops },
    /** Page coordinates of a cartridge (`owner:appId`) in the flatscreen view, for automated tests. */
    cartClientXY: (key: string) => {
      const cart = games.table.desk.snapshot.find((c) => c.key === key);
      if (!cart) return null;
      const p = new Vector3().fromArray(cart.position).project(stage.camera);
      const rect = canvas.getBoundingClientRect();
      return { x: rect.left + ((p.x + 1) / 2) * rect.width, y: rect.top + ((1 - p.y) / 2) * rect.height };
    },
    screenLimits: screenLimits.limits,
    describeScreens: () => stage.screens.describe(stage.camera, canvas.getBoundingClientRect()),
    getTelemetry: () => link.peer?.getTelemetry() ?? null,
    diagnostics: () => monitor.view,
    applyUpdate: () => updater.apply(),
  });
}
