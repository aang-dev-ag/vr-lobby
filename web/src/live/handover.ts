/**
 * This build hands the running page to the next one, and takes it from the one before, without dropping the connection
 * or the VR session: when a swap has to wait, what is stopped and in which order, and how it is picked up again.
 * What is handed over is in pageHandoff.ts, the swap itself in updater.ts.
 */
import type { HostedAgentPanel } from '../agentUi/hostedAgentPanel.ts';
import type { AgentWindows } from '../agents/body/agentWindows.ts';
import type { createSharedChats } from '../agents/chat/sharedChats.ts';
import type { createAgentsDrawer } from '../agents/agentsDrawer.ts';
import type { OwnAgents } from '../agents/ownAgents.ts';
import type { createAskAgents } from '../agents/talk/askAgents.ts';
import type { Connection } from '../app/connection.ts';
import type { LobbyDoor } from '../app/lobbyDoor.ts';
import type { PlayerAvatars } from '../app/playerAvatars.ts';
import type { StatusLine } from '../app/statusLine.ts';
import type { createWristPanels } from '../app/wristPanels.ts';
import type { createOwnerQuestions } from '../approval/ownerQuestions.ts';
import type { PlayerVoice } from '../audio/playerVoice.ts';
import type { DeferredChangeBoard } from '../changes/deferredBoard.ts';
import type { Games } from '../games/games.ts';
import type { createRoomPlacements } from '../place/room.ts';
import type { Plugins } from '../plugins/door.ts';
import type { LobbyScene } from '../scene/lobbyScene.ts';
import type { createLocalScreenControls } from '../screen/localScreenControls.ts';
import type { LocalScreens } from '../screen/localScreens.ts';
import type { PcHelper } from '../screen/pcHelper.ts';
import type { createScreenLink } from '../screen/screenLink.ts';
import type { BuiltWorld } from '../world/builtWorld.ts';
import type { Captions } from '../world/captions.ts';
import type { RoomPuppets } from '../world/puppets/roomPuppets.ts';
import type { createReaderWindows } from '../world/readerWindows.ts';
import type { createRoomUi } from '../world/roomUi.ts';
import type { createRuleSets } from '../world/rules/ruleSets.ts';
import { peerEngines } from '../world/worldStore.ts';
import type { VrButton } from '../xr/vrButton.ts';
import { BUILD_ID } from './hotUpdate.ts';
import type { AppHandoff } from './pageHandoff.ts';
import type { Shown } from './reloadKept.ts';
import { createUpdater } from './updater.ts';

export interface HandoverDeps {
  /** Where the running build was loaded from. */
  ownUrl: string;
  agents: OwnAgents;
  agentWindows: AgentWindows;
  avatars: PlayerAvatars;
  captions: Captions;
  changes: DeferredChangeBoard;
  door: LobbyDoor;
  drawer: ReturnType<typeof createAgentsDrawer>;
  games: Games;
  helper: PcHelper;
  hosted: HostedAgentPanel;
  link: Connection;
  localScreens: LocalScreens;
  personas: ReturnType<typeof createOwnerQuestions>['personas'];
  plugins: Plugins;
  questions: ReturnType<typeof createOwnerQuestions>['questions'];
  readers: ReturnType<typeof createReaderWindows>;
  room: ReturnType<typeof createRoomPlacements>;
  roomPuppets: RoomPuppets;
  roomUi: ReturnType<typeof createRoomUi>;
  ruleSets: ReturnType<typeof createRuleSets>;
  screenControls: ReturnType<typeof createLocalScreenControls>;
  screenLink: ReturnType<typeof createScreenLink>;
  /** Who is told that a shared screen ended; the next build puts itself in. */
  screenSink: AppHandoff['screenSink'];
  sharedChats: ReturnType<typeof createSharedChats>;
  stage: LobbyScene;
  status: StatusLine;
  talk: ReturnType<typeof createAskAgents>['talk'];
  voice: PlayerVoice;
  vr: VrButton;
  world: BuiltWorld;
  wrist: ReturnType<typeof createWristPanels>;
  /** The friend shows a screen. */
  remoteSharing: () => boolean;
  /** What shows through the lobby bridge. */
  shownNow: () => Shown;
  /** Undoes the listeners and timers of this build. */
  cleanUp: () => void;
  /** This build is being stopped: `gone` holds from now on. */
  stopped: () => void;
  gone: () => boolean;
}

export function createHandover(page: HandoverDeps) {
  const { agents, avatars, captions, changes, door, drawer, games, helper, link, localScreens, personas, plugins, questions, readers, room, roomPuppets, roomUi, ruleSets, screenControls, screenLink, screenSink, sharedChats, stage, status, talk, voice, vr, world } = page;
  const { session } = link;
  const { keeping } = world;
  const { pinned } = page.wrist;
  const { windows: chatPanel } = page.agentWindows;
  const { panel: aiPanel } = page.hosted;
  const { voices: roomVoices } = roomPuppets;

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
  function detach(): AppHandoff {
    page.stopped();
    // Gives the friend the player's voice back before the microphone and the connection move on.
    talk.stop();
    const autoJoinPending = door.waiting;
    const puppetsHanded = roomPuppets.stop();
    page.cleanUp();
    // Before the connection goes: letting go is something the friend's side has to hear.
    room.arranger.releaseAll();
    world.interact.releaseAll();
    const worldHandoff = world.handOver();
    const rules = ruleSets.stop();
    // Closing the link closes the panel and ends the forwarded screen, so both are noted first.
    const aiShown = page.shownNow();
    // The bridge has room for one page, so this one leaves before the next build connects.
    agents.close();
    const worldAssets = world.handOverAssets();
    const connection = link.handOver();
    screenSink.onEnded = () => {};
    const agentWanted = helper.client.enabled;
    helper.dispose();
    games.table.desk.releaseAll();
    world.dispose();
    world.cache.close();
    pinned.dispose();
    screenLink.dispose();
    screenControls.dispose();
    disposeWindows();
    const scene = stage.detachForHandoff();
    games.dispose();
    avatars.dispose();
    voice.dispose();
    return {
      state: {
        ...link.state(),
        remoteSharing: page.remoteSharing(),
        ...voice.handOver(),
        backdrop: stage.backdropId,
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
      releaseOld: () => stage.renderer.forceContextLoss(),
    };
  }

  /** Something is under way that a swap would cut off or lose. */
  function busy(): boolean {
    return (
      stage.isInteracting ||
      games.busy ||
      world.holding ||
      plugins.part?.host.inside === true ||
      !talk.idle ||
      personas.hearing ||
      link.busy ||
      screenControls.picking ||
      helper.busy ||
      vr.starting ||
      // Ticks in the game list are not saved until they are applied.
      (!stage.inVR && games.reviewing)
    );
  }

  const updater = createUpdater<AppHandoff>({
    ownUrl: page.ownUrl,
    inVR: () => stage.inVR,
    busy,
    inUse: () => link.signaling !== null || localScreens.all.some((s) => !s.panel) || stage.inVR,
    detach,
    gone: page.gone,
  });

  /** Resumes the session handed over by the previous build. */
  async function adopt(h: AppHandoff): Promise<void> {
    games.render();
    voice.render();
    stage.restoreViewState(h.scene?.view);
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
        await stage.adoptXRSession(h.scene.xrSession);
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

  return { updater, adopt, disposeWindows };
}
