import type { ButtonStyle } from './elements.ts';

/** One thing a thing can be told, in its gizmo's menu under sharing. */
export type ThingOption =
  /**
   * `row`: buttons with the same one stand side by side. Without `press` it shows as not to be pressed. `closes`: the
   * menu is put away once it has been pressed, for what it opens to be seen.
   */
  | { kind: 'button'; id: string; label: string; style?: ButtonStyle; row?: string; closes?: boolean; press?: () => void }
  | { kind: 'toggle'; id: string; label: string; value: boolean; set?: (on: boolean) => void }
  | { kind: 'slider'; id: string; label: string; value: number; min: number; max: number; step?: number; shown?: string; set: (value: number) => void }
  | { kind: 'note'; id: string; label: string }
  /** A menu of its own under this one, for what belongs together. */
  | { kind: 'menu'; id: string; label: string; options: readonly ThingOption[] };
