/** Inline Refresh dialog overlay shared by every Studio screen (works for outdated and fresh instances alike). */
import { Button, Text, Title, Toggle, type UiContent, type UiElement } from '../../ui/elements.ts';
import type { PanelActions, RefreshDialogState } from './model.ts';
import { side } from './model.ts';

export function refreshDialogContent(r: RefreshDialogState, a: PanelActions): UiElement[] {
  const about = r.outdated
    ? `Starts a fresh ${r.name} in the same spot with today’s settings. The current one is saved under Put away so you can bring it back.`
    : `Starts a clean session for ${r.name} in the same spot. The current one is saved under Put away so you can bring it back.`;
  const memoryLabel = r.memoryCount > 0 ? `Keep memory notes (${r.memoryCount})` : 'Keep memory notes';
  return [
    Title(`Refresh ${r.name}`, r.outdated ? 'warn' : 'accent'),
    Text(about, 'muted'),
    { ...Toggle(memoryLabel, r.bring.memory, (memory) => a.setRefreshBring({ memory })), key: 'refresh:memory' } as UiElement,
    { ...Toggle('Keep chat transcript (last 100 lines)', r.bring.history, (history) => a.setRefreshBring({ history })), key: 'refresh:history' } as UiElement,
    side(
      { ...Button(`Refresh ${r.name} now`, () => a.confirmRefresh(), 'primary'), key: 'refresh:confirm' } as UiElement,
      [{ ...Button('Cancel', () => a.closeRefresh()), key: 'refresh:cancel' } as UiElement, 240],
    ),
  ];
}

export function withRefreshDialog(content: UiContent, r: RefreshDialogState | null, a: PanelActions): UiContent {
  if (!r || content.dialog) return content;
  return {
    ...content,
    dialog: refreshDialogContent(r, a),
    dialogTone: r.outdated ? 'warn' : 'accent',
  };
}
