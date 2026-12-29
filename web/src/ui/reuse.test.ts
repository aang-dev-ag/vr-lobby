import { describe, expect, it } from 'vitest';

/**
 * What is read or pressed in the room is built from the components of src/ui/ (AGENTS.md, "build from the
 * reusable components"). Drawing a canvas of one's own is how a one-off element starts, so it fails here.
 */

/** Draws the world itself or a picture of it, not an element a component could be. */
const NOT_ELEMENTS = ['scene/backdrops.ts', 'scene/sceneCapture.ts', 'screen/virtualScreen.ts'];
/** From before the library. This list only gets shorter: take a file off it when it has moved. */
const TO_BE_MOVED = [
  'agentUi/agentPanel.ts',
  'world/chatWindow.ts',
];

const DRAWS = /\bCanvasTexture\b|createElement\(\s*['"]canvas['"]\s*\)|new OffscreenCanvas\b/;

const sources = import.meta.glob<string>(['../**/*.ts', '!../**/*.test.ts', '!../**/*.testhelper.ts', '!./**'], { query: '?raw', import: 'default', eager: true });
const drawing = Object.entries(sources)
  .filter(([, source]) => DRAWS.test(source))
  .map(([path]) => path.replace(/^\.\.\//, ''))
  .sort();

describe('elements in the room come from src/ui/', () => {
  it('draws nothing by hand outside the library', () => {
    const allowed = new Set([...NOT_ELEMENTS, ...TO_BE_MOVED]);
    expect(
      drawing.filter((path) => !allowed.has(path)),
      'use a component of src/ui/, or add the missing one there (docs/UI-COMPONENTS.md)',
    ).toEqual([]);
  });

  it('names every place in the draw order (ui/layers.ts)', () => {
    expect(Object.entries(sources).filter(([, source]) => /renderOrder\s*=\s*-?\d/.test(source)).map(([path]) => path)).toEqual([]);
  });

  it('keeps no file on the lists that no longer draws', () => {
    expect([...NOT_ELEMENTS, ...TO_BE_MOVED].filter((path) => !drawing.includes(path))).toEqual([]);
  });
});
