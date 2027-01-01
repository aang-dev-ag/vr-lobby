/**
 * The game table as both players have it: whether it stands in the room, and its console, where a cartridge that is
 * pushed in counts down and starts the game (`ConsoleFlow` has the rules).
 */
import type { Vector3 } from 'three';
import type { Session } from '../app/feature.ts';
import type { ControlOf } from '../protocol/controlMessages.ts';
import type { DesktopAgentClient } from '../screen/desktopAgent.ts';
import { readStored, writeStored } from '../storedSettings.ts';
import { element } from '../ui/dom.ts';
import { GameDesk } from './gameDesk.ts';
import { ConsoleFlow, describeTv, ownership, type CartState, type ConsoleCart, type GameEntry } from './library.ts';

const GAME_TABLE_KEY = 'vr-lobby.tool.gameTable';

export interface GameTableDeps {
  session: Session;
  helper: Pick<DesktopAgentClient, 'launchGame' | 'shelfReady'>;
  /** What each player offers; null while it is not loaded. */
  games: () => { local: GameEntry[] | null; remote: GameEntry[] | null };
  /** The table was switched on or off. */
  switched: (on: boolean) => void;
}

export interface TableFrame {
  nowMs: number;
  dtSec: number;
  head: Vector3;
  friendHead: Vector3;
}

/** What is in the console, for the next build. */
export interface ConsoleHandoff {
  console: ConsoleCart | null;
  launched: boolean;
  /** It was started on this PC only. */
  launchedAlone?: boolean;
}

const sameCart = (a: ConsoleCart | null, b: ConsoleCart): boolean => a !== null && a.owner === b.owner && a.appId === b.appId;

export type GameTable = ReturnType<typeof createGameTable>;

export function createGameTable({ session, helper, games, switched }: GameTableDeps) {
  const button = element<HTMLButtonElement>('btn-game-table');
  const flow = new ConsoleFlow();
  /** The table is in the room, for both players. Remembered in this browser. */
  let on = readStored(GAME_TABLE_KEY) !== '0';
  let launchProblem: string | null = null;

  const desk = new GameDesk({
    onCartridge: (cart, state, hand) => {
      moved(cart, state, true, true);
      session.send({
        type: 'cartridge',
        peer_id: session.localPeerId,
        owner_peer_id: cart.owner,
        app_id: cart.appId,
        state,
        ...(hand ? { hand } : {}),
        ...(state === 'console' ? { launch: true } : {}),
      });
    },
  });

  /** Keeps the console's launch logic in step with a cartridge that just moved. */
  function moved(cart: ConsoleCart, state: CartState, launch: boolean, byLocal: boolean): void {
    if (state === 'console') {
      launchProblem = null;
      flow.insert(cart, launch, byLocal);
    } else if (sameCart(flow.cart, cart)) {
      flow.eject();
    }
  }

  /** Empties the console without launching: its cartridge goes back to its rack. */
  function clearConsole(): void {
    const inConsole = desk.consoleCart;
    if (inConsole) desk.applyRemote(inConsole.owner, inConsole.appId, 'shelf', undefined);
    flow.eject();
  }

  function set(next: boolean): void {
    on = next;
    writeStored(GAME_TABLE_KEY, on ? '1' : '0');
    button.textContent = on ? 'Game Table: On' : 'Game Table: Off';
    button.classList.toggle('active', on);
    desk.group.visible = on;
    if (!on) {
      // Nothing is carried, pointed at or counting down on a table that is not there.
      desk.releaseAll();
      for (const source of ['left', 'right', 'flat'] as const) desk.clearAim(source);
      clearConsole();
    }
    switched(on);
  }

  function tellSwitch(): void {
    session.send({ type: 'room_tool', peer_id: session.localPeerId, tool: 'game_table', on });
  }

  /** The local player flipped the switch (wrist menu, or the button on the page). */
  function toggle(): void {
    set(!on);
    tellSwitch();
    session.say(on ? 'Game table on' : 'Game table off — switch it back on from your wrist menu, or the Game Table button on the page');
  }
  button.onclick = toggle;

  /** Counts down, and starts the game when it is time. */
  function stepConsole(nowMs: number): void {
    // A cartridge the friend pushed in just as the table was switched off must not launch.
    if (!on && (flow.cart || desk.consoleCart)) clearConsole();
    const { cart } = flow;
    const { local, remote } = games();
    const launchId = flow.step(nowMs, cart ? ownership(cart.appId, local, remote) : 'none');
    if (launchId === null) return;
    if (helper.launchGame(launchId)) {
      session.say(`Launching ${cart?.name ?? 'game'} ${flow.launchedAlone ? 'on your PC' : 'for both of you'}…`);
    } else {
      launchProblem = 'Not started on this PC: the helper is not running (Desktop Control → Start helper), so start it yourself.';
    }
  }

  return {
    desk,
    flow,
    get on() {
      return on;
    },
    get launchProblem() {
      return launchProblem;
    },
    set,
    toggle,
    tellSwitch,
    /** What is in the console already, which is not a launch by itself. */
    tellConsole(): void {
      if (!flow.cart) return;
      session.send({
        type: 'cartridge',
        peer_id: session.localPeerId,
        owner_peer_id: flow.cart.owner,
        app_id: flow.cart.appId,
        state: 'console',
        // Still waiting on a library to decide: the friend should wait with us, then launch too.
        launch: flow.armed,
      });
    },
    /** A cartridge that left with its owner's library is no longer in the console. */
    librariesChanged(): void {
      if (!desk.consoleCart) flow.eject();
    },
    launchFailed(): void {
      launchProblem = 'This could not be started on this PC.';
    },

    friendSwitched(next: boolean): void {
      if (next === on) return;
      set(next);
      session.say(next ? `${session.friendName} switched the game table on` : `${session.friendName} switched the game table off — your wrist menu switches it back on`);
    },
    friendMoved(msg: ControlOf<'cartridge'>): void {
      if (!on) return;
      const cart = desk.applyRemote(msg.owner_peer_id, msg.app_id, msg.state, msg.hand);
      if (cart) moved(cart, msg.state, msg.launch === true, false);
    },

    update({ nowMs, dtSec, head, friendHead }: TableFrame): void {
      stepConsole(nowMs);
      if (!desk.group.visible) return;
      desk.setHeads(head, friendHead);
      const { local, remote } = games();
      desk.setTv(
        describeTv({
          nowMs,
          flow,
          local,
          remote,
          friendName: session.friendName,
          friendConnected: session.connected,
          canLaunchHere: helper.shelfReady,
          launchProblem,
          focus: desk.focus,
        }),
      );
      desk.update(dtSec);
    },

    handOver: (): ConsoleHandoff => ({ console: flow.cart, launched: flow.launched, launchedAlone: flow.launchedAlone }),
    /** As it was before the live update; nothing relaunches. Call once the racks are filled. */
    adopt({ console: inConsole, launched, launchedAlone }: ConsoleHandoff): void {
      if (!inConsole || !desk.applyRemote(inConsole.owner, inConsole.appId, 'console', undefined)) return;
      flow.insert(inConsole, false, false);
      flow.launched = launched;
      flow.launchedAlone = launchedAlone === true;
    },
  };
}
