import { describe, expect, it } from 'vitest';
import { findMain, isPath, readPicked } from './bundle.ts';
import { openFiles } from './code.ts';
import { makeZip } from './zip.testhelper.ts';

const blob = (text = 'x'): Blob => new Blob([text]);
const zip = (file: Blob) => [{ path: 'tv.zip', blob: file }];

describe('what is picked', () => {
  const project = {
    'tv-room-plugin/': '',
    'tv-room-plugin/serve.mjs': 'serve',
    'tv-room-plugin/README.md': 'read me',
    'tv-room-plugin/dist/tv-room.plugin.js': 'script',
    'tv-room-plugin/dist/assets/emulator.js': 'emulator',
    'tv-room-plugin/dist/assets/font.css': 'css',
    'tv-room-plugin/dist/.DS_Store': 'noise',
    '__MACOSX/tv-room-plugin/dist/tv-room.plugin.js': 'noise',
  };

  it('is a zip of a whole project, of which the plugin is what lies with its script', async () => {
    for (const how of [{}, { stored: true }, { extra: 9 }]) {
      const { main, files } = await readPicked(zip(await makeZip(project, how)));
      expect(main).toBe('tv-room.plugin.js');
      expect([...files.keys()].sort()).toEqual(['assets/emulator.js', 'assets/font.css', 'tv-room.plugin.js']);
      expect(await files.get('assets/emulator.js')!.text()).toBe('emulator');
      expect(files.get('assets/font.css')!.type).toBe('text/css');
    }
  });

  it('is a folder, or one script', async () => {
    const { main, files } = await readPicked([{ path: 'moon/moon.js', blob: blob() }, { path: 'moon/sky.png', blob: blob() }]);
    expect([main, ...files.keys()]).toEqual(['moon.js', 'moon.js', 'sky.png']);
    expect((await readPicked([{ path: 'moon-deck.js', blob: blob() }])).main).toBe('moon-deck.js');
  });

  it('is refused with words for the player', async () => {
    const whole = await makeZip(project);
    await expect(readPicked(zip(whole.slice(0, whole.size - 40)))).rejects.toThrow(/damaged/);
    await expect(readPicked(zip(blob('not a zip')))).rejects.toThrow(/damaged/);
    await expect(readPicked([{ path: 'a.png', blob: blob() }])).rejects.toThrow(/no plugin/);
    expect(() => findMain(['a.js', 'b.js'])).toThrow(/several/);
    expect(findMain(['a.js', 'lib/b.js'])).toBe('a.js');
    expect(['a/b.js', '../b.js', '/b.js', 'a//b', 'a\\b'].map(isPath)).toEqual([true, false, false, false, false]);
  });
});

it('a script finds the files beside it, by `asset` and by its own `new URL`', async () => {
  const files = openFiles('tv', { main: 'dist/tv.plugin.js', files: new Map([['dist/tv.plugin.js', blob()], ['dist/assets/a b.txt', blob('hello')]]) });
  const address = files.asset('./assets/a b.txt');
  expect(address).toMatch(/^blob:/);
  expect(await (await fetch(address)).text()).toBe('hello');
  const urls = (globalThis as Record<symbol, unknown>)[Symbol.for('vr-lobby.plugin-urls')] as Map<string, typeof URL>;
  const Own = [...urls.values()].at(-1)!;
  expect(new Own('./assets/a b.txt', files.url).href).toBe(address);
  expect(new Own('/x', 'https://example.org/y').href).toBe('https://example.org/x');
  expect(files.asset('https://example.org/x.png')).toBe('https://example.org/x.png');
  // As a .gltf names its pictures.
  expect(files.resolve(`${files.beside('assets/model.gltf')}a%20b.txt`)).toBe(address);
  for (const path of ['none.png', '../../other/x.js']) expect(() => files.asset(path), path).toThrow(/has no file/);
  files.close();
  expect([...urls.values()]).not.toContain(Own);
});
