import { FRAME_HTML, LINES_BEFORE_SCRIPT } from './scriptSource.ts';
import type { RulesHostOptions, Sandbox, SandboxEvents } from './types.ts';

/**
 * Runs a script's program in a worker inside a sandboxed frame. The frame has an origin of its own
 * that nothing else shares, and a policy without network (scriptSource.ts); the worker inherits
 * both, has no DOM, and runs on another thread, so that a script that never ends holds up only
 * itself. `scripts/check-rules-sandbox.mjs` tries the ways out in a real browser.
 */
export function createFrameSandbox(source: string, events: SandboxEvents): Sandbox {
  const frame = document.createElement('iframe');
  // Nothing but this: `allow-same-origin` would undo it.
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.style.display = 'none';
  frame.srcdoc = FRAME_HTML;
  const { port1: port, port2 } = new MessageChannel();
  let closed = false;
  port.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (closed) return;
    if (typeof data === 'string') events.message(data);
    else events.failed(describeFailure(data));
  };
  frame.addEventListener(
    'load',
    () => {
      // `*`: an origin that is like no other cannot be named. The document is ours.
      if (!closed) frame.contentWindow?.postMessage(source, '*', [port2]);
    },
    { once: true },
  );
  document.body.append(frame);
  return {
    post: (text) => port.postMessage(text),
    close() {
      closed = true;
      port.close();
      // Takes the worker with it, also in the middle of an endless loop.
      frame.remove();
    },
  };
}

/**
 * What a page gives its rules host to run scripts with: the sandbox for each script, the same one with no script
 * in it for the watchdog to compare against (pageWatch.ts), and whether the browser slows this page's timers.
 */
export const frameSandboxes: Pick<RulesHostOptions, 'createSandbox' | 'createControl' | 'hidden'> = {
  createSandbox: createFrameSandbox,
  createControl: createFrameSandbox,
  hidden: () => document.hidden,
};

function describeFailure(data: unknown): string {
  const { failed, line } = (data ?? {}) as { failed?: unknown; line?: unknown };
  const text = (typeof failed === 'string' ? failed : failed instanceof Error ? failed.message : 'unknown').replace(/^Uncaught /, '').slice(0, 300);
  const at = typeof line === 'number' ? line - LINES_BEFORE_SCRIPT : 0;
  return at > 0 ? `${text} (line ${at})` : text;
}
