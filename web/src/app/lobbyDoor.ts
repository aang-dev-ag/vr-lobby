/**
 * The page's way into the lobby: the player's name, the buttons that open, join and share it, the relay servers, and
 * joining by itself when the page was opened from a lobby link.
 */
import { LocalSignaling } from '../net/localSignaling.ts';
import type { SignalingTransport } from '../net/signaling.ts';
import { TailcatSignaling, clearStoredLobby, parseInvite, readInviteFromHash, readStoredLobby, roleForInvite } from '../net/tailcatSignaling.ts';
import { DEFAULT_ICE_SERVERS } from '../net/webrtcPeer.ts';
import { shouldTriggerAutoJoin } from '../live/hotUpdate.ts';
import { readStored, writeStored } from '../storedSettings.ts';
import { element } from '../ui/dom.ts';
import type { Connection, SayStatus } from './connection.ts';

const DISPLAY_NAME_KEY = 'vr-lobby.displayName';
const NAME_MAX_CHARS = 32;
/** A name is told to the friend once the player has stopped typing for this long. */
const NAME_SETTLE_MS = 300;

export interface LobbyDoorDeps {
  /** The page starts afresh, and not from a live update, which keeps what was typed. */
  fresh: boolean;
  link: () => Connection;
  say: SayStatus;
  renamed: () => void;
}

export type LobbyDoor = ReturnType<typeof createLobbyDoor>;

export function createLobbyDoor({ fresh, link, say, renamed }: LobbyDoorDeps) {
  const params = new URLSearchParams(window.location.search);
  const name = element<HTMLInputElement>('display-name');
  const copyInvite = element<HTMLButtonElement>('btn-copy-invite');
  const resetLobby = element<HTMLButtonElement>('btn-reset-lobby');
  const inviteRow = element('invite-row');
  const invite = element<HTMLInputElement>('invite-input');
  const turnUrls = element<HTMLInputElement>('turn-urls');
  const turnUser = element<HTMLInputElement>('turn-user');
  const turnPass = element<HTMLInputElement>('turn-pass');
  let nameTimer = 0;
  /** Ends the wait for the click that joins the lobby of the address; null while it does not wait. */
  let stopWaiting: (() => void) | null = null;

  // Rejoining (or reloading) keeps the nickname typed last time instead of the default.
  const storedName = readStored(DISPLAY_NAME_KEY).trim().slice(0, NAME_MAX_CHARS);
  if (fresh && storedName) name.value = storedName;

  function nameTyped(): void {
    window.clearTimeout(nameTimer);
    const typed = name.value.trim();
    writeStored(DISPLAY_NAME_KEY, typed);
    const next = typed || (link().session.isHost ? 'Host' : 'Guest');
    if (next === link().session.localName) return;
    link().rename(next);
    renamed();
  }
  name.addEventListener('input', () => {
    writeStored(DISPLAY_NAME_KEY, name.value.trim());
    window.clearTimeout(nameTimer);
    nameTimer = window.setTimeout(nameTyped, NAME_SETTLE_MS);
  });
  name.addEventListener('change', nameTyped);

  /** Opens the lobby if this browser owns the link, otherwise joins it. */
  function join(address: string): void {
    const role = roleForInvite(address, readStoredLobby());
    void link().start(new TailcatSignaling(role === 'host' ? { role: 'host' } : { role: 'guest', inviteAddr: address }));
  }

  function setHash(hash: string): void {
    const url = new URL(window.location.href);
    url.hash = hash;
    window.history.replaceState(null, '', url.toString());
  }

  /** Only a browser that has opened a lobby has one to forget. */
  const renderReset = (): void => void resetLobby.classList.toggle('hidden', readStoredLobby() === null);
  renderReset();

  function inviteChanged(): void {
    copyInvite.disabled = !link().signaling?.inviteUrl;
  }

  element<HTMLButtonElement>('btn-create').onclick = () => {
    void link().start(new TailcatSignaling({ role: 'host' }));
  };

  copyInvite.onclick = async () => {
    const url = link().signaling?.inviteUrl;
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      say('Invite URL copied to clipboard!');
    } catch {
      invite.value = url;
      inviteRow.classList.remove('hidden');
    }
  };

  resetLobby.onclick = () => {
    if (!window.confirm('Forget this browser’s saved lobby key? Your current permanent lobby link will stop working for this browser.')) return;
    const stored = readStoredLobby();
    clearStoredLobby();
    if (stored && readInviteFromHash() === stored.addr) setHash('');
    if (link().session.isHost && link().signaling?.kind === 'tailcat') link().close();
    renderReset();
    say('Saved lobby link cleared — press Create Lobby to make a new one', 'idle');
  };

  element<HTMLButtonElement>('btn-join').onclick = () => {
    const address = readInviteFromHash();
    if (address) join(address);
    else inviteRow.classList.toggle('hidden');
  };

  element<HTMLButtonElement>('btn-connect-invite').onclick = () => {
    const address = parseInvite(invite.value);
    if (!address) {
      say('Invite must be a tc... address or URL containing #invite=tc...');
      return;
    }
    inviteRow.classList.add('hidden');
    join(address);
  };

  element<HTMLButtonElement>('btn-local-test').onclick = () => {
    const room = params.get('room') || Math.random().toString(36).slice(2, 8);
    const url = new URL(window.location.href);
    url.hash = '';
    url.searchParams.set('transport', 'local');
    url.searchParams.set('room', room);
    url.searchParams.set('role', 'host');
    window.history.replaceState(null, '', url.toString());

    const host = new LocalSignaling('host', room);
    void link().start(host);
    window.open(host.inviteUrl, '_blank', 'noopener');
  };

  element<HTMLButtonElement>('btn-turn-toggle').onclick = () => {
    element('turn-drawer').classList.toggle('hidden');
  };

  // The connection log (diag/connectionLog.ts) in a window of the page; in VR it is on the status page's History.
  element<HTMLButtonElement>('btn-conn-log').onclick = () => {
    element('conn-log-text').textContent = link().watch.text();
    element<HTMLDialogElement>('conn-log').showModal();
  };

  /**
   * Opened from the bookmarked lobby link: wait for a click on the scene (never HUD controls)
   * or a non-modifier keypress while focus is outside the HUD, or clicking Join Lobby.
   */
  function waitForClick(): void {
    const joinNow = (): void => {
      const address = readInviteFromHash();
      if (link().signaling || !address) return;
      stopWaiting?.();
      join(address);
    };
    const onClick = (ev: MouseEvent): void => {
      if (shouldTriggerAutoJoin(ev.target as HTMLElement | null)) joinNow();
    };
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === 'Shift' || ev.key === 'Control' || ev.key === 'Alt' || ev.key === 'Meta') return;
      if (!shouldTriggerAutoJoin(document.activeElement as HTMLElement | null)) return;
      if (shouldTriggerAutoJoin(ev.target as HTMLElement | null)) joinNow();
    };
    say('Lobby link detected — click the scene or "Join Lobby" to connect');
    window.addEventListener('click', onClick);
    window.addEventListener('keydown', onKey);
    stopWaiting = () => {
      window.removeEventListener('click', onClick);
      window.removeEventListener('keydown', onKey);
      stopWaiting = null;
    };
  }

  return {
    /** The name kept from the last visit; '' for none. */
    storedName,
    typedName: (): string => name.value.trim(),
    iceServers(): RTCIceServer[] {
      const urls = turnUrls.value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (urls.length === 0) return [...DEFAULT_ICE_SERVERS];
      const username = turnUser.value.trim();
      return [...DEFAULT_ICE_SERVERS, { urls, ...(username ? { username } : {}), ...(turnPass.value ? { credential: turnPass.value } : {}) }];
    },
    inviteChanged,
    /** The lobby is open. Its link goes into the address bar, so that this page itself can be bookmarked. */
    opened(transport: SignalingTransport): void {
      renderReset();
      if (!transport.inviteUrl) return;
      inviteChanged();
      const hashAt = transport.inviteUrl.indexOf('#');
      if (transport.kind === 'tailcat' && hashAt >= 0) setHash(transport.inviteUrl.slice(hashAt));
    },
    /** It waits for the click that joins the lobby of the address. */
    get waiting(): boolean {
      return stopWaiting !== null;
    },
    /** Waits for it again, as the build before did. */
    waitAgain(): void {
      if (!link().signaling && readInviteFromHash()) waitForClick();
    },
    stopWaiting: (): void => stopWaiting?.(),
    /** Joins by itself when opened via ?transport=local&room=<id>&role=guest or #invite=tc... */
    openFromAddress(): void {
      const room = params.get('room');
      const address = readInviteFromHash();
      if (params.get('transport') === 'local' && room) {
        const role = params.get('role') === 'guest' ? 'guest' : 'host';
        if (!storedName) name.value = role === 'host' ? 'Host' : 'Guest';
        void link().start(new LocalSignaling(role, room));
      } else if (address) {
        // The browser lets a page that was clicked before (a reload) use the microphone and sound at once.
        if (navigator.userActivation?.hasBeenActive === true) join(address);
        else waitForClick();
      }
    },
    dispose(): void {
      window.clearTimeout(nameTimer);
      stopWaiting?.();
    },
  };
}
