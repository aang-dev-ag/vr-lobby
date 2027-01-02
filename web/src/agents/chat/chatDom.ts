import type { Token, Tokens } from 'marked';
import { parseLinkTarget, splitPlainLinks } from '../../ui/links.ts';
import { lexMarkdown } from '../../ui/markdown.ts';

/**
 * Safe DOM Markdown renderer for the flatscreen `#ai-chat` drawer. Builds nodes strictly with
 * `document.createElement` and `textContent` — never `innerHTML` — and routes links to `onLink`.
 */

export interface ChatDomRenderOptions {
  markdown: boolean;
  onLink(href: string, label: string): void;
}

function makeLink(label: string, rawHref: string, onLink: (href: string, label: string) => void): HTMLElement {
  const parsed = parseLinkTarget(rawHref, { allowLocal: true });
  if (!parsed) {
    const span = document.createElement('span');
    span.textContent = label;
    return span;
  }
  const a = document.createElement('a');
  a.href = parsed.kind === 'web' ? parsed.href : '#';
  a.rel = 'noopener noreferrer';
  a.title = parsed.display;
  a.textContent = label;
  a.addEventListener('click', (ev) => {
    if (parsed.kind === 'web' && (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button === 1)) {
      a.target = '_blank';
      return;
    }
    ev.preventDefault();
    onLink(parsed.href, label);
  });
  return a;
}

function appendPlainWithLinks(parent: Node, text: string, onLink: (href: string, label: string) => void): void {
  for (const part of splitPlainLinks(text)) {
    if (part.href) parent.appendChild(makeLink(part.text, part.href, onLink));
    else parent.appendChild(document.createTextNode(part.text));
  }
}

function plainText(tokens: readonly Token[] | undefined): string {
  let out = '';
  for (const token of tokens ?? []) {
    if ('tokens' in token && Array.isArray(token.tokens) && token.tokens.length > 0) out += plainText(token.tokens as Token[]);
    else if ('text' in token && typeof token.text === 'string') out += token.text;
    else out += token.raw;
  }
  return out;
}

function appendInline(parent: Node, tokens: readonly Token[] | undefined, onLink: (href: string, label: string) => void): void {
  for (const token of tokens ?? []) {
    switch (token.type) {
      case 'strong': {
        const el = document.createElement('strong');
        appendInline(el, (token as Tokens.Strong).tokens, onLink);
        parent.appendChild(el);
        break;
      }
      case 'em': {
        const el = document.createElement('em');
        appendInline(el, (token as Tokens.Em).tokens, onLink);
        parent.appendChild(el);
        break;
      }
      case 'del': {
        const el = document.createElement('del');
        appendInline(el, (token as Tokens.Del).tokens, onLink);
        parent.appendChild(el);
        break;
      }
      case 'codespan': {
        const el = document.createElement('code');
        el.textContent = (token as Tokens.Codespan).text;
        parent.appendChild(el);
        break;
      }
      case 'link': {
        const link = token as Tokens.Link;
        const label = plainText(link.tokens).trim() || link.text || link.href;
        const el = makeLink(label, link.href, onLink);
        if (el.tagName === 'A' && link.tokens && link.tokens.length > 0) {
          el.textContent = '';
          appendInline(el, link.tokens, onLink);
        }
        parent.appendChild(el);
        break;
      }
      case 'image': {
        const alt = (token as Tokens.Image).text.trim();
        const el = document.createElement('em');
        el.textContent = alt === '' ? '[image]' : `[image: ${alt}]`;
        parent.appendChild(el);
        break;
      }
      case 'br':
        parent.appendChild(document.createElement('br'));
        break;
      case 'html':
        parent.appendChild(document.createTextNode((token as Tokens.HTML).text));
        break;
      default: {
        const t = token as Tokens.Text;
        if (t.tokens && t.tokens.length > 0) appendInline(parent, t.tokens, onLink);
        else appendPlainWithLinks(parent, t.text ?? token.raw, onLink);
      }
    }
  }
}

function appendBlocks(parent: Node, tokens: readonly Token[], onLink: (href: string, label: string) => void): void {
  for (const token of tokens) {
    if (token.type === 'space' || token.type === 'def' || token.type === 'checkbox') continue;
    switch (token.type) {
      case 'heading': {
        const h = token as Tokens.Heading;
        const el = document.createElement(`h${Math.min(4, Math.max(1, h.depth))}`);
        appendInline(el, h.tokens, onLink);
        parent.appendChild(el);
        break;
      }
      case 'paragraph':
      case 'text': {
        const p = document.createElement('p');
        const t = token as Tokens.Paragraph;
        if (t.tokens && t.tokens.length > 0) appendInline(p, t.tokens, onLink);
        else appendPlainWithLinks(p, t.text ?? token.raw, onLink);
        parent.appendChild(p);
        break;
      }
      case 'code': {
        const pre = document.createElement('pre');
        const code = document.createElement('code');
        code.textContent = (token as Tokens.Code).text;
        pre.appendChild(code);
        parent.appendChild(pre);
        break;
      }
      case 'blockquote': {
        const q = document.createElement('blockquote');
        appendBlocks(q, (token as Tokens.Blockquote).tokens, onLink);
        parent.appendChild(q);
        break;
      }
      case 'list': {
        const list = token as Tokens.List;
        const el = document.createElement(list.ordered ? 'ol' : 'ul');
        if (list.ordered && typeof list.start === 'number' && list.start !== 1) el.setAttribute('start', String(list.start));
        for (const item of list.items) {
          const li = document.createElement('li');
          if (item.task) {
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.disabled = true;
            box.checked = item.checked === true;
            li.appendChild(box);
            li.appendChild(document.createTextNode(' '));
          }
          appendBlocks(li, item.tokens, onLink);
          el.appendChild(li);
        }
        parent.appendChild(el);
        break;
      }
      case 'table': {
        const tbl = token as Tokens.Table;
        const table = document.createElement('table');
        const thead = document.createElement('thead');
        const hr = document.createElement('tr');
        for (const cell of tbl.header) {
          const th = document.createElement('th');
          appendInline(th, cell.tokens, onLink);
          hr.appendChild(th);
        }
        thead.appendChild(hr);
        table.appendChild(thead);
        const tbody = document.createElement('tbody');
        for (const row of tbl.rows) {
          const tr = document.createElement('tr');
          for (const cell of row) {
            const td = document.createElement('td');
            appendInline(td, cell.tokens, onLink);
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        parent.appendChild(table);
        break;
      }
      case 'hr':
        parent.appendChild(document.createElement('hr'));
        break;
      default: {
        const p = document.createElement('p');
        p.textContent = token.raw;
        parent.appendChild(p);
      }
    }
  }
}

export function renderChatDom(target: HTMLElement, text: string, opts: ChatDomRenderOptions): void {
  const frag = document.createDocumentFragment();
  const onLink = (href: string, label: string): void => opts.onLink(href, label);
  if (!opts.markdown) {
    appendPlainWithLinks(frag, text, onLink);
    target.replaceChildren(frag);
    return;
  }
  const { tokens, cut } = lexMarkdown(text);
  appendBlocks(frag, tokens, onLink);
  if (cut) {
    const note = document.createElement('p');
    note.className = 'md-cut';
    note.textContent = 'The rest of this message is not shown.';
    frag.appendChild(note);
  }
  target.replaceChildren(frag);
}
