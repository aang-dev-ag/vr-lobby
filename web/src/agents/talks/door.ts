/**
 * The panels of conversations between personas (agents/host/personaTalk.ts), as the page holds them. All of it is
 * fetched with the first conversation (panels.ts).
 */
import type { TalkPanels } from './panels.ts';
import type { TalkChoice, TalkStage } from './types.ts';

export function createTalkPanels(stage: TalkStage) {
  let part: TalkPanels | null = null;
  let loading: Promise<TalkPanels> | undefined;
  return {
    ops: {
      talk_show: async (args: Record<string, unknown>): Promise<Record<string, never>> => {
        loading ??= import('./panels.ts').then(({ createPanels }) => (part = createPanels(stage)));
        // The next one tries again.
        loading.catch(() => (loading = undefined));
        (await loading).told(args);
        return {};
      },
    },
    /** The conversations of the agent `convo`, the latest first. */
    of: (convo: string): TalkChoice[] => part?.of(convo) ?? [],
    panels: () => (part ? [part.panel] : []),
    movables: () => part?.panel.movables() ?? [],
    elements: () => part?.panel.elements() ?? [],
    update: (): void => part?.update(),
    dispose: (): void => part?.dispose(),
  };
}
