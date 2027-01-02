/**
 * Every setting of this player (docs/CONFIG.md): comfort, the display, and what the other features let them choose.
 * The wrist menu, the config menu and the player's agents read it.
 */
import type { OwnAgents } from '../agents/ownAgents.ts';
import type { RoomPuppets } from '../world/puppets/roomPuppets.ts';
import type { createVoiceTools } from '../agents/voices/voiceTools.ts';
import type { createOwnerQuestions } from '../approval/ownerQuestions.ts';
import type { PlayerVoice } from '../audio/playerVoice.ts';
import type { DiagnosticsMonitor } from '../diag/monitor.ts';
import type { createGames } from '../games/games.ts';
import type { createBackdropChoice } from '../scene/backdropChoice.ts';
import { DISPLAY_SETTINGS_KEY, displaySettingsStore, type DisplaySettings } from '../scene/displaySettings.ts';
import type { Fireworks } from '../scene/fireworks/door.ts';
import type { LobbyScene } from '../scene/lobbyScene.ts';
import type { createLocalScreenControls } from '../screen/localScreenControls.ts';
import type { LocalScreens } from '../screen/localScreens.ts';
import type { SharingDeps } from '../screen/sharing.ts';
import type { createPcHelper } from '../screen/pcHelper.ts';
import { createSettings } from '../settings/lazy.ts';
import { readStored, writeStored } from '../storedSettings.ts';
import { element } from '../ui/dom.ts';
import type { Movable } from '../ui/movable.ts';
import type { createReaderWindows } from '../world/readerWindows.ts';
import type { createRuleSets } from '../world/rules/ruleSets.ts';
import { comfortStore } from '../xr/comfort.ts';
import type { createWristPanels } from './wristPanels.ts';

/** What the wrist menu's Settings page changes (xr/comfort.ts). */
const COMFORT_KEY = 'vr-lobby.comfort';
/** Which screens were shared last, for the one switch that shares them again. */
const SHARED_KEY = 'vr-lobby.shared.last';

export interface PlayerSettingsDeps {
  stage: LobbyScene;
  voice: PlayerVoice;
  wrist: ReturnType<typeof createWristPanels>;
  fireworks: Fireworks;
  helper: ReturnType<typeof createPcHelper>;
  screens: LocalScreens;
  screenControls: ReturnType<typeof createLocalScreenControls>;
  say: (text: string) => void;
  /** The friend is connected. */
  friendHere(): boolean;
  /** Everything in the room with a gizmo. */
  movables(): readonly Movable[];
  displayChanged(settings: DisplaySettings): void;
  /** Features made after the settings, which are asked only when a setting is read or changed. */
  parts: () => {
    agents: OwnAgents;
    backdrop: ReturnType<typeof createBackdropChoice>;
    games: ReturnType<typeof createGames>;
    monitor: DiagnosticsMonitor;
    personas: ReturnType<typeof createOwnerQuestions>['personas'];
    questions: ReturnType<typeof createOwnerQuestions>['questions'];
    readers: ReturnType<typeof createReaderWindows>;
    roomVoices: RoomPuppets['voices'];
    ruleSets: ReturnType<typeof createRuleSets>;
    voicePicker: ReturnType<typeof createVoiceTools>;
  };
}

export function createPlayerSettings(page: PlayerSettingsDeps) {
  const { stage, parts } = page;
  const comfort = comfortStore(readStored(COMFORT_KEY), (settings) => {
    stage.setComfort(settings);
    page.voice.engine.setVolume(settings.voice / 100);
    writeStored(COMFORT_KEY, JSON.stringify(settings));
  });
  const display = displaySettingsStore(readStored(DISPLAY_SETTINGS_KEY), stage.hardwareProfileId, (s) => {
    stage.setDisplaySettings(s);
    page.displayChanged(s);
    writeStored(DISPLAY_SETTINGS_KEY, JSON.stringify(s));
  });

  const controls = page.screenControls;
  const SOUND = 'video.sound';
  const sharing: SharingDeps = {
    screens: page.screens,
    sources: () => controls.forwarded.menu().sources,
    toggleSource: (id) => controls.forwarded.toggleSource(id),
    toggleShared: (id) => controls.control(id, 'share'),
    last: { read: () => readStored(SHARED_KEY), write: (ids) => writeStored(SHARED_KEY, ids) },
    sound: {
      captured: () => controls.pcSoundCaptured,
      stop: () => controls.stopPcSound(),
      // The browser's picker does not show in VR.
      start: () => (stage.inVR ? null : () => void controls.sharePcSound()),
      pick: () => void controls.pickPcSound(),
      pickLine: () => controls.pcSoundPick,
      bridge: () => parts().agents.link.bridgeConfig?.settings.find((s) => s.key === SOUND)?.value ?? null,
      setBridge: (value) => void parts().agents.link.setBridgeSetting(SOUND, value),
      waits: () => controls.pcSound?.take ?? false,
      take: () => controls.takePcSound(),
    },
    setUp: () => settings.open('setup'),
  };

  const settings = createSettings({
    stage,
    ask: (question) => parts().questions.askSetting(question),
    changed: () => page.wrist.poke(),
    panels: () => page.wrist.pinned,
    menuState: () => page.wrist.state,
    status: page.say,
    el: element,
    comfort,
    display,
    background: () => stage.backdropId,
    thumbnails: stage.thumbnails,
    setBackground: (id) => parts().backdrop.choose(id),
    fireworks: () => page.fireworks.on,
    setFireworks: (on) => page.fireworks.choose(on),
    gameTable: () => parts().games.table.on,
    shelf: () => parts().games.wanted,
    shelfText: () => parts().games.menuText(),
    loadGames: () => void parts().games.load(),
    savedGames: () => parts().ruleSets.saved.shown(),
    assetFolders: () => parts().ruleSets.saved.folders(),
    fileSavedGame: (name, folder) => parts().ruleSets.saved.file(name, folder),
    addAssetFolder: (folder) => parts().ruleSets.saved.addFolder(folder),
    lookForGames: () => void parts().ruleSets.folder.refresh(),
    toggleSavedGame: (name) => void parts().ruleSets.saved.toggle(name),
    deleteSavedGame: (name) => parts().ruleSets.saved.delete(name),
    ideas: () => (parts().agents.link.ideas?.available ? () => parts().readers.openIdeas() : null),
    micOn: () => page.voice.on,
    restartSound: () => parts().monitor.press('diag_audio'),
    inVR: () => stage.inVR,
    flipMic: page.voice.press,
    get voices() { return parts().roomVoices; },
    movables: () => page.movables(),
    forwarded: page.screenControls.forwarded,
    screens: page.screens,
    screenControls: page.screenControls,
    shares: sharing,
    link: () => parts().agents.link,
    on: () => parts().agents.on,
    talkPick: () => parts().agents.pick,
    setTalkPick: (pick) => parts().agents.setPick(pick),
    get personas() { return parts().personas; },
    openVoiceRecorder: () => parts().voicePicker.openRecorder(),
    paired: () => Boolean(parts().agents.pairing),
    helper: page.helper.upkeep,
    setup: {
      facts: () => {
        const { agents, monitor } = parts();
        const { client, upkeep, connects } = page.helper;
        return {
          bridge: { paired: Boolean(agents.pairing), on: agents.on, link: agents.link.state, told: agents.link.bridgeConfig !== null },
          helper: { known: connects, ready: client.state === 'ready', outdated: client.outdated, ...upkeep.found },
          mic: page.voice.state,
          friend: { here: page.friendHere(), route: monitor.view.route },
        };
      },
      act(act) {
        const { agents } = parts();
        if (act === 'bridge_on') agents.setOn(true);
        // What is on is dialled again at once, instead of after its next pause.
        else if (act === 'check') {
          if (agents.link.state !== 'connected') agents.sync();
        }
        else if (act === 'helper') void page.helper.upkeep.update();
        else if (act === 'mic_ask') void page.voice.ensureMic();
        else if (act === 'mic_on') page.voice.press();
      },
      // In VR a tab of the browser is not seen.
      read(url) {
        if (stage.inVR) parts().readers.openOwnLink(url, url);
        else window.open(url, '_blank', 'noopener');
      },
    },
  });

  return { comfort, display, settings };
}
