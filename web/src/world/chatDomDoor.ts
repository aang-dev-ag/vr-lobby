/**
 * Entry-safe door for Markdown rendering inside the flatscreen `#ai-chat` drawer (`chatDom.ts`).
 * Shows plain text until the Markdown module finishes loading on demand.
 */

export interface ChatDomOptions {
  markdown: boolean;
  onLink(href: string, label: string): void;
  onReady?(): void;
}

let impl: typeof import('./chatDom.ts') | null = null;
let loading: Promise<void> | null = null;

export function renderChatText(target: HTMLElement, text: string, opts: ChatDomOptions): void {
  if (impl) {
    impl.renderChatDom(target, text, opts);
    return;
  }
  target.textContent = text;
  if (!loading) {
    loading = import('./chatDom.ts').then(
      (module) => {
        impl = module;
        opts.onReady?.();
      },
      (err: unknown) => {
        loading = null;
        console.warn('[vr-lobby] chat Markdown renderer could not load:', err);
      },
    );
  }
}
