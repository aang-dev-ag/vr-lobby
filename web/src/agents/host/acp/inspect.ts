/**
 * Everything a persona's next instance, or one that exists, is given: what it is told part by part, which
 * tools it has and which of them run unasked, and every setting. Made from the same parts the agent is
 * started with (processes.ts, launch.ts), so that what is shown is what it gets.
 */
import type { AgentSetup, Inspection, Part, ToolSection, Variable } from '../../../persona/agentSetup.ts';
import type { Persona } from '../../../persona/messages.ts';
import { UI_TOOLS } from '../../../agentUi/host/tools.ts';
import { HOSTED_INSTRUCTIONS } from '../mcp/instructions.ts';
import { NOT_HOSTED, ROOM_TOOLS } from '../mcp/tools.ts';
import { memoryToolNames } from '../mcp/toolsMemory.ts';
import { personaToolNames } from '../mcp/toolsPersonas.ts';
import { wakeToolNames } from '../mcp/toolsWakes.ts';
import { hasRoomTool, roomToolGroups } from '../../../persona/host/personas.ts';
import type { Manifest } from '../../../minimalBridge/wire.ts';
import { launchOf } from './launch.ts';
import { firstPrompt, FIRST_PROMPT_END } from './prompts.ts';
import { UNASKED_ROOM_TOOLS } from './roomTools.ts';
import { activity, instruction, onActivity, openSetup, playerVariables, programName, setInstruction, setVariable, wireLines } from './setup.ts';

export interface AgentSetupOptions {
  manifest: () => Manifest | null | undefined;
  /** The executable or endpoint behind the agent offer of a persona, or null. */
  sourceOf: (offer: string) => string | null;
  /** What an instance is told besides: its notes, wake-ups and watched threads. */
  about: (convo: string) => string;
}

const roomNames = (): string[] => [
  ...new Set([
    ...ROOM_TOOLS.map((t) => t.name).filter((n) => !NOT_HOSTED.includes(n)),
    ...UI_TOOLS.map((t) => t.name),
    ...memoryToolNames(),
    ...wakeToolNames(),
    ...personaToolNames(),
  ]),
];

function toolsOf(p: Persona): ToolSection[] {
  const names = roomNames();
  const section = (group: string, on: boolean, some: readonly string[]): ToolSection => ({
    group,
    on,
    free: on ? some.filter((n) => UNASKED_ROOM_TOOLS.includes(n)) : [],
    asked: on ? some.filter((n) => !UNASKED_ROOM_TOOLS.includes(n)) : some,
  });
  return [
    section('Every persona has', true, names.filter((n) => hasRoomTool([], n))),
    ...roomToolGroups().map((g) => section(g.label, p.room_tools.includes(g.id), names.filter((n) => !hasRoomTool([], n) && hasRoomTool([g.id], n)))),
    ...p.mcp.map((pick) => ({ group: `Server “${pick.offer}”, the picked ones`, on: true, free: [], asked: pick.tools })),
  ];
}

function toldOf(p: Persona, program: string, about: string): Part[] {
  const introduction = firstPrompt(p.room_tools).replace(FIRST_PROMPT_END, '').trim();
  return [
    { from: 'Room manual, from the room’s tool server', text: HOSTED_INSTRUCTIONS },
    { from: 'Introduction, before its first request', text: `${introduction}\n\nThe players made you a persona of their own, named "${p.name}". The other player may talk to you too; what they say says so.` },
    { from: `${p.name}’s character and instructions`, text: p.instructions.trim(), edit: 'persona' },
    { from: 'Yours, for all your agents', text: instruction('all', program), edit: 'all' },
    ...(program === '' ? [] : [{ from: `Yours, for agents on ${program}`, text: instruction('program', program), edit: 'program' as const }]),
    { from: 'Added for each instance by the lobby', text: about || 'The names of its memory notes, its wake-ups and the threads it watches.' },
    { from: 'Files on the computer', text: 'None: its program is started so that it reads no AGENTS.md or CLAUDE.md.' },
  ];
}

export function createAgentSetup({ manifest, sourceOf, about }: AgentSetupOptions): AgentSetup {
  const inspect = (p: Persona, convo?: string): Inspection => {
    const source = sourceOf(p.agent.offer);
    const listed = manifest()?.executables.find((e) => e.id === source);
    const program = source === null ? '' : programName(source);
    const launch = source === null ? {} : launchOf(source, manifest());
    const own = new Map(playerVariables(program).map((v) => [v.name, v.secret]));
    const sent: Variable[] = Object.entries(launch.env ?? {}).map(([name, value]) =>
      own.get(name) === true ? { name, value: '', by: 'secret' } : { name, value, by: own.has(name) ? 'yours' : 'lobby' });
    const folders: Array<[string, string]> = Object.entries(launch.env_dirs ?? {});
    const told = toldOf(p, program, convo === undefined ? '' : about(convo));
    // A CLAUDE.md or AGENTS.md is kept out by the variables, which only a bridge that takes them gets.
    const kept = listed?.page_env === true && Object.keys(launch).length > 0;
    return {
      program,
      told: kept ? told : told.map((part) => (part.from === 'Files on the computer' ? { ...part, text: 'As the program itself is set up: the lobby cannot keep its instruction files out here.' } : part)),
      tools: toolsOf(p),
      settings: [
        {
          title: 'Persona',
          rows: [
            ['Id · version', `${p.id} · ${p.rev}`],
            ['Name', p.name],
            ['Voice', p.voice ? (p.voice.voice ?? p.voice.offer) : 'the usual one'],
            ['Colour', p.color ?? 'default'],
            ['Tool groups', p.room_tools.join(', ') || 'none'],
          ],
        },
        {
          title: 'Runs on',
          rows: [
            ['Program', source ?? 'not on offer here'],
            ['Spoken to by', listed?.kind ?? 'unknown'],
            ['Model', p.agent.model ?? 'its usual one'],
            ['Effort', p.agent.effort ?? 'its usual one'],
            ['Folder it runs in', listed?.cwd ?? 'the bridge’s choice'],
            ['Room tools at', manifest()?.mcp_ingress?.url ?? 'nowhere'],
            ['Takes variables from the page', listed?.page_env ? 'yes' : 'no: its bridge sets them all'],
          ],
        },
        ...(folders.length > 0 ? [{ title: 'Private folders, under the bridge’s own', rows: folders }] : []),
      ],
      variables: sent,
    };
  };
  return {
    load: () => openSetup(),
    inspect,
    instruction,
    setInstruction,
    setVariable,
    removeVariable: (program, name) => setVariable(program, name, null),
    activity: async (limit) => (await activity(limit)).map(({ seq, value: { at_ms, who, what, text } }) => ({ seq, at_ms, who, what, text })),
    wire: wireLines,
    onActivity,
  };
}
