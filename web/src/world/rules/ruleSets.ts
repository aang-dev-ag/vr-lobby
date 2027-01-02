/**
 * The rule sets that run in this page (world/rules/): what the player's agents loaded, the games this browser saved,
 * those in a folder on the player's computer, and the rooms, each of which has rule sets of its own.
 */
import type * as THREE from 'three';
import { enterRoom } from '../../shared/roomNow.ts';
import { browserKeys } from '../../store/kept.ts';
import { element } from '../../ui/dom.ts';
import type { BuiltWorld } from '../builtWorld.ts';
import { createFriendBehaviors } from '../../agents/friendBehaviors.ts';
import { createGamesFolder } from '../gamesFolder.ts';
import { createRooms, type RoomsHost } from '../rooms/rooms.ts';
import type { createRoomUi } from '../roomUi.ts';
import { peerEngines } from '../worldStore.ts';
import { frameSandboxes } from './frameSandbox.ts';
import { keepRules, readKeptRules } from './keptRules.ts';
import { createRulesHost } from './rulesHost.ts';
import { renderRulesPanel } from './rulesPanel.ts';
import { createSavedGames } from './savedGames.ts';
import type { RulesHost, RulesHostOptions, RulesSnapshot } from './types.ts';

export interface RuleSetsDeps {
  world: BuiltWorld;
  /** To the friend, on the `world` channel. */
  send: RoomsHost['send'] & NonNullable<RulesHostOptions['send']> & Parameters<typeof createFriendBehaviors>[0]['send'];
  players: RulesHostOptions['players'];
  puppet: NonNullable<RulesHostOptions['puppet']>;
  wake: NonNullable<RulesHostOptions['wake']>;
  roomUi: Pick<ReturnType<typeof createRoomUi>, 'ops' | 'near'>;
  /** A line to the player wherever they are. */
  caption: (text: string) => void;
  room: { arranger: { releaseAll(): void }; quietly: RoomsHost['quietly'] };
  head: () => THREE.Vector3;
  /** This build has handed over, so the page's lines are another's. */
  gone: () => boolean;
}

export function createRuleSets(deps: RuleSetsDeps, handed: { rules: RulesSnapshot | undefined } | null) {
  const { world, send, roomUi, caption } = deps;
  const { keeping } = world;
  const list = element<HTMLDivElement>('ai-rules');
  const connected = (): boolean => peerEngines(world.store) !== null;
  const kept = (room = keeping.room()): RulesSnapshot | undefined => readKeptRules(browserKeys, undefined, room);
  const keep = (running: RulesHost): void => keepRules(browserKeys, running, undefined, keeping.room());

  // A live update hands them over; a page that starts anew has what this browser kept.
  let host = handed ? start(handed.rules) : start(kept(), true);

  /** In the world there is now. `reloaded`: they come from a page that is gone, not from a build that stepped aside. */
  function start(saved?: RulesSnapshot, reloaded = false): RulesHost {
    const { store, runtime, media } = world;
    const started = createRulesHost({
      store,
      drive: (id, pos, rot, agoMs) => runtime.drive(id, pos, rot, agoMs),
      players: deps.players,
      puppet: deps.puppet,
      wake: deps.wake,
      window: (op, args) => roomUi.ops[op](args),
      say: (text, about) => (about ? roomUi.near(text, about, () => caption(text)) : caption(text)),
      ...frameSandboxes,
      requireAssets: (change) => media.assets.requireKnown(change),
      peerReady: () => peerEngines(store) !== null,
      send,
      onChange: () => {
        render(started);
        keep(started);
      },
    });
    if (saved) started.restore(saved, { reloaded });
    render(started);
    return started;
  }

  function render(running: RulesHost): void {
    if (!deps.gone()) renderRulesPanel(list, running);
  }

  // Games that are files in a folder on this player's computer; the wrist menu has them with the saved ones.
  const folder = createGamesFolder(() => saved.stale());

  // Rule sets the agent asked this browser to keep. The wrist menu has a button for each, which starts or stops it
  // without the agent.
  const saved = createSavedGames({
    storage: browserKeys,
    rules: () => host,
    // The world is another once this side is another peer, so it is looked up at each call.
    store: { entities: () => world.store.entities(), remove: (id) => world.store.remove(id) },
    assets: {
      put: (bytes, mime) => world.media.assets.put(bytes, mime),
      read: (hash) => world.media.assets.read(hash),
      meta: (hash) => world.media.assets.meta(hash),
    },
    folder,
    say: caption,
  });

  const friends = createFriendBehaviors({ connected, send, games: folder });

  // Rooms and the portals between them: each has its own things, physics and games.
  const rooms = createRooms({
    keeping,
    store: () => world.store,
    send,
    connected,
    head: deps.head,
    hands: () => [deps.room.arranger, world.interact],
    rules: {
      games: () => [browserKeys, host],
      arrive: (to) => {
        // The windows and panels of the room come before its games, which may show theirs again.
        enterRoom(to);
        host = start(kept(to), true);
      },
    },
    quietly: (fill) => deps.room.quietly(fill),
    say: caption,
  });

  return {
    /** What runs now. Another after `start` and in another room. */
    get host() {
      return host;
    },
    saved,
    folder,
    friends,
    rooms,
    /** Stops what runs, and returns it for `start` or for the build that takes over. */
    stop(): RulesSnapshot {
      const running = host.snapshot();
      host.dispose();
      return running;
    },
    start(running?: RulesSnapshot): void {
      host = start(running);
    },
    /** For the page that comes after this one. */
    keep: (): void => keep(host),
  };
}
