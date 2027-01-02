/** What the page knows of the games that are files in a folder on this player's computer (gamesFolder.ts). */
import type { FriendBehavior } from '../agents/friendBehaviorTypes.ts';
import type { Scalar } from './rules/types.ts';

/** What the wrist menu needs of one. */
export interface FolderGameInfo {
  /** Of its rule set. */
  name: string;
  title: string;
  /** Entities with this tag are the game's: they are removed when the player stops it. */
  tag?: string;
  /** The folder of the Assets tab it names for itself (rules/assetFolders.ts). */
  in?: string;
}

export interface FolderGame extends FolderGameInfo {
  script: string;
  shared?: boolean;
  vars?: Record<string, Scalar>;
  /** The models, pictures and sounds that come with it as files: they are put into the room before it starts. */
  assets?: FolderAsset[];
}

/** A file of a game that is not text, as it was read. */
export interface FolderAsset {
  /** Its path in the game's folder. */
  file: string;
  data_b64: string;
}

/** A behavior that comes with a game. */
export interface FolderBehavior extends FriendBehavior {
  script: string;
  /** The title of the game. */
  game: string;
}

export interface FolderEntry {
  name: string;
  dir: boolean;
  /** Another one after the file was changed; absent where that cannot be told. */
  stamp?: string;
}

/**
 * The files the bridge reads for the page. What is wrong with a file is a `WorldError`; any other rejection
 * means that the bridge did not answer, which says nothing about the file.
 */
export interface BridgeFiles {
  /** Null where there is no such folder. */
  list(path: string): Promise<FolderEntry[] | null>;
  /** The whole file, which has to be UTF-8 text of at most `maxBytes`. */
  text(path: string, maxBytes: number): Promise<string>;
  /** The whole file of at most `maxBytes`, whatever it holds, in base64. */
  base64(path: string, maxBytes: number): Promise<string>;
}

export interface GamesFolder {
  /** As last read. */
  readonly games: readonly FolderGameInfo[];
  /** What was left out of the folder at the last reading, and why: a line each. */
  readonly problems: readonly string[];
  /** Looks for changed files, unless it did so a moment ago. Never rejects, and does not wait long. */
  refresh(): Promise<void>;
  /** The game with its script as the file is now, or as last read without the bridge. */
  open(name: string): Promise<FolderGame>;
  /** Of every game, after a `refresh`. */
  behaviors(): Promise<FolderBehavior[]>;
  /** The one of that name as its file is now; null where no game has it. */
  behavior(name: string): Promise<FolderBehavior | null>;
  /** A bridge that reads files is connected, or, with null, it is gone. */
  attach(files: BridgeFiles | null): void;
}
