/**
 * An agent's HTML made into the inside of an SVG picture (html.ts). Only what is named here is carried
 * over, into markup of our own: nothing that runs, can be pressed or names an address. An SVG used as a
 * picture does none of that either, so this is the second lock on the door. It also takes out what would
 * make a still picture wrong (animation) or unbounded (SVG parts that repeat each other).
 *
 * It reads a parsed tree and writes text, and needs no browser.
 */

/** The parts of a parsed node that are read. A DOM node has them. */
export interface SourceNode {
  readonly nodeType: number;
  readonly nodeValue: string | null;
  readonly childNodes: ArrayLike<SourceNode>;
  readonly localName?: string;
  readonly namespaceURI?: string | null;
  readonly attributes?: ArrayLike<{ name: string; value: string; namespaceURI: string | null }>;
}

export interface Cleaned {
  /** The `<html>` element and all in it, as XHTML, without the styles. */
  body: string;
  /** Every `<style>` of the document, in order. */
  css: string;
}

const HTML_NS = 'http://www.w3.org/1999/xhtml';
const SVG_NS = 'http://www.w3.org/2000/svg';
const ELEMENT = 1;
const TEXT = 3;
const MAX_NESTING = 100;

const set = (names: string): ReadonlySet<string> => new Set(names.split(' '));

const HTML_KEPT = set(
  'html body a abbr address article aside b bdi bdo big blockquote br button caption center cite code col colgroup data dd del details dfn div dl dt em fieldset figcaption figure font footer h1 h2 h3 h4 h5 h6 header hgroup hr i img ins kbd label legend li main mark menu meter nav ol p pre progress q rp rt ruby s samp section small span strike strong sub summary sup table tbody td tfoot th thead time tr tt u ul var wbr',
);

/**
 * Drawing only. Nothing that draws another element again (`use`, `pattern`, `mask`, `marker`, `clipPath`,
 * `filter`): a few of those referring to each other make a picture that takes for ever to paint.
 */
const SVG_KEPT = set('svg g defs path rect circle ellipse line polyline polygon text tspan textPath linearGradient radialGradient stop title desc');

/** Gone with everything in them. Any other element that is not kept leaves its children behind. */
const DROPPED = set(
  'script style template noscript iframe frame frameset noframes object embed applet param link meta base title head input select option optgroup textarea datalist canvas video audio source track map area dialog math foreignObject image use pattern mask marker clipPath filter animate animateMotion animateTransform set',
);

/** Attributes that fetch, go somewhere, do something or cost too much to paint. Event handlers and namespaced ones go too. */
const BAD_ATTRIBUTES = set(
  'filter href src srcset srcdoc poster action formaction background cite data ping manifest longdesc usemap ismap codebase classid profile archive is nonce autofocus autoplay contenteditable popover popovertarget popovertargetaction command commandfor target download',
);

const ATTRIBUTE_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
/** The only address there is: a small picture that is in the document itself, of a kind that only has pixels. */
const OWN_PICTURE = /^data:image\/(png|jpe?g|gif|webp)[;,]/i;

/** What XML cannot hold at all: control characters, the two non-characters and half a surrogate pair. */
const NOT_XML = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;

export const xmlSafe = (s: string): string => s.replace(NOT_XML, '');

export const escapeXml = (s: string): string => xmlSafe(s).replace(/[&<>"]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;'));

/** CSS or a presentation attribute without anything that names an address. `vh`: CSS px for one `vh`. */
export function cleanCss(css: string, vh: number): string {
  return (
    css
      // Escaped letters (`u\72l`) spell the same words to a browser, so spell them out first.
      .replace(/\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?/g, (all, hex: string) => {
        const c = String.fromCodePoint(Math.min(0x10ffff, parseInt(hex, 16)));
        return /[A-Za-z-]/.test(c) ? c : all;
      })
      .replace(/\\([g-zG-Z-])/g, '$1')
      // An at-rule that is not known is skipped by the browser, to its `;` or through its block.
      .replace(/@import/gi, '@-blocked')
      // Likewise a declaration with a function that is not known.
      .replace(/(url|image-set|image|cross-fade|src)\(\s*(?=(["']?))/gi, (all, name: string, quote: string, at: number, whole: string) => {
        if (name.toLowerCase() !== 'url') return 'blocked(';
        const address = whole.slice(at + all.length + quote.length);
        return address.startsWith('#') || OWN_PICTURE.test(address) ? all : 'blocked(';
      })
      // Blurs and shadows can hold the whole page, headset and all, for minutes while they are painted.
      .replace(/(?<![\w-])(?:-webkit-)?(filter|backdrop-filter|box-shadow|text-shadow|box-reflect)(\s*:)/gi, '-no-$1$2')
      // The window is no screen: there is nothing to stay fixed on, and its height is what is measured.
      .replace(/:root\b/gi, 'html')
      .replace(/position\s*:\s*fixed/gi, 'position:absolute')
      .replace(/(?<![\w#-])(\d*\.?\d+)[dsl]?(vh|vb|vmin|vmax)\b/gi, (_all, n: string) => `${Math.round(Number(n) * vh * 100) / 100}px`)
  );
}

interface Walk {
  vh: number;
  css: string[];
  out: string[];
}

function textOf(node: SourceNode): string {
  let s = '';
  for (let i = 0; i < node.childNodes.length; i++) {
    const child = node.childNodes[i]!;
    if (child.nodeType === TEXT) s += child.nodeValue ?? '';
  }
  return s;
}

function attributesOf(walk: Walk, node: SourceNode, name: string): { text: string; src: string; alt: string } {
  let text = '';
  let src = '';
  let alt = '';
  const attributes = node.attributes;
  for (let i = 0; attributes && i < attributes.length; i++) {
    const a = attributes[i]!;
    const key = a.name;
    const lower = key.toLowerCase();
    if (a.namespaceURI !== null && a.namespaceURI !== undefined) continue;
    if (name === 'img' && lower === 'src') src = a.value.trim();
    if (name === 'img' && lower === 'alt') alt = a.value;
    if (!ATTRIBUTE_NAME.test(key) || lower.startsWith('on') || lower.startsWith('xmlns') || BAD_ATTRIBUTES.has(lower)) continue;
    text += ` ${key}="${escapeXml(lower === 'style' || a.value.includes('(') ? cleanCss(a.value, walk.vh) : a.value)}"`;
  }
  return { text, src, alt };
}

/** Writes `node` and what is in it. `parent`: the namespace it is written inside of. */
function write(walk: Walk, node: SourceNode, parent: string, depth: number): void {
  if (node.nodeType === TEXT) {
    walk.out.push(escapeXml(node.nodeValue ?? ''));
    return;
  }
  if (node.nodeType !== ELEMENT || depth > MAX_NESTING) return;
  const name = node.localName ?? '';
  if (name === 'style') {
    walk.css.push(cleanCss(textOf(node), walk.vh));
    return;
  }
  const ns = node.namespaceURI === SVG_NS ? SVG_NS : HTML_NS;
  if (node.namespaceURI !== SVG_NS && node.namespaceURI !== HTML_NS) {
    // MathML and whatever else: not carried over.
    return;
  }
  const kept = ns === SVG_NS ? SVG_KEPT.has(name) : HTML_KEPT.has(name);
  if (!kept) {
    // The head is dropped, but the styles in it are what the document looks like.
    if (name === 'head') {
      for (let i = 0; i < node.childNodes.length; i++) {
        const child = node.childNodes[i]!;
        if (child.localName === 'style') write(walk, child, parent, depth + 1);
      }
    }
    if (DROPPED.has(name)) return;
    for (let i = 0; i < node.childNodes.length; i++) write(walk, node.childNodes[i]!, parent, depth + 1);
    return;
  }
  const attributes = attributesOf(walk, node, ns === HTML_NS ? name : '');
  let text = attributes.text;
  if (ns === HTML_NS && name === 'img') {
    // A picture from elsewhere is not shown; what it was to show is said instead.
    if (!OWN_PICTURE.test(attributes.src)) {
      walk.out.push(`<span class="ui-missing">${escapeXml(attributes.alt || 'picture')}</span>`);
      return;
    }
    text += ` src="${escapeXml(attributes.src)}"`;
  }
  walk.out.push(`<${name}${ns === parent ? '' : ` xmlns="${ns}"`}${text}>`);
  for (let i = 0; i < node.childNodes.length; i++) write(walk, node.childNodes[i]!, ns, depth + 1);
  walk.out.push(`</${name}>`);
}

/** `root`: the `<html>` element of the parsed document. `vh`: CSS px for one `vh`. */
export function cleanDocument(root: SourceNode, vh: number): Cleaned {
  const walk: Walk = { vh, css: [], out: [] };
  // Inside `foreignObject`, which is SVG: the first element states its namespace.
  write(walk, root, SVG_NS, 0);
  return { body: walk.out.join(''), css: walk.css.join('\n') };
}
