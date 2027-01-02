import { describe, expect, it, vi } from 'vitest';
import { Html } from './elements.ts';
import { createHtmlLayout, HTML_MAX_HEIGHT, layoutHtml, MAX_PER_WINDOW, paintedHeight, svgOf, type Picture, type Render } from './html.ts';
import { cleanCss, cleanDocument, type SourceNode } from './htmlClean.ts';
import { layoutElements } from './layout.ts';
import type { Op, Pass } from './ops.ts';

const HTML_NS = 'http://www.w3.org/1999/xhtml';
const SVG_NS = 'http://www.w3.org/2000/svg';

/** A parsed tree, as a parser would give it. */
function el(name: string, attributes: Record<string, string> = {}, children: Array<SourceNode | string> = [], ns = HTML_NS): SourceNode {
  return {
    nodeType: 1,
    nodeValue: null,
    localName: name,
    namespaceURI: ns,
    attributes: Object.entries(attributes).map(([n, value]) => ({ name: n, value, namespaceURI: null })),
    childNodes: children.map((c) => (typeof c === 'string' ? { nodeType: 3, nodeValue: c, childNodes: [] } : c)),
  };
}

const clean = (...body: Array<SourceNode | string>) => cleanDocument(el('html', {}, [el('head'), el('body', {}, body)]), 6);
const inBody = (...body: Array<SourceNode | string>) => clean(...body).body.replace(/^.*?<body>|<\/body>.*$/g, '');

describe('the HTML that is carried into the picture', () => {
  it('keeps text, classes and styles, escaped', () => {
    expect(inBody(el('p', { class: 'a"b', style: 'color:red' }, ['1 < 2 & 3']))).toBe('<p class="a&quot;b" style="color:red">1 &lt; 2 &amp; 3</p>');
    expect(clean().body).toBe(`<html xmlns="${HTML_NS}"><body></body></html>`);
  });

  it('leaves out what runs, loads or takes input, with what is in it', () => {
    for (const name of ['script', 'iframe', 'object', 'embed', 'link', 'meta', 'base', 'video', 'audio', 'input', 'textarea', 'select', 'template', 'noscript']) {
      expect(inBody(el(name, {}, ['x'])), name).toBe('');
    }
    expect(inBody(el('form', { action: '/x' }, [el('b', {}, ['kept'])]))).toBe('<b>kept</b>');
    expect(inBody(el('my-thing', { onclick: 'x()' }, ['kept']))).toBe('kept');
  });

  it('leaves out event handlers, addresses and namespace tricks', () => {
    const bad = { onclick: 'x()', ONLOAD: 'x()', href: 'https://a', src: 'https://a', background: 'https://a', ping: 'https://a', action: 'x', xmlns: 'evil', 'xmlns:x': 'e', 'a"b': 'x' };
    expect(inBody(el('a', { ...bad, title: 't' }, ['link']))).toBe('<a title="t">link</a>');
  });

  it('says what a picture from elsewhere was to show, and keeps one that is in the document', () => {
    expect(inBody(el('img', { src: 'https://example.com/cat.png', alt: 'a cat' }))).toBe('<span class="ui-missing">a cat</span>');
    expect(inBody(el('img', { src: 'data:image/svg+xml,<svg/>' }))).toBe('<span class="ui-missing">picture</span>');
    expect(inBody(el('img', { src: 'data:image/png;base64,AAAA', width: '8' }))).toBe('<img width="8" src="data:image/png;base64,AAAA"></img>');
  });

  it('keeps drawings, without what can repeat itself', () => {
    const svg = (name: string, attributes: Record<string, string> = {}, children: SourceNode[] = []) => el(name, attributes, children, SVG_NS);
    const drawn = inBody(
      svg('svg', { viewBox: '0 0 10 10' }, [
        svg('rect', { fill: 'url(#g)', filter: 'blur(99px)' }),
        svg('use', { href: '#a' }),
        svg('pattern'),
        svg('image', { href: 'https://a' }),
        svg('foreignObject'),
        svg('animate'),
      ]),
    );
    expect(drawn).toBe(`<svg xmlns="${SVG_NS}" viewBox="0 0 10 10"><rect fill="url(#g)"></rect></svg>`);
  });

  it('collects the styles of head and body', () => {
    const doc = cleanDocument(el('html', {}, [el('head', {}, [el('title', {}, ['t']), el('style', {}, ['a{}'])]), el('body', {}, [el('style', {}, ['b{}'])])]), 6);
    expect(doc.css).toBe('a{}\nb{}');
    expect(doc.body).not.toContain('style');
  });

  it('drops characters XML cannot hold', () => {
    expect(inBody('a\u0000b\u0001c\ud800d\uffff🚀')).toBe('abcd🚀');
  });
});

describe('the CSS that is carried into the picture', () => {
  it('names no address, however it is spelled', () => {
    const css = [
      '@import "https://a/x.css";',
      '@\\69mport url(https://a/y.css);',
      'a{background:url(https://a/b.png)}',
      "b{background:u\\72l( 'https://a')}",
      'c{background:\\55RL(//a)}',
      'd{background-image:-webkit-image-set("a.png" 1x)}',
      'e{src:src("https://a")}',
      'f{background:url(data:image/svg+xml,x)}',
    ].join('');
    const out = cleanCss(css, 6);
    expect(out).not.toMatch(/(url|image-set|src)\(|@import/i);
  });

  it('keeps a gradient of the document and a small picture in it', () => {
    const css = 'a{fill:url(#g);background:url("data:image/png;base64,AA") , linear-gradient(red,blue)}';
    expect(cleanCss(css, 6)).toBe(css);
  });

  it('takes out blurs and shadows, which can take minutes to paint', () => {
    expect(cleanCss('a{box-shadow:0 0 9px red;FILTER :blur(9px);-webkit-backdrop-filter:blur(9px);text-shadow:1px 1px red}', 6)).toBe(
      'a{-no-box-shadow:0 0 9px red;-no-FILTER :blur(9px);-no-backdrop-filter:blur(9px);-no-text-shadow:1px 1px red}',
    );
    expect(cleanCss('.filter{color:red}', 6)).toBe('.filter{color:red}');
  });

  it('gives the screen a fixed height, and nothing stays fixed on it', () => {
    expect(cleanCss(':root{a:1}b{height:100vh;width:.5dvh;position : fixed}', 6)).toBe('html{a:1}b{height:600px;width:3px;position:absolute}');
    expect(cleanCss('a{color:#1vh}.x-2vh{}', 6)).toBe('a{color:#1vh}.x-2vh{}');
  });
});

describe('the SVG of a document', () => {
  const parse = () => el('html', {}, [el('head', {}, [el('style', {}, ['p{color:red}</style><script>'])]), el('body', {}, ['hi'])]);

  it('is as wide as asked, with the document inside and its styles escaped', () => {
    const svg = svgOf('x', 476, 2000, true, parse);
    expect(svg).toContain('<svg xmlns="http://www.w3.org/2000/svg" width="476" height="2000">');
    expect(svg).toContain('p{color:red}&lt;/style&gt;&lt;script&gt;');
    expect(svg).not.toContain('<script');
    expect(svg).toContain('height:auto!important');
    const given = svgOf('x', 476, 300, false, parse);
    expect(given).not.toContain('height:auto!important');
    expect(given).toContain('html,body{height:100%}');
    // In a pulled window: `vh` and `100%` are of the window, in a picture that is taller to see what does not fit.
    const tall = () => el('html', {}, [el('body', { style: 'height:50vh' }, ['hi'])]);
    expect(svgOf('x', 476, 2000, false, tall, 300)).toContain('height:150px');
    expect(svgOf('x', 476, 2000, false, tall, 300)).toContain('html{height:300px!important}');
    expect(svgOf('x', 476, 2000, true, tall, 300)).toContain('html{min-height:300px!important}');
  });

  it('is measured by the last row that was painted', () => {
    const data = new Uint8ClampedArray(3 * 5 * 4);
    expect(paintedHeight(data, 3)).toBe(0);
    data[(2 * 3 + 1) * 4 + 3] = 1;
    expect(paintedHeight(data, 3)).toBe(3);
  });
});

describe('an Html element in a window', () => {
  const picture = (width: number, height: number): Picture => ({ image: {} as CanvasImageSource, width, height });

  function setup(render: Render = (_s, w, h) => Promise.resolve(picture(w, h || 500))) {
    const spy = vi.fn(render);
    const layout = createHtmlLayout(spy);
    const changed = vi.fn();
    const run = (...elements: Array<[string, number?]>) => {
      const p: Pass = { measure: () => 0, ops: [], hits: [], changed };
      const heights = elements.map(([source, height]) => layout(p, Html(source, height) as Extract<ReturnType<typeof Html>, { type: 'Html' }>, 0, 0, 900));
      return { ops: p.ops, heights };
    };
    const words = (op: Op | undefined) => (op?.op === 'text' ? op.text : op?.op);
    return { run, spy, changed, words };
  }
  const arrive = () => new Promise((r) => setTimeout(r, 0));

  it('says it is being drawn, then shows the picture, and tells once', async () => {
    const { run, spy, changed, words } = setup();
    expect(words(run(['a']).ops[0])).toBe('Drawing…');
    run(['a']);
    expect(changed).not.toHaveBeenCalled();
    await arrive();
    expect(changed).toHaveBeenCalledTimes(1);
    const { ops, heights } = run(['a']);
    expect(words(ops[0])).toBe('image');
    expect(heights).toEqual([500]);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('keeps the room of a given height while it waits', () => {
    expect(setup().run(['a', 300]).heights).toEqual([300]);
    expect(setup().run(['a', 1e9]).heights).toEqual([HTML_MAX_HEIGHT]);
  });

  it('shows what was there until what replaces it is ready', async () => {
    const { run, words } = setup();
    run(['one']);
    await arrive();
    run(['one']);
    const next = run(['two']);
    expect(words(next.ops[0])).toBe('image');
    expect(next.heights).toEqual([500]);
  });

  it('goes on with the picture of before, cut and not squeezed, while it is laid out for another size, one size at a time', async () => {
    const { spy, changed } = setup();
    const layout = createHtmlLayout(spy);
    const at = (width: number, room: number) => {
      const p: Pass = { measure: () => 0, ops: [], hits: [], changed };
      const height = layout(p, { type: 'Html', source: 'a', height: 0, room }, 0, 0, width);
      const op = p.ops[0]!;
      return { height, op: op.op === 'image' ? { w: op.w, h: op.h, cut: op.cut } : op.op };
    };
    at(900, 400);
    await arrive();
    expect(at(900, 400)).toEqual({ height: 400, op: { w: 900, h: 400, cut: undefined } });
    expect(at(700, 300)).toEqual({ height: 400, op: { w: 700, h: 400, cut: true } });
    at(650, 300);
    at(600, 300);
    await arrive();
    at(600, 300);
    await arrive();
    expect(at(600, 300)).toEqual({ height: 300, op: { w: 600, h: 300, cut: undefined } });
    // 650 came and went while 700 was being drawn.
    expect(spy.mock.calls.map(([, w, h, grows]) => [w, h, grows])).toEqual([[900, 400, true], [700, 300, true], [600, 300, true]]);
  });

  it('says so when it cannot be drawn or shows nothing, and does not try again', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { run, spy, words } = setup((source) => (source === 'bad' ? Promise.reject(new Error('no')) : Promise.resolve(null)));
    run(['bad'], ['blank']);
    await arrive();
    const { ops } = run(['bad'], ['blank']);
    expect(ops.map(words)).toEqual(['This HTML cannot be drawn', 'This HTML shows nothing']);
    expect(spy).toHaveBeenCalledTimes(2);
    vi.restoreAllMocks();
  });

  it('draws only so many in one window', () => {
    const { run, spy, words } = setup();
    const { ops } = run(...Array.from({ length: MAX_PER_WINDOW + 3 }, (_, i): [string] => [`n${i}`]));
    expect(spy).toHaveBeenCalledTimes(MAX_PER_WINDOW);
    expect(words(ops.at(-1))).toMatch(/at most/);
  });

  it('keeps a bounded number of pixels, dropping what was used longest ago', async () => {
    const { run, spy } = setup((_s, w) => Promise.resolve(picture(w, HTML_MAX_HEIGHT)));
    const show = async (source: string) => {
      run([source]);
      await arrive();
    };
    for (const source of ['a', 'b', 'c', 'd']) await show(source);
    run(['a']); // used again, so `b` is now the oldest
    await show('e');
    spy.mockClear();
    run(['a'], ['c'], ['d'], ['e']);
    expect(spy).not.toHaveBeenCalled();
    run(['b']);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('cannot be drawn without a browser, and says so instead of failing', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const changed = vi.fn();
    layoutElements([Html('<p>x</p>')], 900, () => 0, changed);
    await arrive();
    expect(changed).toHaveBeenCalledTimes(1);
    expect(layoutElements([Html('<p>x</p>')], 900, () => 0).ops[0]).toMatchObject({ text: 'This HTML cannot be drawn' });
    expect(layoutHtml).toBeTypeOf('function');
    vi.restoreAllMocks();
  });
});
