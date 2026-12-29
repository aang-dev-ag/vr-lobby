/**
 * The screens the player's lobby bridge forwards, as the player controls them: which one is shown, and
 * whether their pointer moves that computer's mouse. Used by the wrist menu and by the page's buttons.
 * The link to the bridge itself is world/bridgeVideo.ts.
 */
import type { ScreenMenu } from '../xr/wristMenu.ts';
import type { BridgeVideoState } from '../world/bridgeVideo.ts';
import type { AgentInput } from './desktopAgent.ts';

export interface ForwardedScreensOptions {
  video: () => BridgeVideoState;
  start: (sourceId: string) => void;
  stop: () => void;
  pointer: (event: AgentInput) => void;
  /** Types on the computer of the screen that is shown. False when it could not be sent. */
  keyboard: (input: KeyboardInput) => boolean;
  /** The player's agent is turned on, so there can be a bridge. */
  agentOn: () => boolean;
  /** 'off' when the player switched the mouse off before; anything else is on. */
  storedMouse: string;
  storeMouse: (value: 'on' | 'off') => void;
  /** The player chose a screen, or hid it. */
  onChoose: () => void;
  onMouseChange: () => void;
}

export type KeyboardInput = { action: 'text'; text: string } | { action: 'erase'; count: number } | { action: 'clear' };

export function createForwardedScreens(opts: ForwardedScreensOptions) {
  let mouse = opts.storedMouse !== 'off';
  /** Buttons that are down on a forwarded screen, to let go of them when the mouse is switched off. */
  const held = new Map<string, AgentInput>();

  /** The bridge and the computer that is shown let us use its mouse. */
  const hostTakesMouse = (): boolean => {
    const { sources, wanted } = opts.video();
    return sources.some((s) => s.id === wanted && s.pointer);
  };

  /** The same for its keyboard; the mouse switch covers both. */
  const typeable = (): boolean => {
    const { sources, wanted } = opts.video();
    return mouse && sources.some((s) => s.id === wanted && s.keyboard);
  };

  return {
    typeable,
    type: (text: string): boolean => typeable() && opts.keyboard({ action: 'text', text }),
    erase: (count: number): boolean => typeable() && opts.keyboard({ action: 'erase', count }),
    clearField: (): boolean => typeable() && opts.keyboard({ action: 'clear' }),

    get mouseOn(): boolean {
      return mouse;
    },
    hostTakesMouse,
    controllable: (): boolean => mouse && hostTakesMouse(),

    pointer(event: AgentInput): void {
      if (event.action === 'down') held.set(event.button ?? 'left', event);
      else if (event.action === 'up') held.delete(event.button ?? 'left');
      opts.pointer(event);
    },

    toggleMouse(): void {
      if (mouse) {
        for (const event of held.values()) opts.pointer({ ...event, action: 'up' });
        held.clear();
      }
      mouse = !mouse;
      opts.storeMouse(mouse ? 'on' : 'off');
      opts.onMouseChange();
    },

    /** Shows a screen of the bridge, or hides it when it is the one that is shown or starting. */
    toggleSource(id: string): void {
      opts.onChoose();
      // The bridge lets go of held buttons itself when a source is no longer watched.
      held.clear();
      if (opts.video().wanted === id) opts.stop();
      else opts.start(id);
    },

    menu(): ScreenMenu {
      const { sources, wanted, picture, problem } = opts.video();
      const shown = sources.find((s) => s.id === wanted);
      let status: string;
      if (shown) status = `${picture ? 'Showing' : 'Starting'} ${shown.label}`;
      else if (problem) status = problem;
      else if (sources.length > 0) status = 'Choose a screen';
      else status = opts.agentOn() ? 'No screens from your bridge' : 'Turn your agent on on the page';
      let mouseStatus: string;
      if (!mouse) mouseStatus = 'Pointing does not move that computer’s mouse';
      else if (!picture) mouseStatus = 'Applies to the screen you show';
      else if (hostTakesMouse()) mouseStatus = typeable() ? 'Aim at your screen: trigger clicks, hold A/X to dictate' : 'Aim at your screen: trigger clicks, grip right-clicks';
      else mouseStatus = 'That computer does not allow it (view only)';
      return {
        status,
        sources: sources.map((s) => ({ id: s.id, label: s.label, state: s.id !== wanted ? 'off' : picture ? 'shown' : 'starting' })),
        mouse,
        mouseStatus,
      };
    },

    /** The page's buttons: one a screen, and the mouse switch. */
    pageButtons(): HTMLButtonElement[] {
      const { sources, wanted, picture } = opts.video();
      const make = (text: string, press: () => void): HTMLButtonElement => {
        const button = document.createElement('button');
        button.textContent = text;
        button.onclick = press;
        return button;
      };
      return [
        ...sources.map((source) => {
          const shown = wanted === source.id;
          const button = make(shown ? `${picture ? 'Hide' : 'Starting'} ${source.label}` : `Show ${source.label}`, () => this.toggleSource(source.id));
          button.classList.toggle('active', shown);
          return button;
        }),
        make(`Mouse control: ${mouse ? 'on' : 'off'}`, () => this.toggleMouse()),
      ];
    },
  };
}
