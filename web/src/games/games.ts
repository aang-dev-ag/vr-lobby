/**
 * The players' games: each one's shelf of cartridges on the game table, filled from the games the helper finds on
 * their PC and they approve, with cover pictures the two pages send each other.
 */
import type { Feature, Session } from '../app/feature.ts';
import { GAME_ART_MAX_B64_LENGTH, type ControlMessage } from '../protocol/controlMessages.ts';
import type { DesktopAgentClient } from '../screen/desktopAgent.ts';
import type { FromHelper } from '../screen/helperMessages.ts';
import type { HelperUpkeep } from '../screen/helperUpkeep.ts';
import { readStored, writeStored } from '../storedSettings.ts';
import { element } from '../ui/dom.ts';
import { gameShelfLabel, gameShelfText, type createFlatHudGate } from '../ui/flatHudGate.ts';
import { makeCoverThumbnail } from './gameDesk.ts';
import { createGameTable, type ConsoleHandoff, type TableFrame } from './gameTable.ts';
import { createGamesDrawer } from './gamesDrawer.ts';
import { isProgramId, sanitizeGames, type GameEntry } from './library.ts';
import { createOwnGames } from './ownGames.ts';

/** Covers go to the friend one at a time, so that they do not hold up what is said and moved. */
const COVER_EVERY_MS = 60;

export interface GamesHandoff extends ConsoleHandoff {
  wanted: boolean;
  local: GameEntry[] | null;
  remote: GameEntry[] | null;
  /** [appId, base64 JPEG thumbnail] */
  covers: Array<[number, string]>;
}

export interface GamesDeps {
  session: Session;
  /** The helper on this PC, and getting it to run. */
  helper: DesktopAgentClient;
  upkeep: Pick<HelperUpkeep, 'update' | 'startIfMissing'>;
  /** The player asked for something that needs the helper, and is remembered to have. */
  optIn: () => void;
  /** Makes or drops the connection to the helper to match what is wanted. */
  syncHelper: () => void;
  /** Shows the page's part about the helper. */
  showHelper: () => void;
  hud: ReturnType<typeof createFlatHudGate>;
  /** The table was switched on or off. */
  tableSwitched: (on: boolean) => void;
  /** This build has handed over to a newer one. */
  gone: () => boolean;
}

export type Games = ReturnType<typeof createGames>;

const plural = (n: number): string => `${n} game${n === 1 ? '' : 's'}`;
const pictureOf = (b64: string): string => `data:image/jpeg;base64,${b64}`;

export function createGames({ session, helper, upkeep, optIn, syncHelper, showHelper, hud, tableSwitched, gone }: GamesDeps, handed?: GamesHandoff) {
  const button = element<HTMLButtonElement>('btn-games');
  const own = createOwnGames({ read: readStored, write: writeStored }, handed);
  let theirs: GameEntry[] | null = handed?.remote ?? null;
  /** Cover thumbnails (base64 JPEG) by AppID: ours from the helper, the friend's from the friend. */
  const covers = new Map<number, string>(handed?.covers ?? []);
  const coverRequested = new Set<number>();
  /** Covers still to be sent to the friend. */
  const coverOutbox: number[] = [];
  let lastCoverTxMs = 0;

  const table = createGameTable({ session, helper, games: () => ({ local: own.offered, remote: theirs }), switched: tableSwitched });
  const { desk, flow } = table;
  const drawer = createGamesDrawer({ own, helper, updateHelper: () => void upkeep.update(), say: (text) => session.say(text), answered: () => applyChoices(false) });

  /** The shelf is on but this PC's helper is too old for it: the Game Shelf button offers the update. */
  const needsHelperUpdate = (): boolean => own.wanted && !own.offered && helper.shelfOutdated;

  function setLabel(): void {
    hud.toggle(button, 'active', own.wanted);
    hud.text(button, gameShelfLabel(own.wanted, own.offered?.length ?? null, needsHelperUpdate(), helper.state === 'ready'));
  }

  function sendLibrary(): void {
    session.send({
      type: 'game_library',
      peer_id: session.localPeerId,
      games: (own.offered ?? []).map((g) => ({ app_id: g.appId, name: g.name })),
    });
  }

  /** Rebuilds the racks from the two libraries and asks the helper for any covers still missing. */
  function refresh(): void {
    desk.setLibraries(own.offered, theirs, session.localPeerId, session.remotePeerId);
    desk.setNames(session.localName, session.friendName);
    for (const { appId } of desk.displayedLocalGames()) {
      if (isProgramId(appId) || covers.has(appId) || coverRequested.has(appId)) continue;
      if (helper.requestArt(appId)) coverRequested.add(appId);
    }
    table.librariesChanged();
    setLabel();
  }

  /** What this PC offers has changed: the list on the page, the friend and the racks follow. */
  function ownChanged(): void {
    drawer.render();
    sendLibrary();
    refresh();
  }

  /** Offers what the player has approved of the helper's list, and says so. */
  function applyChoices(openReviewIfNeeded: boolean): void {
    if (!own.candidates) return;
    own.offer();
    const { undecided, hiddenCount, problem } = own;
    if (undecided > 0) {
      if (openReviewIfNeeded) drawer.open();
      session.say(
        `Game shelf: ${plural(undecided)} waiting for your OK — your friend will see every game you leave ticked, so untick any you want kept off, then press "Use these games".`,
      );
    } else {
      session.say(
        `Game shelf: offering ${plural(own.offered?.length ?? 0)}` +
          (hiddenCount > 0 ? ` (${hiddenCount} hidden in Steam left out)` : '') +
          (problem ? `. ${problem}, so no Steam games are included` : '') +
          '.',
      );
    }
    ownChanged();
  }

  async function addOwnCover(appId: number, dataUrl: string): Promise<void> {
    const b64 = await makeCoverThumbnail(dataUrl, GAME_ART_MAX_B64_LENGTH);
    if (!b64 || gone()) return;
    covers.set(appId, b64);
    desk.setArt(appId, pictureOf(b64));
    coverOutbox.push(appId);
  }

  function sendNextCover(nowMs: number): void {
    if (coverOutbox.length === 0 || !session.connected || nowMs - lastCoverTxMs < COVER_EVERY_MS) return;
    lastCoverTxMs = nowMs;
    const appId = coverOutbox.shift()!;
    const b64 = covers.get(appId);
    if (b64) session.send({ type: 'game_art', app_id: appId, jpeg_b64: b64 });
  }

  function helperConnected(): void {
    if (!own.wanted) return;
    if (helper.shelfOutdated) {
      session.say('Game shelf needs the newer helper — press Game Shelf: update helper, or Update helper under All settings, Setup');
      return;
    }
    coverRequested.clear();
    helper.requestLibrary();
  }

  /** Reads this PC's games (again) and puts them on the table, which is switched on if needed. */
  async function load(): Promise<void> {
    if (!table.on) table.toggle();
    own.switchOn();
    optIn();
    setLabel();
    drawer.render();
    session.say('Game shelf: reading your installed VR games…');
    await upkeep.startIfMissing();
    syncHelper();
    // Already connected (a screen is being shared): no new connection event will ask for us.
    if (helper.state === 'ready') helperConnected();
  }

  function switchOff(): void {
    own.switchOff();
    coverRequested.clear();
    ownChanged();
    syncHelper();
    session.say('Game shelf off — your cartridges were removed from the desk');
  }

  button.onclick = async () => {
    if (needsHelperUpdate()) {
      // The button reads "update helper" now, so it must do that rather than switch the shelf off.
      showHelper();
      await upkeep.update();
    } else if (own.wanted) {
      switchOff();
    } else {
      await load();
    }
  };

  const menuText = () => gameShelfText({ wanted: own.wanted, helper, games: own.offered, theirs, problem: own.problem, undecided: () => own.undecided });

  return {
    peerArrived() {
      if (own.offered) sendLibrary();
      // The host's setting of the table is the room's when a friend joins.
      if (session.isHost) table.tellSwitch();
      coverOutbox.length = 0;
      for (const { appId } of desk.displayedLocalGames()) if (covers.has(appId)) coverOutbox.push(appId);
      table.tellConsole();
      refresh();
    },
    receive(msg: ControlMessage) {
      switch (msg.type) {
        case 'game_library':
          // An empty list means the friend switched their shelf off (or has nothing installed).
          theirs = msg.games.length > 0 ? sanitizeGames(msg.games) : null;
          refresh();
          // Our console cartridge may have been sent before the friend had it on their desk.
          table.tellConsole();
          return true;
        case 'game_art':
          if (!covers.has(msg.app_id)) {
            covers.set(msg.app_id, msg.jpeg_b64);
            desk.setArt(msg.app_id, pictureOf(msg.jpeg_b64));
          }
          return true;
        case 'room_tool':
          table.friendSwitched(msg.on);
          return true;
        case 'cartridge':
          table.friendMoved(msg);
          return true;
        default:
          return false;
      }
    },
    /** Their rack empties and anything they were carrying goes back. */
    peerLeft() {
      theirs = null;
      coverOutbox.length = 0;
      desk.dropRemoteHolds();
      refresh();
    },
    update(frame: TableFrame) {
      sendNextCover(frame.nowMs);
      table.update(frame);
    },
    get busy() {
      return desk.focus?.held === true || flow.armed;
    },
    handOver: (): GamesHandoff => ({ wanted: own.wanted, local: own.offered, remote: theirs, covers: [...covers], ...table.handOver() }),
    dispose: () => desk.dispose(),

    table,
    /** The player asked for their games on the table. */
    get wanted() {
      return own.wanted;
    },
    /** The tick list is open: ticks in it are not saved until they are applied. */
    get reviewing() {
      return drawer.isOpen;
    },
    menuText,
    load,
    refresh,
    setLabel,
    /** The button and the list on the page, as the page starts. */
    render(): void {
      setLabel();
      drawer.render();
    },
    helperConnected,
    helperSays(msg: FromHelper): void {
      if (msg.t === 'library') {
        if (!own.wanted) return;
        if (own.takeLibrary(msg)) {
          applyChoices(true);
          return;
        }
        session.say(
          msg.steam
            ? 'Game shelf: could not check which games are hidden in Steam, so none of your games are shared'
            : 'Game shelf: Steam was not found on this PC',
        );
        ownChanged();
      } else if (msg.t === 'programs') {
        if (!own.wanted) return;
        const added = own.takePrograms(msg);
        applyChoices(true);
        if (msg.message) session.say(`Programs: ${msg.message}`);
        else if (added) session.say(`Added ${added.name} to your game shelf`);
      } else if (msg.t === 'art') {
        if (msg.data) void addOwnCover(msg.id, pictureOf(msg.data));
      } else if (msg.t === 'launched' && !msg.ok) {
        table.launchFailed();
      }
    },
    /** A game of this PC by name, whether it is offered or not. */
    nameHere: (appId: number | null): string | undefined => own.candidates?.find((g) => g.appId === appId)?.name,
    /** Only games the player has approved are ever named to the friend. */
    nameForFriend: (appId: number | null): string | undefined => own.offered?.find((g) => g.appId === appId)?.name,
    /** The same cartridges, covers and console as before a live update. */
    adopt(before: GamesHandoff | undefined): void {
      refresh();
      for (const [appId, b64] of covers) desk.setArt(appId, pictureOf(b64));
      if (before) table.adopt(before);
    },
    /** For automated tests. */
    diagnostics: () => ({
      wanted: own.wanted,
      local: own.offered?.length ?? null,
      remote: theirs?.length ?? null,
      candidates: own.candidates?.length ?? null,
      undecided: own.candidates ? own.undecided : null,
      hiddenLeftOut: own.hiddenCount,
      covers: covers.size,
      carts: desk.snapshot,
      console: flow.cart,
      armed: flow.armed,
      launched: flow.launched,
      launchProblem: table.launchProblem,
      tv: desk.tvState,
      helperShelfReady: helper.shelfReady,
    }),
  } satisfies Feature<TableFrame, GamesHandoff> & Record<string, unknown>;
}
