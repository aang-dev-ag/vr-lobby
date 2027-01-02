/** What the page and its agents know of the behaviors saved on the friend's computer (friendBehaviors.ts). */
import type { GamesFolder } from '../world/gamesFolderTypes.ts';
import type { Scalar } from '../world/rules/types.ts';
import type { WorldBehaviorsMessage } from '../world/types.ts';

export interface FriendBehavior {
  name: string;
  about: string;
  vars: Record<string, Scalar>;
  /** Only of one that was asked for by name. */
  script?: string;
}

export interface FriendAnswer {
  /** `absent`: no friend is connected. `silent`: their page did not answer in time; an older one never does. */
  state: 'answered' | 'silent' | 'absent';
  behaviors: FriendBehavior[];
}

export interface FriendBehaviors {
  /** The one of that name, with its script, or all without. Never rejects. */
  ask(name?: string): Promise<FriendAnswer>;
}

export interface FriendBehaviorsOptions {
  /** Whether a friend with a world is there. */
  connected: () => boolean;
  send: (message: WorldBehaviorsMessage) => void;
  /** The behaviors of the games on this computer are offered to the friend as the saved ones are. */
  games?: Pick<GamesFolder, 'behaviors' | 'behavior'>;
}
