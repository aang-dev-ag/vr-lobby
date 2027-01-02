/**
 * What the player sets for their agents, and what the agents did (docs/STORAGE.md). All of it is this browser's
 * alone: nothing here is shared with the other player. The bridge holds none of it.
 */
import { defineKind, type Collection, type Log, type Store } from '../../../store/store.ts';
import { keptStore } from '../../../store/kept.ts';
import type { ActivityKind, WireLine } from '../../../persona/agentSetup.ts';

export type { ActivityKind };

export interface Instruction {
  text: string;
}
/** Variables for a program, over the ones in launch.ts. Where the bridge's configuration sets one, that stays. */
export interface LaunchSetup {
  env: Record<string, string>;
}
export interface Activity {
  at_ms: number;
  who: string;
  /** The executable or endpoint it runs on. */
  program: string;
  convo: string;
  what: ActivityKind;
  text: string;
}

/** As much as `persona.instructions` may be. */
const MAX_INSTRUCTION = 8000;
const MAX_ENV = 64;
const MAX_VALUE = 64 * 1024;
export const MAX_ACTIVITY = 5000;
const MAX_ACTIVITY_TEXT = 2000;

const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const readInstruction = (raw: unknown): Instruction | null =>
  object(raw) && typeof raw.text === 'string' ? { text: raw.text.slice(0, MAX_INSTRUCTION) } : null;

function readLaunch(raw: unknown): LaunchSetup | null {
  if (!object(raw) || !object(raw.env)) return null;
  const env = Object.entries(raw.env).filter((e): e is [string, string] => typeof e[1] === 'string' && e[1].length <= MAX_VALUE);
  return { env: Object.fromEntries(env.slice(0, MAX_ENV)) };
}

/** Ids: `all`, or `program:<name>`. */
export const instructionKind = defineKind<Instruction>({ name: 'instruction', read: readInstruction });
/** Ids: the program's name. What authenticates goes in the secret one, which is neither exported nor synced. */
export const launchKind = defineKind<LaunchSetup>({ name: 'launch', read: readLaunch });
export const launchSecretKind = defineKind<LaunchSetup>({ name: 'launch.secret', read: readLaunch, secret: true });

interface Open {
  instructions: Collection<Instruction>;
  launches: Collection<LaunchSetup>;
  secrets: Collection<LaunchSetup>;
  activity: Log<Activity>;
}
let open: Open | null = null;
let opening: Promise<void> | null = null;

const listeners = new Set<() => void>();
const changed = (): void => {
  for (const listener of listeners) listener();
};
export function onActivity(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** As much of the wire as is held, and of one message. */
const MAX_WIRE = 300;
const MAX_WIRE_TEXT = 1500;
const wired: WireLine[] = [];
/** The messages of this page's run, the newest last. Kept in memory only: they are large and many. */
export const wireLines = (): readonly WireLine[] => wired;
export function wire(who: string, to: boolean, line: string): void {
  wired.push({ at_ms: Date.now(), who, to, text: line.length > MAX_WIRE_TEXT ? `${line.slice(0, MAX_WIRE_TEXT)}…` : line });
  if (wired.length > MAX_WIRE) wired.splice(0, wired.length - MAX_WIRE);
}

/** Reads it into memory, once. Without a database there is nothing of it, and agents run as the page is built. */
export function openSetup(store: Store | null = keptStore()): Promise<void> {
  if (!store) return Promise.resolve();
  opening ??= Promise.all([store.collection(instructionKind), store.collection(launchKind), store.collection(launchSecretKind)])
    .then(([instructions, launches, secrets]) => {
      open = { instructions, launches, secrets, activity: store.log<Activity>('activity', MAX_ACTIVITY) };
    })
    .catch((error: unknown) => {
      opening = null;
      console.warn('[vr-lobby] the setup of the agents cannot be read:', error);
    });
  return opening;
}

/** For tests. */
export function closeSetup(): void {
  open = null;
  opening = null;
  wired.length = 0;
}

/** The name a program goes by here: that of another bridge is `<bridge>/<name>`. */
export const programName = (id: string): string => id.slice(id.lastIndexOf('/') + 1);

/** What the player told all agents, and this program's in particular; empty where they told nothing. */
export function playerInstructions(program: string): string {
  if (!open) return '';
  const said = (id: string, heading: string): string[] => {
    const text = open!.instructions.get(id)?.text.trim();
    return text ? [`${heading}\n${text}`] : [];
  };
  return [...said('all', "Your player's instructions for all their agents:"), ...said(`program:${programName(program)}`, 'Notes for the program you run on:')].join('\n');
}

const instructionId = (of: 'all' | 'program', program: string): string => (of === 'all' ? 'all' : `program:${programName(program)}`);

export const instruction = (of: 'all' | 'program', program: string): string => open?.instructions.get(instructionId(of, program))?.text ?? '';

/** Empty text removes it. */
export function setInstruction(of: 'all' | 'program', program: string, text: string): void {
  const id = instructionId(of, program);
  if (text.trim()) open?.instructions.put(id, { text: text.slice(0, MAX_INSTRUCTION) });
  else open?.instructions.remove(id);
}

/** A variable that reads like one that authenticates is kept with the secrets. */
const SECRET = /TOKEN|SECRET|PASSWORD|CREDENTIAL|API_?KEY|AUTHORIZATION|BEARER/i;
export const isSecret = (name: string, value: string): boolean => SECRET.test(name) || SECRET.test(value);

/** The player's own variables of a program, and which of them are secrets. */
export function playerVariables(program: string): Array<{ name: string; value: string; secret: boolean }> {
  const name = programName(program);
  const of = (from: Collection<LaunchSetup> | undefined, secret: boolean) =>
    Object.entries(from?.get(name)?.env ?? {}).map(([variable, value]) => ({ name: variable, value, secret }));
  return [...of(open?.launches, false), ...of(open?.secrets, true)];
}

/** `value` null takes the variable away. */
export function setVariable(program: string, variable: string, value: string | null): void {
  if (!open) return;
  const id = programName(program);
  const secret = value !== null && isSecret(variable, value);
  for (const [collection, takes] of [[open.launches, !secret], [open.secrets, secret]] as const) {
    const env = { ...collection.get(id)?.env };
    if (value !== null && takes) env[variable] = value;
    else delete env[variable];
    if (Object.keys(env).length > 0) collection.put(id, { env });
    else collection.remove(id);
  }
}

export function launchSetup(program: string): Record<string, string> {
  const name = programName(program);
  return { ...open?.launches.get(name)?.env, ...open?.secrets.get(name)?.env };
}

export function record(entry: Omit<Activity, 'at_ms' | 'text'> & { text: string }): void {
  if (!open || !entry.text.trim()) return;
  void open.activity
    .append({ ...entry, at_ms: Date.now(), text: entry.text.trim().slice(0, MAX_ACTIVITY_TEXT) })
    .then(changed)
    .catch((error: unknown) => console.warn('[vr-lobby] the activity log cannot be written:', error));
}

/** Deletes what one conversation did, or without one the whole log. */
export async function forgetActivity(convo?: string): Promise<void> {
  await openSetup();
  await open?.activity.clear(convo === undefined ? undefined : (entry) => entry.convo === convo);
  // The wire's messages do not say whose conversation they are of, and they are of this run only: all go.
  wired.length = 0;
  changed();
}

/** Newest first. */
export async function activity(limit = 100, before?: number): Promise<Array<{ seq: number; value: Activity }>> {
  await openSetup();
  return open ? open.activity.page({ limit, ...(before === undefined ? {} : { before }) }) : [];
}
