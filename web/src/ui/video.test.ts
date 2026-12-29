import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { Column, Row, Text, Video, Window, type UiElement } from './elements.ts';
import { roughMeasure } from './fonts.ts';
import { layoutElements, type Layout } from './layout.ts';
import { isAddress, playableAddress, videoProblems, type VideoSources } from './video.ts';
import { VideoSet } from './videoPlayer.ts';
import { HEADER_PX, UiWindow } from './window.ts';

/** A `<video>` as far as the players use one; `arrive` is what a browser says once a frame is there. */
class FakeVideo extends EventTarget {
  src = '';
  srcObject: unknown = null;
  crossOrigin: string | null = null;
  playsInline = false;
  muted = false;
  paused = true;
  readyState = 0;
  videoWidth = 0;
  videoHeight = 0;
  loads = 0;
  // A browser sends media events later, never from inside `play()` or `pause()`.
  play = async (): Promise<void> => {
    this.paused = false;
  };
  pause(): void {
    this.paused = true;
  }
  load(): void {
    this.loads++;
  }
  removeAttribute(): void {
    this.src = '';
  }
  arrive(width = 640, height = 360): void {
    this.readyState = 4;
    this.videoWidth = width;
    this.videoHeight = height;
    this.dispatchEvent(new Event('loadeddata'));
  }
}

function page(sources?: VideoSources) {
  const made: FakeVideo[] = [];
  const createElement = (): HTMLVideoElement => {
    const video = new FakeVideo();
    made.push(video);
    return video as unknown as HTMLVideoElement;
  };
  return { made, options: { createElement, ...(sources ? { sources } : {}) } };
}

/** A room with screens that come and go. */
function room() {
  const screens = new Map<string, HTMLVideoElement>();
  const sources: VideoSources = { videoNames: () => [...screens.keys()], videoNamed: (name) => screens.get(name) ?? null };
  const share = (name: string): { stream: object } => {
    const stream = {};
    screens.set(name, { srcObject: stream } as unknown as HTMLVideoElement);
    return { stream };
  };
  return { screens, sources, share };
}

/** A window's videos, laid out the way the window does it. */
function laidOut(sources?: VideoSources) {
  const { made, options } = page(sources);
  let children: readonly UiElement[] = [];
  let layout: Layout;
  const set: VideoSet = new VideoSet(options, () => draw());
  const draw = (): void => {
    set.begin();
    layout = layoutElements(children, 952, roughMeasure, () => {}, set);
    set.end();
  };
  const texts = (): string[] => layout.ops.flatMap((op) => (op.op === 'text' ? [op.text] : []));
  return {
    made,
    set,
    show: (...next: UiElement[]) => {
      children = next;
      draw();
    },
    texts,
    buttons: () => texts().filter((t) => /^(Load from|Try again|Play|Pause|Mute|Unmute)/.test(t)),
    /** Presses the button with this label. */
    press: (label: string) => {
      const text = layout.ops.find((op) => op.op === 'text' && op.text.startsWith(label));
      const hit = layout.hits.find((h) => text && text.x >= h.x && text.x < h.x + h.w && text.y >= h.y && text.y < h.y + h.h);
      expect(hit, `a button "${label}"`).toBeDefined();
      hit!.press!();
    },
    meshes: () => set.group.children as THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>[],
  };
}

const URL_A = 'https://films.example/a.mp4';

describe('a video by address', () => {
  it('asks nothing of the server until the player presses the button that names it', () => {
    const view = laidOut();
    view.show(Video(URL_A, 'A film'));
    expect(view.made).toHaveLength(0);
    expect(view.buttons()).toEqual(['Load from films.example']);
    view.show(Video(URL_A, 'A film'));
    view.set.tick();
    expect(view.made).toHaveLength(0);

    view.press('Load from');
    expect(view.made).toHaveLength(1);
    expect(view.made[0]!.src).toBe(URL_A);
    expect(view.made[0]!.crossOrigin).toBe('anonymous');
    expect(view.buttons()).toEqual(['Pause', 'Mute']);
  });

  it('asks again for another address, also on the same server', () => {
    const view = laidOut();
    view.show(Video(URL_A));
    view.press('Load from');
    view.show(Video(`${URL_A}?who=you`));
    expect(view.made).toHaveLength(1);
    expect(view.made[0]!.src).toBe('');
    expect(view.buttons()).toEqual(['Load from films.example']);
  });

  it('keeps the end of a long host on the button, where its owner is named', () => {
    const view = laidOut();
    view.show(Video(`https://www.youtube.com.${'a'.repeat(60)}.evil.example/x.mp4`));
    const [label] = view.buttons();
    expect(label).toMatch(/^Load from ….*\.evil\.example$/);
  });

  it.each(['http://films.example/a.mp4', 'data:video/mp4;base64,AAAA', 'blob:https://x', 'javascript:alert(1)', '//films.example/a.mp4', 'https://me:secret@films.example/a.mp4', 'file:///etc/passwd'])(
    'never plays %s',
    (address) => {
      expect(isAddress(address)).toBe(true);
      expect(playableAddress(address)).toBeNull();
      const view = laidOut();
      view.show(Video(address));
      expect(view.buttons()).toEqual([]);
      expect(view.meshes()[0]!.visible).toBe(false);
      expect(view.made).toHaveLength(0);
    },
  );

  it('plays with sound, and is paused and muted by the player', () => {
    const view = laidOut();
    view.show(Video(URL_A));
    view.press('Load from');
    const video = view.made[0]!;
    expect([video.paused, video.muted]).toEqual([false, false]);
    view.press('Pause');
    expect(video.paused).toBe(true);
    view.show(Video(URL_A));
    view.press('Mute');
    expect(video.muted).toBe(true);
    view.show(Video(URL_A));
    expect(view.buttons()).toEqual(['Play', 'Unmute']);
  });

  it('says when it cannot be played, and tries again only on a press', () => {
    const view = laidOut();
    view.show(Video(URL_A));
    view.press('Load from');
    view.made[0]!.dispatchEvent(new Event('error'));
    expect(view.texts().join(' ')).toContain('cannot be played');
    expect(view.made[0]!.src).toBe('');
    expect(view.made).toHaveLength(1);
    view.press('Try again from');
    expect(view.made).toHaveLength(2);
    expect(view.made[1]!.src).toBe(URL_A);
  });
});

describe('the player of a video', () => {
  it('stays through redraws and new content around it, and is freed with its element', () => {
    const view = laidOut();
    view.show(Video(URL_A));
    view.press('Load from');
    const video = view.made[0]!;
    video.arrive();
    const texture = view.meshes()[0]!.material.map!;
    expect((texture as THREE.VideoTexture).isVideoTexture).toBe(true);
    let freed = 0;
    texture.addEventListener('dispose', () => freed++);

    view.show(Text('Now showing'), Column([Video(URL_A, 'still the same')]));
    expect(view.made).toHaveLength(1);
    expect(view.meshes()[0]!.material.map).toBe(texture);
    expect(video.paused).toBe(false);

    view.show(Text('Gone'));
    expect(video.paused).toBe(true);
    expect(video.src).toBe('');
    expect(video.loads).toBe(1);
    expect(freed).toBe(1);
    expect(view.meshes()).toHaveLength(0);
  });

  it('gets a new texture when the picture changes size, as a shared window does', () => {
    const view = laidOut();
    view.show(Video(URL_A));
    view.press('Load from');
    view.made[0]!.arrive(640, 360);
    const first = view.meshes()[0]!.material.map;
    view.made[0]!.videoWidth = 800;
    view.made[0]!.dispatchEvent(new Event('resize'));
    expect(view.meshes()[0]!.material.map).not.toBe(first);
  });

  it('shows at most four', () => {
    const view = laidOut();
    view.show(...[1, 2, 3, 4, 5].map((n) => Video(`https://films.example/${n}.mp4`)));
    expect(view.buttons()).toHaveLength(4);
    expect(view.meshes()).toHaveLength(4);
    expect(view.texts()).toContain('A window shows at most 4 videos');
  });
});

describe('a screen by name', () => {
  it('plays muted in an element of its own, with no sound to turn on', () => {
    const { sources, share } = room();
    const { stream } = share('friend-screen');
    const view = laidOut(sources);
    view.show(Video('friend-screen'));
    const video = view.made[0]!;
    expect(video.srcObject).toBe(stream);
    expect([video.muted, video.src]).toEqual([true, '']);
    expect(view.buttons()).toEqual(['Pause']);
    view.press('Pause');
    expect(video.paused).toBe(true);
    // The room's own element is not touched.
    expect(sources.videoNamed('friend-screen')!.srcObject).toBe(stream);
  });

  it('is waited for, followed to another stream, and let go when it ends', () => {
    const { sources, share, screens } = room();
    const view = laidOut(sources);
    view.show(Video('my-screen'));
    expect(view.made).toHaveLength(0);
    expect(view.texts().join(' ')).toContain('Waiting for my-screen');

    share('my-screen');
    view.set.tick();
    expect(view.made).toHaveLength(1);
    view.set.tick();
    expect(view.made).toHaveLength(1);

    const { stream } = share('my-screen');
    view.set.tick();
    expect(view.made[1]!.srcObject).toBe(stream);
    expect(view.made[0]!.srcObject).toBeNull();

    screens.clear();
    view.set.tick();
    expect(view.made[1]!.srcObject).toBeNull();
    expect(view.texts().join(' ')).toContain('Waiting for my-screen');
  });
});

describe('videoProblems', () => {
  it('tells an agent which names there are', () => {
    const { sources, share } = room();
    share('friend-screen');
    const content = Window('', [Column([Video('friend-screen'), Video('tv')]), Video('http://x.example/a.mp4'), Video(URL_A)]);
    expect(videoProblems(content, sources)).toEqual(['there is no video source "tv"; there are: friend-screen; or give an https:// address', 'Video: only https:// addresses can be played']);
    expect(videoProblems(Window('', [Video('tv')]), undefined)[0]).toContain('there are none right now');
  });
});

describe('a video in a window', () => {
  /** Presses what is at `x`,`y` of the window's canvas. */
  function press(window: UiWindow, x: number, y: number): void {
    const mesh = window.group.children[0]!;
    const height = window.heightPx;
    const at = new THREE.Vector3((x / 1024 - 0.5) * mesh.scale.x, (0.5 - y / height) * mesh.scale.y, 1).add(window.group.position);
    window.aim(at, new THREE.Vector3(0, 0, -1));
    window.press();
    window.release();
  }

  it('lies over its place, is cut off where the window scrolls, and goes with the window', () => {
    const { sources, share } = room();
    share('my-screen');
    const { made, options } = page(sources);
    const window = new UiWindow({ onClose: () => {}, measure: roughMeasure, videos: options });
    window.setContent(Window('TV', [Video('my-screen'), ...Array.from({ length: 30 }, (_, i) => Text(`line ${i}`))]));
    made[0]!.arrive();
    window.update(new THREE.Vector3(0, 0, 1));

    const surface = window.group.children[0]!;
    const video = window.group.children[1]!.children[0] as THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
    const metres = surface.scale.x / 1024;
    const top = (): number => video.position.y + video.scale.y / 2;
    expect(video.visible).toBe(true);
    expect(video.scale.x).toBeCloseTo(952 * metres);
    expect(video.scale.y).toBeCloseTo((952 / (16 / 9)) * metres);
    expect(top()).toBeCloseTo(surface.scale.y / 2 - HEADER_PX * metres);
    expect(video.position.z).toBeGreaterThan(0);

    window.scroll(200);
    window.update(new THREE.Vector3(0, 0, 1));
    // Its top stays at the edge of the content; what has scrolled past is cut from the picture's top.
    expect(top()).toBeCloseTo(surface.scale.y / 2 - HEADER_PX * metres);
    expect(video.scale.y).toBeCloseTo((952 / (16 / 9) - 200) * metres);
    const map = video.material.map!;
    expect(map.offset.y).toBeCloseTo(0);
    expect(map.repeat.y).toBeCloseTo(1 - 200 / (952 / (16 / 9)));

    window.scroll(600);
    window.update(new THREE.Vector3(0, 0, 1));
    expect(video.visible).toBe(false);

    window.dispose();
    expect(made[0]!.srcObject).toBeNull();
    expect(window.group.children.every((c) => c.children.length === 0)).toBe(true);
  });

  /** A 2D context that notes what is drawn, and within which clip. */
  function canvas() {
    const drawn: Array<{ source: unknown; at: number[]; clip: number[] }> = [];
    let clip: number[] = [];
    const ctx = {
      save: () => {},
      restore: () => void (clip = []),
      beginPath: () => {},
      rect: (...args: number[]) => void (clip = args),
      clip: () => {},
      drawImage: (source: unknown, ...at: number[]) => void drawn.push({ source, at, clip }),
    };
    return { ctx: ctx as unknown as CanvasRenderingContext2D, drawn };
  }

  it('draws a film into a copy of its canvas, where and as far as it shows', () => {
    const { made, options } = page();
    const window = new UiWindow({ onClose: () => {}, measure: roughMeasure, videos: options });
    window.setContent(Window('TV', [Video(URL_A), ...Array.from({ length: 30 }, (_, i) => Text(`line ${i}`))]));
    const nothing = canvas();
    window.drawVideos(nothing.ctx);
    expect(nothing.drawn).toEqual([]);

    press(window, 512, HEADER_PX + 952 / (16 / 9) + 18 + 46);
    made[0]!.arrive();
    const whole = canvas();
    window.drawVideos(whole.ctx);
    const h = 952 / (16 / 9);
    expect(whole.drawn).toEqual([{ source: made[0], at: [36, HEADER_PX, 952, h], clip: [36, HEADER_PX, 952, h] }]);

    window.scroll(200);
    const scrolled = canvas();
    window.drawVideos(scrolled.ctx);
    expect(scrolled.drawn).toEqual([{ source: made[0], at: [36, HEADER_PX - 200, 952, h], clip: [36, HEADER_PX, 952, h - 200] }]);

    window.scroll(600);
    const gone = canvas();
    window.drawVideos(gone.ctx);
    expect(gone.drawn).toEqual([]);
  });

  it('never draws a screen into a copy, the player’s own or the friend’s', () => {
    const { sources, share } = room();
    const names = ['my-screen', 'my-screen:c1', 'bridge:desk', 'friend-screen'];
    for (const name of names) share(name);
    const { made, options } = page(sources);
    const window = new UiWindow({ onClose: () => {}, measure: roughMeasure, videos: options });
    window.setContent(Window('Screens', [Row(names.map((name) => Video(name)))]));
    for (const video of made) video.arrive();
    window.update(new THREE.Vector3(0, 0, 1));
    expect(window.group.children[1]!.children.map((m) => m.visible)).toEqual([true, true, true, true]);
    const copy = canvas();
    window.drawVideos(copy.ctx);
    expect(copy.drawn).toEqual([]);
  });

  it('loads an address when its button is pressed in the room', () => {
    const { made, options } = page();
    const window = new UiWindow({ onClose: () => {}, measure: roughMeasure, videos: options });
    window.setContent(Window('TV', [Video(URL_A)]));
    // The button is under the 16:9 place of the picture.
    press(window, 512, HEADER_PX + 952 / (16 / 9) + 18 + 46);
    expect(made.map((v) => v.src)).toEqual([URL_A]);
  });
});
