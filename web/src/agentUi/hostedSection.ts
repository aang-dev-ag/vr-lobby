import { AskGuard } from './askGuard.ts';
import { askKey, autoApproveAsk, canAutoApprove, canRestart, canStop, hostedStatusText, type AutoApproveWish, type LiveReply } from './hostedView.ts';
import type { Change, HostedAgent } from './types.ts';

export interface HostedSectionCallbacks {
  onStop(): void;
  onRestart(): void;
  onPermission(id: string, optionId: string | undefined): void;
  onChangeAction(action: 'keep' | 'undo'): void;
  onAutoApprove(wish: AutoApproveWish): void;
}

/**
 * The part of the AI Agent drawer about the agent the bridge hosts: how it is, what it is saying, its
 * question and its last change. All of it comes from an agent: text, never HTML.
 */
export class HostedSection {
  private readonly part: (name: string) => HTMLElement;
  private asked: string | null = null;
  private autoApprove = false;

  constructor(
    private readonly root: HTMLElement,
    private readonly callbacks: HostedSectionCallbacks,
    private readonly guard = new AskGuard(),
  ) {
    this.part = (name) => {
      const el = root.querySelector<HTMLElement>(`[data-part="${name}"]`);
      if (!el) throw new Error(`the hosted agent's section has no "${name}"`);
      return el;
    };
    this.part('stop').onclick = () => callbacks.onStop();
    this.part('restart').onclick = () => callbacks.onRestart();
    this.part('auto').onclick = () => callbacks.onAutoApprove({ on: !this.autoApprove });
    this.part('keep').onclick = () => callbacks.onChangeAction('keep');
    this.part('undo').onclick = () => callbacks.onChangeAction('undo');
  }

  /** `restarting`: the player pressed Restart and the bridge has not answered yet. */
  render(agent: HostedAgent | null, change: Change | null, restarting = false): void {
    this.root.classList.toggle('hidden', agent === null);
    this.part('name').textContent = agent?.name ?? '';
    this.part('status').textContent = agent ? hostedStatusText(agent) : '';
    this.root.dataset.status = agent?.status ?? '';
    this.part('stop').classList.toggle('hidden', !agent || !canStop(agent));
    this.part('restart').classList.toggle('hidden', !agent || !canRestart(agent));
    (this.part('restart') as HTMLButtonElement).disabled = restarting;
    this.autoApprove = agent?.auto_approve === true;
    this.part('auto').classList.toggle('hidden', !agent || !canAutoApprove(agent));
    this.part('auto').textContent = this.autoApprove ? 'Turn auto-approve off' : 'Auto-approve…';
    this.part('auto-on').classList.toggle('hidden', !this.autoApprove);
    this.show('mode', agent?.mode ? `Its permission mode: ${agent.mode}` : '');
    this.show('error', agent?.error ? agent.error.message || agent.error.code : '');
    this.show('change-label', change?.label ?? '');
    this.part('change').classList.toggle('hidden', change === null);
    this.renderAsk(agent);
  }

  renderReply(live: Pick<LiveReply, 'text' | 'thought'>): void {
    const el = this.part('reply');
    this.show('reply', live.text);
    el.classList.toggle('thought', live.thought);
    // The newest of it, as it is written.
    el.scrollTop = el.scrollHeight;
  }

  /** The drawer was opened: see `PanelModel.shown`. */
  shown(): void {
    this.guard.appeared();
  }

  /** The question was answered, here or on the panel: its buttons are done. */
  answered(id: string): void {
    if (id !== this.asked) return;
    this.askDone();
  }

  private askDone(): void {
    for (const button of this.part('ask-options').querySelectorAll('button')) button.disabled = true;
  }

  private show(name: string, text: string): void {
    const el = this.part(name);
    el.textContent = text;
    el.classList.toggle('hidden', text === '');
  }

  /** Made anew only for another question: a button that is replaced between press and release gets no click. */
  private renderAsk(agent: HostedAgent | null): void {
    const key = askKey(agent);
    if (key === this.asked) return;
    this.asked = key;
    this.guard.ask(key);
    // The host's own question lies over the agent's.
    const confirm = agent ? autoApproveAsk(agent) : null;
    const ask = agent?.permission ?? null;
    this.part('ask').classList.toggle('hidden', key === null);
    this.part('ask-title').textContent = confirm ? confirm.title : ask ? ask.title || 'The agent asks for permission' : '';
    const lines = (confirm ?? ask)?.detail.map((text) => {
      const line = document.createElement('div');
      line.textContent = text;
      return line;
    });
    this.part('ask-detail').replaceChildren(...(lines ?? []));
    const button = (label: string, primary: boolean, press: () => void): HTMLButtonElement => {
      const el = document.createElement('button');
      el.textContent = label;
      el.classList.toggle('primary', primary);
      el.onpointerdown = () => this.guard.down();
      el.onclick = () => {
        if (this.guard.click()) press();
      };
      return el;
    };
    const buttons: HTMLButtonElement[] = [];
    if (confirm) {
      for (const { key: which, label, wish } of confirm.buttons) {
        buttons.push(
          button(label, which === 'on', () => {
            this.askDone();
            this.callbacks.onAutoApprove(wish);
          }),
        );
      }
    } else if (ask) {
      for (const o of ask.options) buttons.push(button(o.name, o.kind === 'allow_once', () => this.callbacks.onPermission(ask.id, o.id)));
      buttons.push(button('Cancel', false, () => this.callbacks.onPermission(ask.id, undefined)));
    }
    this.part('ask-options').replaceChildren(...buttons);
  }
}
