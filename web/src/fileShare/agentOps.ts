/** What agents do with shared files (`file_share`, `file_list`): they offer one to the friend, and see what became of it. */
import { WorldError } from '../world/types.ts';
import type { FileShare, ShareView } from './host.ts';

export interface AgentFile {
  name: string;
  blob: Blob;
  /** What the agent writes beside it. */
  about?: string;
  /** The agent's name. */
  agent: string;
}

export interface AgentOffer {
  id: string;
  name: string;
  size_bytes: number;
  from: 'mine' | 'friend';
  state: ShareView['state'];
  received_bytes?: number;
  problem?: string;
}

export interface AgentFileDeps {
  files: Pick<FileShare, 'reachable' | 'list' | 'takeBack'>;
  /** Offers it as the player's own choice of a file is offered; gives the offer's id. */
  offer: (files: readonly File[], about: string) => Promise<string>;
  friendName: () => string;
  say: (text: string) => void;
}

const shown = ({ id, name, total, direction, state, received, problem }: ShareView): AgentOffer => ({
  id,
  name,
  size_bytes: total,
  from: direction === 'out' ? 'mine' : 'friend',
  state,
  ...(state === 'downloading' ? { received_bytes: received } : {}),
  ...(problem ? { problem } : {}),
});

export function createAgentFileOps({ files, offer, friendName, say }: AgentFileDeps) {
  return {
    async file_offer({ name, blob, about, agent }: AgentFile): Promise<AgentOffer & { friend_here: boolean }> {
      const note = about?.trim();
      const id = await offer([new File([blob], name, { type: blob.type })], note ? `From ${agent}: ${note}` : `From ${agent}`).catch((err: unknown) => {
        throw new WorldError('invalid', err instanceof Error ? err.message : String(err));
      });
      say(`${agent} offers ${name} to ${friendName() || 'your friend'}`);
      return { id, name, size_bytes: blob.size, from: 'mine', state: 'offered', friend_here: files.reachable };
    },
    async file_offers({ take_back }: { take_back?: string }): Promise<{ friend_here: boolean; files: AgentOffer[] }> {
      if (take_back !== undefined) {
        if (!files.list().some(({ id, direction }) => id === take_back && direction === 'out')) throw new WorldError('not_found', `your player offers nothing with the id "${take_back}"`);
        files.takeBack(take_back);
      }
      return { friend_here: files.reachable, files: files.list().map(shown) };
    },
  };
}
