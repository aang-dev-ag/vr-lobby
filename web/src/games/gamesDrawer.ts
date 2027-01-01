/** The page's tick list of this PC's VR games and added programs: the player says there which the friend may see. */
import type { DesktopAgentClient } from '../screen/desktopAgent.ts';
import { element } from '../ui/dom.ts';
import { isProgramId, type GameEntry } from './library.ts';
import type { OwnGames } from './ownGames.ts';

export interface GamesDrawerDeps {
  own: OwnGames;
  helper: Pick<DesktopAgentClient, 'state' | 'programsReady' | 'addProgram' | 'removeProgram'>;
  updateHelper: () => void;
  say: (text: string) => void;
  /** The player's answers are in. */
  answered: () => void;
}

export function createGamesDrawer({ own, helper, updateHelper, say, answered }: GamesDrawerDeps) {
  const drawer = element('games-drawer');
  const list = element('games-list');
  const note = element('games-note');
  const review = element<HTMLButtonElement>('btn-games-review');
  const addProgram = element<HTMLButtonElement>('btn-program-add');
  const apply = element<HTMLButtonElement>('btn-games-apply');

  const isOpen = (): boolean => !drawer.classList.contains('hidden');
  const ticks = (): Array<[appId: number, ticked: boolean]> =>
    Array.from(list.querySelectorAll<HTMLInputElement>('input[type=checkbox]'), (box) => [Number(box.dataset.appId), box.checked]);

  function noteText(): string {
    const { candidates, hiddenCount, problem } = own;
    if (!candidates) return 'No game list yet.';
    if (candidates.length === 0) {
      return (problem ?? 'No installed VR games were found on this PC') + (hiddenCount > 0 ? ` (${hiddenCount} hidden in Steam left out).` : '.');
    }
    return (
      'Your friend sees every game you tick, including ones they do not have. ' +
      'Games hidden in Steam are never listed' +
      (hiddenCount > 0 ? ` (${hiddenCount} left out).` : '.') +
      ' Games marked private in Steam cannot be told apart here, so untick those yourself.'
    );
  }

  function removeButton(game: GameEntry): HTMLButtonElement {
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = 'Remove';
    remove.title = `Forget ${game.name}. The program itself stays on your PC.`;
    remove.onclick = (e) => {
      e.preventDefault();
      if (!helper.removeProgram(game.appId)) say('Programs: the helper is not running, so nothing was removed');
    };
    return remove;
  }

  /** Built with text nodes only: names come from files. `pending`: a tick that was changed but not applied yet. */
  function row(game: GameEntry, pending: boolean | undefined): HTMLLabelElement {
    const choice = own.choice(game.appId);
    const label = document.createElement('label');
    if (choice === undefined) label.className = 'new';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = pending ?? choice ?? true;
    box.dataset.appId = String(game.appId);
    label.append(box, document.createTextNode(game.name));
    label.title = game.name;
    if (isProgramId(game.appId)) label.append(removeButton(game));
    return label;
  }

  function render(): void {
    review.classList.toggle('hidden', !own.wanted);
    if (!own.wanted) drawer.classList.add('hidden');
    // Ticks the player has changed but not applied yet survive a rebuild of an open list.
    const pending = new Map(isOpen() ? ticks() : []);
    addProgram.textContent = helper.state === 'ready' && !helper.programsReady ? 'Update helper to add programs' : 'Add a program…';
    const games = own.candidates ?? [];
    apply.disabled = games.length === 0;
    note.textContent = noteText();
    list.replaceChildren(...games.map((game) => row(game, pending.get(game.appId))));
  }

  addProgram.onclick = () => {
    if (helper.addProgram()) say('Programs: choose one in the window that opened on this PC');
    else if (helper.state === 'ready') updateHelper();
    else say('Programs: the helper is not running — Desktop Control → Start helper, then try again');
  };

  review.onclick = () => {
    render();
    drawer.classList.toggle('hidden');
  };

  apply.onclick = () => {
    own.remember(ticks().filter(([appId]) => Number.isInteger(appId) && appId > 0));
    drawer.classList.add('hidden');
    answered();
  };

  return {
    render,
    open: (): void => drawer.classList.remove('hidden'),
    get isOpen() {
      return isOpen();
    },
  };
}
