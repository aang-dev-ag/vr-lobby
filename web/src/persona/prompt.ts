/**
 * The approval question of the own bridge, in its window. Its buttons arm a moment after it comes up, and
 * an answer comes from a press on that window alone.
 */
import type * as THREE from 'three';
import type { UiWindows } from '../ui/windows.ts';
import type { Prompt } from '../agents/linkFrames.ts';
import type { AnswerFrame, ApprovalPromptExt } from './instances.ts';
import type { PersonaOptions } from './options.ts';
import { approvalWindow } from './view.ts';

/** The prompt's buttons work only after this long, so that a press that was on its way does nothing. */
export const ARM_MS = 1200;
const PROMPT = 'approval';

export function createApprovalPrompt(deps: {
  opts: PersonaOptions;
  /** A set of windows of its own (controller.ts). */
  prompts: UiWindows;
  headNow: () => { head: THREE.Vector3; forward: THREE.Vector3 };
  now: () => number;
}) {
  const { prompts } = deps;
  let armedAt = Infinity;
  let prompt: (Prompt & ApprovalPromptExt) | null = null;
  /** The permission mode chosen in the approval window that is up; null: it asks. */
  let promptMode: string | null = null;

  const renderPrompt = (fresh = false): void => {
    if (!prompt) return void prompts.close(PROMPT);
    const shown = prompt;
    const armed = deps.now() >= armedAt;
    const modeControl = shown.can_choose_mode
      ? {
          modes: shown.modes,
          chosen: promptMode,
          set: (mode: string | null) => {
            if (!armed) return;
            promptMode = mode;
            renderPrompt();
          },
        }
      : undefined;
    const content = approvalWindow(shown, armed ? (allow, session) => answer(shown, allow, session) : undefined, modeControl);
    prompts.show(PROMPT, content, {
      ...deps.headNow(),
      ...(fresh ? { place: 'front' as const } : {}),
      // The close button is a no.
      onClose: () => answer(shown, false, false),
    });
  };

  const answer = (to: Prompt & ApprovalPromptExt, allow: boolean, session: boolean): void => {
    if (prompt?.id !== to.id) return;
    // The close button is not held back: a no does no harm.
    if (allow && deps.now() < armedAt) return;
    const frame: AnswerFrame = {
      type: 'persona.answer',
      id: to.id,
      allow,
      session,
      ...(allow && to.can_choose_mode && promptMode !== null ? { mode: promptMode } : {}),
    };
    deps.opts.sendBridge(frame);
    prompt = null;
    promptMode = null;
    prompts.close(PROMPT);
    deps.opts.onQuestion?.(false);
  };

  return {
    /** What the bridge asks now; null: nothing. */
    ask(next: (Prompt & ApprovalPromptExt) | null): void {
      const fresh = next !== null && next.id !== prompt?.id;
      const same = next !== null && !fresh;
      prompt = next;
      deps.opts.onQuestion?.(next !== null);
      // Told again about the question that is up: making it again would drop a press that is under way.
      if (same) return;
      if (fresh) {
        armedAt = deps.now() + ARM_MS;
        promptMode = null;
        deps.opts.say(`Needs your OK: ${next.title}`);
      }
      renderPrompt(fresh);
    },
    /** The bridge is gone, and its question with it. */
    gone(): void {
      prompt = null;
      prompts.close(PROMPT);
      deps.opts.onQuestion?.(false);
    },
    update(): void {
      // The buttons arm: the window is made again once. Every making drops a press that is under way.
      if (prompt && Number.isFinite(armedAt) && deps.now() >= armedAt) {
        armedAt = -Infinity;
        renderPrompt();
      }
    },
  };
}
