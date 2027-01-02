import type { ConnectionHandoff, ConnectionState } from '../app/connection.ts';
import type { OwnAgentsHandoff } from '../agents/ownAgents.ts';
import type { PanelPlace } from '../agentUi/agentPanel.ts';
import type { VoiceHandoff } from '../audio/playerVoice.ts';
import type { GamesHandoff } from '../games/games.ts';
import type { SceneHandoff } from '../scene/lobbyScene.ts';
import type { LocalScreen } from '../screen/localScreens.ts';
import type { ScreenShareHandle } from '../screen/screenCapture.ts';
import type { WorldAssetsHandoff, WorldHandoff } from '../world/builtWorld.ts';
import type { PuppetsHandoff } from '../world/puppets/roomPuppets.ts';
import type { RulesSnapshot } from '../world/rules/types.ts';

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
