import * as THREE from 'three';
import { Button, Html, Label, Markdown, Row, Status, Text, Video, Window, ownerOnly, type UiContent, type UiElement } from '../ui/elements.ts';
import { isDirectVideoUrl, parseLinkTarget, type ParsedLink } from '../ui/links.ts';
import type { Movable } from '../ui/movable.ts';
import type { ScenePanel } from '../ui/scenePanel.ts';
import type { Shareable } from '../ui/share.ts';
import type { VideoSources } from '../ui/video.ts';
import { MAX_WINDOWS, UiWindows } from '../ui/windows.ts';
import { roomNow } from '../shared/roomNow.ts';
import type { LinkFetchResult } from '../agents/agentLink.ts';

export interface LinkBridge {
  readonly canFetchLinks: boolean;
  fetchLink(url: string, allowLocal: boolean): Promise<LinkFetchResult>;
  openLinkExternal(url: string): boolean;
}

export interface LinkViewerStage {
  getListenerPose(): { pos: THREE.Vector3; forward: THREE.Vector3 };
  readonly screens?: VideoSources;
}

/** Options when opening a link panel. */
export interface LinkOpenOptions {
  allowLocal?: boolean;
}

export interface LinkViewerImpl {
  readonly group: THREE.Group;
  readonly panel: ScenePanel;
  elements(): Iterable<Shareable>;
  movables(): readonly Movable[];
  open(href: string, label?: string, options?: LinkOpenOptions): void;
  update(): void;
  dispose(): void;
}

interface Entry {
  id: string;
  /** The room it was opened in and its address. */
  at: string;
  parsed: ParsedLink;
  label: string;
  title: string;
  finalUrl: string;
  allowLocal: boolean;
  gen: number;
}

const DATA_IMAGE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;

function fenceText(text: string): string {
  let len = 3;
  while (text.includes('`'.repeat(len))) len++;
  const fence = '`'.repeat(len);
  return `${fence}\n${text}\n${fence}`;
}

function clipTitle(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > 64 ? `${clean.slice(0, 63)}…` : clean;
}

export function createLinkViewerImpl(stage: LinkViewerStage, bridge: () => LinkBridge, status: (text: string) => void): LinkViewerImpl {
  const entries = new Map<string, Entry>();
  const byHref = new Map<string, string>();
  let serial = 0;

  const openExternal = (url: string): void => {
    const safe = parseLinkTarget(url, { allowLocal: false });
    if (safe?.kind !== 'web') return;
    if (bridge().openLinkExternal(safe.href)) {
      status('Opened link in your browser.');
      return;
    }
    if (typeof window !== 'undefined' && typeof window.open === 'function') {
      window.open(safe.href, '_blank', 'noopener,noreferrer');
      status('Opened link in a new browser tab.');
      return;
    }
    status('Could not open the link in a browser.');
  };

  const forget = (id: string): void => {
    const entry = entries.get(id);
    if (!entry) return;
    entry.gen++;
    entries.delete(id);
    if (byHref.get(entry.at) === id) byHref.delete(entry.at);
  };

  const show = (entry: Entry, body: readonly UiElement[], displayUrl = entry.parsed.display): void => {
    const { pos, forward } = stage.getListenerPose();
    const footer: UiElement[] = [
      Row([
        // It opens on this player's computer, so only they press it.
        ...(entry.parsed.kind === 'web' ? [ownerOnly(Button('Open in browser', () => openExternal(entry.finalUrl), 'primary'))] : []),
        Button('Reload', () => void load(entry)),
      ]),
    ];
    const content: UiContent = {
      ...Window(clipTitle(entry.title), body),
      header: [Label(displayUrl.slice(0, 120), 'muted')],
      footer,
    };
    // A page from the web is for both players; a file of this player's is theirs to show.
    windows.show(entry.id, content, { head: pos, forward, shared: entry.parsed.kind === 'web', onClose: () => forget(entry.id) });
  };

  const load = async (entry: Entry): Promise<void> => {
    const gen = ++entry.gen;
    const { parsed } = entry;
    const current = bridge();

    if (!current.canFetchLinks) {
      if (parsed.kind === 'web' && isDirectVideoUrl(parsed.href)) {
        show(entry, [Video(parsed.href, entry.title)]);
        return;
      }
      const message =
        parsed.kind === 'web'
          ? 'Connect an updated lobby bridge to read this page in VR, or open it in your browser.'
          : 'Connect an updated lobby bridge to read local files in VR.';
      show(entry, [Status('problem', message), Text(parsed.href, 'muted')]);
      return;
    }

    show(entry, [Status('fetching', 'Loading…')]);
    const result = await current.fetchLink(parsed.href, parsed.kind === 'file' && entry.allowLocal);
    if (entry.gen !== gen || !entries.has(entry.id)) return;

    if (!result.ok) {
      show(entry, [Status('problem', result.error || 'Could not load this link.'), Text(parsed.href, 'muted')]);
      return;
    }

    if (result.final_url) {
      if (parsed.kind === 'web') {
        const next = parseLinkTarget(result.final_url, { allowLocal: false });
        if (next?.kind === 'web') entry.finalUrl = next.href;
      } else {
        entry.finalUrl = result.final_url;
      }
    }
    if (result.title) entry.title = result.title;
    const shownUrl = parsed.kind === 'web' ? (parseLinkTarget(entry.finalUrl, { allowLocal: false })?.display ?? parsed.display) : result.final_url || parsed.display;
    const note: UiElement[] = result.truncated ? [Label('Content was shortened.', 'muted')] : [];

    switch (result.kind) {
      case 'markdown':
        show(
          entry,
          [Markdown(result.body ?? '', { ...(parsed.kind === 'web' ? { baseUrl: entry.finalUrl } : {}), allowLocalLinks: false }), ...note],
          shownUrl,
        );
        return;
      case 'html':
        show(entry, [Html(result.body ?? '', 0), ...note], shownUrl);
        return;
      case 'text':
        show(entry, [Markdown(fenceText(result.body ?? '')), ...note], shownUrl);
        return;
      case 'image': {
        const src = result.body ?? '';
        if (!DATA_IMAGE.test(src)) {
          show(entry, [Status('problem', 'Image data could not be displayed.')], shownUrl);
          return;
        }
        show(entry, [Html(`<img src="${src}" style="display:block;width:100%;max-height:100vh;object-fit:contain">`, 0)], shownUrl);
        return;
      }
      case 'video':
        show(entry, [Video(entry.finalUrl, entry.title)], shownUrl);
        return;
      default:
        show(entry, [Status('problem', 'Unsupported link content.')], shownUrl);
    }
  };

  const open = (href: string, label = '', options: LinkOpenOptions = {}): void => {
    const allowLocal = options.allowLocal === true;
    const parsed = parseLinkTarget(href, { allowLocal });
    if (!parsed) {
      status('That link cannot be opened.');
      return;
    }
    // Each room has a window of its own for it.
    const at = `${roomNow()} ${parsed.href}`;
    const existingId = byHref.get(at);
    const existing = existingId === undefined ? undefined : entries.get(existingId);
    if (existing) {
      if (allowLocal) existing.allowLocal = true;
      void load(existing);
      return;
    }
    if (windows.list().length >= MAX_WINDOWS) {
      status(`Close a link window first (${MAX_WINDOWS} open).`);
      return;
    }
    const id = `link-${++serial}`;
    const entry: Entry = {
      id,
      at,
      parsed,
      label,
      title: label.trim() || parsed.display,
      finalUrl: parsed.href,
      allowLocal,
      gen: 0,
    };
    entries.set(id, entry);
    byHref.set(at, id);
    void load(entry);
  };

  const windows = new UiWindows(
    undefined,
    stage.screens ? { sources: stage.screens } : undefined,
    undefined,
    // Links inside a fetched document never gain local file access.
    (href, label) => open(href, label, { allowLocal: false }),
  );
  windows.group.name = 'link-windows';

  return {
    group: windows.group,
    panel: windows,
    elements: () => windows.elements(),
    movables: () => windows.movables(),
    open,
    update() {
      windows.update(stage.getListenerPose().pos);
    },
    dispose() {
      for (const id of [...entries.keys()]) forget(id);
      windows.dispose();
    },
  };
}
