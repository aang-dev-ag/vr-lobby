/**
 * The panels of conversations between personas: each a window with all of its lines, which both players see. Here is
 * which conversations there are, and which of them the player hid.
 */
import { Transcript, Window, type UiContent } from '../../ui/elements.ts';
import { TRANSCRIPT_ROW_PX } from '../../ui/transcript.ts';
import { UiWindows } from '../../ui/windows.ts';
import type { TalkChoice, TalkStage, TalkView } from './types.ts';

/** Rows that show at once; the rest is scrolled to. */
const ROWS = 12;
/** So many are in an agent's menu. */
const MAX_CHOICES = 5;

/** Of who came first, second and so on. */
const TONES = ['agent', 'user', 'friend', 'good'] as const;
const titleOf = ({ between }: TalkView): string => (between.length < 3 ? between.join(' and ') : `${between.slice(0, -1).join(', ')} and ${between.at(-1)}`);

export function talkContent(talk: TalkView): UiContent {
  const lines = talk.lines.flatMap(({ from, text }, id) => [
    { kind: 'who' as const, text: from, tone: TONES[Math.max(0, talk.between.indexOf(from)) % TONES.length]!, id },
    { kind: 'text' as const, text, id },
  ]);
  return { ...Window(titleOf(talk), [Transcript(lines, 'Nothing said yet.')]), subtitle: talk.turn === null ? 'The conversation is over' : `${talk.turn} speaks next` };
}

export function createPanels(stage: TalkStage) {
  const windows = new UiWindows(undefined, undefined, { stickToEnd: true, fixedHeight: true, viewPx: ROWS * TRANSCRIPT_ROW_PX, resizable: 'reflow', forBoth: true });
  stage.scene.add(windows.group);
  const talks = new Map<string, TalkView>();

  const show = (talk: TalkView): void => {
    const { pos, forward } = stage.getListenerPose();
    windows.show(talk.id, talkContent(talk), { head: pos, forward, shared: true });
  };

  return {
    panel: windows,

    /**
     * A conversation began, went on or ended. `past`: it does not come up by itself, as it is from before the page was
     * loaded or stands in the friend's panel already.
     */
    told(args: Record<string, unknown>): void {
      const { past, ...talk } = args as unknown as TalkView & { past?: true };
      const fresh = !talks.has(talk.id);
      talks.set(talk.id, talk);
      if (fresh && !past) {
        // The next conversation of a persona takes the place of its last one.
        for (const last of talks.values()) if (last.ended && last.convos.some((c) => talk.convos.includes(c))) windows.close(last.id);
      }
      // One that the player hid stays hidden, until they show it from the menu of either persona.
      if (windows.holds(talk.id) || (fresh && !past)) show(talk);
    },

    of: (convo: string): TalkChoice[] =>
      [...talks.values()]
        .filter((t) => t.convos.includes(convo) && t.lines.length > 0)
        .sort((a, b) => b.started_ms - a.started_ms)
        .slice(0, MAX_CHOICES)
        .map((t) => ({
          id: t.id,
          label: `${titleOf(t)}, ${new Date(t.started_ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
          open: windows.has(t.id),
          toggle: () => {
            const here = windows.has(t.id);
            // One that stands in another room is opened anew in this one.
            windows.close(t.id);
            if (!here) show(t);
          },
        })),

    update(): void {
      windows.update(stage.getListenerPose().pos);
    },
    dispose: (): void => windows.dispose(),
  };
}
export type TalkPanels = ReturnType<typeof createPanels>;
