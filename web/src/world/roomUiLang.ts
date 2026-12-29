/** What of the room's UI needs the OpenUI language: one module, so that it is loaded on first use and in one piece. */
export { Program, ProgramError } from '../ui/openui/program.ts';
export { toContent } from '../ui/openui/toContent.ts';
export { windowLibrary, windowPrompt } from '../ui/openui/windowLibrary.ts';
export { readScene, scenePrompt } from './prototypes/sceneLibrary.ts';
