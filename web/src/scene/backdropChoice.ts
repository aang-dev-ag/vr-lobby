/** The background of the room: the page's list of them, what this browser remembers, and the same one for both players. */
import type { Session } from '../app/feature.ts';
import { readStored, writeStored } from '../storedSettings.ts';
import { element } from '../ui/dom.ts';
import { BACKDROPS, DEFAULT_BACKDROP_ID } from './backdrops.ts';

const BACKDROP_KEY = 'vr-lobby.backdrop';

/** `handed`: what the build before this one showed. */
export function createBackdropChoice(stage: { setBackdrop(id: string): boolean; readonly backdropId: string }, session: Session, handed?: string) {
  const list = element<HTMLSelectElement>('backdrop-select');
  for (const { name, id } of BACKDROPS) list.append(new Option(name, id));

  /** Shows a background and remembers it here; false when this build does not know it. */
  function show(id: string | null): boolean {
    if (id === null || !stage.setBackdrop(id)) return false;
    list.value = id;
    writeStored(BACKDROP_KEY, id);
    return true;
  }

  const tell = (): void => session.send({ type: 'backdrop_change', backdrop: stage.backdropId });

  /** This player picked a background: it changes for the friend too. */
  function choose(id: string): void {
    if (show(id)) tell();
  }

  list.onchange = () => {
    choose(list.value);
    // Give the keyboard back to walking; WASD would otherwise jump through the list.
    list.blur();
  };
  if (!show(handed ?? readStored(BACKDROP_KEY))) show(DEFAULT_BACKDROP_ID);

  return {
    show,
    choose,
    nightSky: (): void => void show(DEFAULT_BACKDROP_ID),
    /** Each side remembers its own last background; the host's wins when they meet. */
    peerArrived(): void {
      if (session.isHost) tell();
    },
  };
}
