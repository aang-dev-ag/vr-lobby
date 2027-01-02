/** Help, talking with the players, an agent's voice, and who it is in the room (`toolsWorld.ts` says how these are written). */
import { MAX_VOLUME } from '../../../ui/soundOptions.ts';
import { HELP } from './help.ts';
import { DEFAULT_WAIT_S, MAX_NOTE_CHARS, MAX_SAY_CHARS, MAX_WAIT_S } from './limits.ts';
import { CHANGES, LOOKS, choice, flag, number, object, text } from './schema.ts';
import type { RoomTool } from './schema.ts';

export const TALK_TOOLS: readonly RoomTool[] = [
  {
    name: 'help_read',
    title: 'Read a manual',
    description: 'The manual of one topic. things: every field of an entity, gizmos, physics, files. build, windows: the parts there are and the language; read it before your first world_build or window_show. rules, scripts, puppet_scripts, shared_scripts: for rules_load. saving: games and art the player keeps. puppets. agents: sessions that lead or are tasks.',
    annotations: LOOKS,
    inputSchema: object({ topic: choice(Object.keys(HELP)) }, ['topic']),
    run: { builtin: 'help_read' },
  },
  {
    name: 'chat_say',
    title: 'Speak to the players',
    description: 'Says a sentence or two in the room, aloud and as a caption under your name. Never links or URLs: those go in a window or your written answer.',
    annotations: CHANGES,
    inputSchema: object({ text: { ...text(), minLength: 1, maxLength: MAX_SAY_CHARS } }, ['text']),
    run: { builtin: 'chat_say' },
  },
  {
    name: 'chat_next',
    title: 'Wait for the players',
    description: 'Waits for the next thing a player says, types or presses for you: {request: {text, from, pointing_at, head, spoken, rules, for_task}}, or {request: null} after timeout_s: call it again. from.player is "mine" (your owner) or "friend". The rest: help_read "agents".',
    annotations: CHANGES,
    inputSchema: object({ timeout_s: { ...number('Less than your client\'s own limit on a call', 0, MAX_WAIT_S), default: DEFAULT_WAIT_S } }),
    run: { builtin: 'chat_next' },
  },
  {
    name: 'voice_set',
    title: 'Choose your voice and its volume',
    description: 'The voice you speak in and how loud. Returns { voice, voices, volume }; without arguments it changes nothing. voice: one of voices, "" for your usual one, until the page reloads. volume: 1 is as made; it is kept.',
    annotations: { ...CHANGES, idempotentHint: true },
    inputSchema: object({ voice: text(), volume: number(undefined, 0, MAX_VOLUME) }),
    run: { builtin: 'voice_set' },
  },
  {
    name: 'agent_set_name',
    title: 'Name this session',
    description: 'The name over your puppet and before what you say. Say what you are here for, such as "Builder", in at most 24 characters. A T3 Code thread gives its own thread_id (and environment_id on a linked environment) instead: its puppet has the thread\'s title and stays until it is settled.',
    annotations: CHANGES,
    inputSchema: object({ name: text(), thread_id: text(), environment_id: text() }),
    run: { builtin: 'agent_set_name' },
  },
  {
    name: 'agent_set_task',
    title: 'Say how your task stands',
    description: 'Tells how your task stands without speaking; your puppet shows it. Call it now and then while you work: the answer says when a player has spoken to you. note adds a line to your conversation, for a step done or your report. thread: where the task\'s own conversation is. agent: the session it is about, if you started that one.',
    annotations: CHANGES,
    inputSchema: object({
      status: choice(['working', 'finished']),
      note: { ...text(), minLength: 1, maxLength: MAX_NOTE_CHARS },
      thread: text(),
      agent: text(),
    }),
    run: { builtin: 'agent_set_task' },
  },
  {
    name: 'agent_set_lead',
    title: 'Say that the players talk to you',
    description: 'Call it once, early, only if you are the agent the player talks to here and the other sessions are tasks; a task never does. Those then speak only when spoken to, and what the player says to nobody in particular comes to you. on: false gives it up. More: help_read "agents".',
    annotations: CHANGES,
    inputSchema: object({ on: flag() }),
    run: { builtin: 'agent_set_lead' },
  },
];
