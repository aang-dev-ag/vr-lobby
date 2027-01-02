import { describe, expect, it } from 'vitest';
import { copyOfDefault, DEFAULT_MENU, opensOf, PARTS, parseProfile, type PartUse } from './menuDocument.ts';
import { SECTIONS } from './registry.ts';

describe('the room’s own menu', () => {
  it('is a menu a player can copy and keep: it reads back as it was written', () => {
    const copy = copyOfDefault('Mine');
    expect(parseProfile(JSON.stringify(copy))).toEqual({ profile: copy });
    expect(copy.tabs.map((t) => t.name)).toEqual(['Home', 'Room', 'Personas', 'Settings']);
    expect(copy.tabs[0]!.id).not.toBe(DEFAULT_MENU.tabs[0]!.id);
  });

  it('opens only tabs the settings have', () => {
    const opened = (Object.keys(PARTS) as PartUse[]).flatMap((use) => opensOf(use) ?? []);
    expect(opened.length).toBeGreaterThan(5);
    for (const section of opened) expect(SECTIONS.map((s) => s.id)).toContain(section);
  });
});
