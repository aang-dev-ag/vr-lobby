import { AskGuard } from './askGuard.ts';
import { canRestart, canStop, hostedStatusText, type LiveReply } from './hostedView.ts';
import type { Change, HostedAgent, Permission } from './types.ts';

export interface HostedSectionCallbacks {
  onStop(): void;
  onRestart(): void;
  onPermission(id: string, optionId: string | undefined): void;
  onChangeAction(action: 'keep' | 'undo'): void;
}

/**
 * The part of the AI Agent drawer about the agent the bridge hosts: how it is, what it is saying, its
 * question and its last change. All of it comes from an agent: text, never HTML.
 */
export class HostedSection {
  private readonly part: (name: string) => HTMLElement;
  private askedId: string | null = null;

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
    this.show('error', agent?.error ? agent.error.message || agent.error.code : '');
    this.show('change-label', change?.label ?? '');
    this.part('change').classList.toggle('hidden', change === null);
    this.renderAsk(agent?.permission ?? null);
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
    if (id !== this.askedId) return;
    for (const button of this.part('ask-options').querySelectorAll('button')) button.disabled = true;
  }

  private show(name: string, text: string): void {
    const el = this.part(name);
    el.textContent = text;
    el.classList.toggle('hidden', text === '');
  }

  /** Made anew only for another question: a button that is replaced between press and release gets no click. */
  private renderAsk(ask: Permission | null): void {
    if ((ask?.id ?? null) === this.askedId) return;
    this.askedId = ask?.id ?? null;
    this.guard.ask(this.askedId);
    this.part('ask').classList.toggle('hidden', ask === null);
    this.part('ask-title').textContent = ask ? ask.title || 'The agent asks for permission' : '';
    const lines = (ask?.detail ?? []).map((text) => {
      const line = document.createElement('div');
      line.textContent = text;
      return line;
    });
    this.part('ask-detail').replaceChildren(...lines);
    const button = (label: string, optionId: string | undefined, primary: boolean): HTMLButtonElement => {
      const el = document.createElement('button');
      el.textContent = label;
      el.classList.toggle('primary', primary);
      el.onpointerdown = () => this.guard.down();
      el.onclick = () => {
        if (this.guard.click()) this.callbacks.onPermission(ask!.id, optionId);
      };
      return el;
    };
    this.part('ask-options').replaceChildren(
      ...(ask ? [...ask.options.map((o) => button(o.name, o.id, o.kind === 'allow_once')), button('Cancel', undefined, false)] : []),
    );
  }
}
