/**
 * A photo an agent sends (`picture_send`): to the personas of this page it goes into their own pictures and wakes
 * them; the players, and the friend's personas, are the page's to reach (photos/ops.ts).
 */
import type { Photo } from '../../photos/channel.ts';
import type { Delivered } from '../../photos/ops.ts';
import { playerName, type PlayerSide } from '../../ui/guest.ts';
import type { MinimalAcpHost } from './acp/hostContract.ts';
import type { PictureStore } from './mcp/pictures.ts';
import type { Caller } from './mcp/sessions.ts';
import type { PageOpsRunner } from './pageOps.ts';
import type { ProactiveWakeHub } from './wakeHub.ts';

export interface PhotoShareOptions {
  acp: () => Pick<MinimalAcpHost, 'sessions' | 'instanceOf' | 'agentOf'>;
  pictures: () => Pick<PictureStore, 'save'>;
  wakes: () => Pick<ProactiveWakeHub, 'fire'>;
  page: Pick<PageOpsRunner, 'run'>;
}

export type SentPhoto = Pick<Photo, 'mime' | 'data_b64' | 'note'>;

export function createPhotoShare(options: PhotoShareOptions) {
  /** Whose turn each conversation is in: what it sends on is that player's doing (ui/guest.ts). */
  const turnBy = new Map<string, PlayerSide>();

  const instances = () =>
    (options.acp().sessions?.open ?? []).flatMap(({ key }) => {
      const instance = options.acp().instanceOf(key);
      const name = options.acp().agentOf(key)?.name;
      return instance && name ? [{ key, id: instance.id, name }] : [];
    });

  /** False where it is not in the room, paused, or woken too often. */
  const give = (convo: string, photo: SentPhoto, from: string, player: PlayerSide): boolean => {
    const stored = options.pictures().save(`convo:${convo}`, { source: 'shared', mime: photo.mime, data_b64: photo.data_b64 });
    if (!stored) return false;
    const note = photo.note ? ` They wrote: ${photo.note}` : '';
    const text = `${from} sent you a photo: it is "${stored.id}"; call picture_get with that id to see it.${note}`;
    return options.wakes().fire(convo, { source: 'photo', name: 'photo', text, player });
  };

  return {
    turn(convo: string, player?: PlayerSide): void {
      if (player) turnBy.set(convo, player);
      else turnBy.delete(convo);
    },

    async send(from: Caller, to: string[], photo: SentPhoto): Promise<Delivered> {
      const own = (from.convo !== undefined ? options.acp().agentOf(from.convo)?.name : undefined) ?? from.name;
      const player = (from.convo !== undefined ? turnBy.get(from.convo) : undefined) ?? 'mine';
      const result: Delivered = { delivered: [], failed: [] };
      const rest: string[] = [];
      for (const target of new Set(to.flatMap((t) => (t === 'players' ? ['my_player', 'friend'] : [t])))) {
        const named = target === 'my_player' || target === 'friend' ? [] : instances().filter((i) => i.key !== from.convo && i.name.toLowerCase() === target.toLowerCase());
        if (named.length === 0) rest.push(target);
        else if (named.filter((i) => give(i.key, photo, own, player)).length > 0) result.delivered.push(target);
        else result.failed.push({ to: target, why: 'it cannot be woken now: it is paused, or was sent too much in the last minute' });
      }
      if (rest.length === 0) return result;
      const owner = playerName('mine');
      const label = owner ? `${own} (${owner}'s)` : own;
      const there = (await options.page.run('photo_deliver', { ...photo, from: label, to: rest })) as Delivered;
      return { delivered: [...result.delivered, ...there.delivered], failed: [...result.failed, ...there.failed] };
    },

    /** One of the friend's agents sent it to a persona that runs here. */
    arrived(persona: string, photo: Photo): void {
      // The one that has stood longest, as what the other player says to a persona goes.
      const first = instances().find((i) => i.id === persona);
      if (first) give(first.key, photo, photo.from, 'friend');
    },
  };
}
export type PhotoShare = ReturnType<typeof createPhotoShare>;
