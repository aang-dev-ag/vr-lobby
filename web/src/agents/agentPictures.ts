/** The pictures that an agent takes of the room and of its own panel. What is there for the player alone is left out. */
import type * as THREE from 'three';
import type { CaptureView } from '../scene/captureTypes.ts';
import type { LobbyScene } from '../scene/lobbyScene.ts';
import { element } from '../ui/dom.ts';
import type { Screenshot, UiScreenshot } from './agentLink.ts';
import { blobToBase64 } from '../shared/bytes.ts';
import type { BuiltWorld } from '../world/builtWorld.ts';
import type { RoomPuppets } from '../world/puppets/roomPuppets.ts';
import { createShotTally } from '../world/shotTally.ts';
import { WorldError } from '../world/types.ts';

export interface AgentPicturesDeps {
  stage: LobbyScene;
  world: BuiltWorld;
  roomPuppets: RoomPuppets;
  panel: { screenshot(width: number): UiScreenshot | null };
  /** What stands in the room for the player to read, and in front of everything else. */
  hidden: () => THREE.Object3D[];
  gone: () => boolean;
}

export function createAgentPictures({ stage, world, roomPuppets, panel, hidden, gone }: AgentPicturesDeps) {
  const { puppets, view: puppetView } = roomPuppets;
  const tally = createShotTally(element('ai-shots'), gone);

  /** A picture of the panel for the agent that wrote it: only what the player sees on it. */
  function ofPanel(width: number): UiScreenshot | null {
    const shot = panel.screenshot(width);
    if (shot) tally.panel();
    return shot;
  }

  /** A picture of the room for the agent. */
  async function ofRoom(view: CaptureView, width: number, who: Record<string, unknown> = {}): Promise<Screenshot> {
    const from = view === 'puppet' ? roomPuppets.puppetOf(who, who.puppet) : null;
    const self = from === null ? null : puppets.get(from);
    if (from !== null && !self) throw new WorldError('not_found', `there is no puppet "${from}" of this player's to see from`);
    // Its eyes light up, for both players to see that something looks out of them.
    if (from !== null) puppets.looked(from, performance.now());
    const own = from === null ? [] : puppetView.objectsOf(from);
    const shot = await stage.captureRoom({
      view,
      width,
      ...(self ? { eye: { pos: self.pos, rot: self.rot } } : {}),
      // And the head the picture is taken from.
      hide: [...hidden(), ...own],
      faceLabels: (eye) => {
        world.view.update(0, eye);
        puppetView.update(puppets.shown(), eye, performance.now());
      },
      // What the player points at is lit up for the player, not for the agent.
      plain: () => world.view.withoutHighlights(),
    });
    const data_b64 = await blobToBase64(shot.jpeg);
    tally.room(view, shot.drawMs, shot.encodeMs);
    return { mime: 'image/jpeg', data_b64, width: shot.width, height: shot.height, view };
  }

  /** `shots`: how many there were, for the diagnostics. */
  return { shots: tally.shots, ofPanel, ofRoom };
}
