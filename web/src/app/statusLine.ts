/** The page's status line with its dot, where faults and a page without a secure address are told too. */
import { element } from '../ui/dom.ts';

export type Dot = 'idle' | 'connecting' | 'connected';

const DOTS: Readonly<Record<Dot, string>> = { idle: 'dot', connecting: 'dot connecting', connected: 'dot connected' };

export type StatusLine = ReturnType<typeof createStatusLine>;

export function createStatusLine() {
  const line = element<HTMLSpanElement>('status-text');
  const dot = element<HTMLSpanElement>('conn-dot');
  /** A player in VR cannot see the page: the room says it to them, once it is there. */
  let inRoom: (text: string) => void = () => {};

  function say(text: string, state?: Dot): void {
    line.textContent = text;
    inRoom(text);
    if (state) dot.className = DOTS[state];
  }

  const onError = (ev: ErrorEvent): void => say(`Error: ${ev.message || 'unknown runtime error'}`, 'idle');
  const onRejection = (ev: PromiseRejectionEvent): void =>
    say(`Error: ${ev.reason instanceof Error ? ev.reason.message : String(ev.reason)}`, 'idle');
  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);

  if (!window.isSecureContext) {
    const banner = element<HTMLDivElement>('secure-banner');
    banner.textContent =
      `Insecure HTTP origin (${window.location.origin}) — Chrome disables WebXR, mic, and screen sharing. ` +
      `Use HTTPS, http://localhost:5173 (SSH port-forward), or add this origin in chrome://flags/#unsafely-treat-insecure-origin-as-secure.`;
    banner.classList.remove('hidden');
  }

  return {
    say,
    get text(): string {
      return line.textContent ?? '';
    },
    /** On the page alone, where the room has it already. */
    write(text: string): void {
      line.textContent = text;
    },
    alsoInRoom(tell: (text: string) => void): void {
      inRoom = tell;
    },
    dispose(): void {
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
    },
  };
}
