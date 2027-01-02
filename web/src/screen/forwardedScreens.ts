/**
 * The screens the player's lobby bridge forwards, as the player controls them: which ones are shown, and
 * whether their pointer moves that computer's mouse. Used by the wrist menu and by the page's buttons.
 * The link to the bridge itself is screen/bridgeVideo.ts.
 */
import { keyEvents, type KeyEvent, type KeyStroke } from '../protocol/keys.ts';
import type { ScreenMenu } from '../xr/menu/types.ts';
import type { BridgeVideoState } from './bridgeVideo.ts';
import type { AgentInput } from './desktopAgent.ts';

export interface ForwardedScreensOptions {
  video: () => BridgeVideoState;
  start: (sourceId: string) => void;
  stop: (sourceId: string) => void;
  pointer: (sourceId: string, event: AgentInput) => void;
  /** Types on the computer of a screen that is shown. False when it could not be sent. */
  keyboard: (sourceId: string, input: KeyboardInput) => boolean;
  /** The player's agent is turned on, so there can be a bridge. */
  agentOn: () => boolean;
  /** 'off' when the player switched the mouse off before; anything else is on. */
  storedMouse: string;
  storeMouse: (value: 'on' | 'off') => void;
  /** The player chose a screen, or hid it. */
  onChoose: (sourceId: string) => void;
  onMouseChange: () => void;
  /** It is shown in another room than the one the players are in; choosing it brings it here. */
  elsewhere?: (sourceId: string) => boolean;
  bring?: (sourceId: string) => void;
}

export type KeyboardInput = { action: 'text'; text: string } | { action: 'erase'; count: number } | { action: 'clear' } | ({ action: 'key' } & KeyEvent);

export function createForwardedScreens(opts: ForwardedScreensOptions) {
  let mouse = opts.storedMouse !== 'off';
  /** Buttons that are down on a forwarded screen, to let go of them when the mouse is switched off. */
  const held = new Map<string, { id: string; event: AgentInput }>();

  const shownSource = (id: string) => {
    const { sources, wanted } = opts.video();
    return wanted.includes(id) ? sources.find((s) => s.id === id) : undefined;
  };

  /** It is shown, or about to be, where the players are. */
  const showsHere = (id: string): boolean => opts.video().wanted.includes(id) && !opts.elsewhere?.(id);

  /** The bridge and the computer of that screen let us use its mouse. */
  const hostTakesMouse = (id: string): boolean => shownSource(id)?.pointer === true;

  /** The bridge and the computer of that screen accept keyboard input. */
  const hostTakesKeyboard = (id: string): boolean => shownSource(id)?.keyboard === true;

  /** The same for its keyboard; the mouse switch covers both. */
  const typeable = (id: string): boolean => mouse && hostTakesKeyboard(id);

  return {
    typeable,
    hostTakesKeyboard,
    /** The keyboard of one screen's computer, for dictation. */
    keyboardOf: (id: string) => ({
      typeable: (): boolean => typeable(id),
      type: (text: string): boolean => typeable(id) && opts.keyboard(id, { action: 'text', text }),
      erase: (count: number): boolean => typeable(id) && opts.keyboard(id, { action: 'erase', count }),
      clearField: (): boolean => typeable(id) && opts.keyboard(id, { action: 'clear' }),
      press: (stroke: KeyStroke): boolean =>
        typeable(id) && opts.video().keys === true && keyEvents(stroke).every((event) => opts.keyboard(id, { action: 'key', ...event })),
      pressNote: (): string | null => (opts.video().keys === true ? null : 'Update the bridge to press this key on that screen'),
    }),

    get mouseOn(): boolean {
      return mouse;
    },
    hostTakesMouse,
    controllable: (id: string): boolean => mouse && hostTakesMouse(id),

    pointer(id: string, event: AgentInput): void {
      const key = `${id} ${event.button ?? 'left'}`;
      if (event.action === 'down') held.set(key, { id, event });
      else if (event.action === 'up') held.delete(key);
      opts.pointer(id, event);
    },

    toggleMouse(): void {
      if (mouse) {
        for (const { id, event } of held.values()) opts.pointer(id, { ...event, action: 'up' });
        held.clear();
      }
      mouse = !mouse;
      opts.storeMouse(mouse ? 'on' : 'off');
      opts.onMouseChange();
    },

    /** Shows a screen of the bridge, or hides it when it is shown or starting. */
    toggleSource(id: string): void {
      if (opts.video().wanted.includes(id) && !showsHere(id)) return opts.bring?.(id);
      opts.onChoose(id);
      // The bridge lets go of held buttons itself when a source is no longer watched.
      for (const [key, press] of held) if (press.id === id) held.delete(key);
      if (opts.video().wanted.includes(id)) opts.stop(id);
      else opts.start(id);
    },

    menu(): ScreenMenu {
      const { sources, pictures, problem } = opts.video();
      const shown = sources.filter((s) => showsHere(s.id));
      const playing = (id: string): boolean => pictures.some((p) => p.source.id === id);
      let status: string;
      if (shown.length === 1) status = `${playing(shown[0].id) ? 'Showing' : 'Starting'} ${shown[0].label}`;
      else if (shown.length > 1) status = `Showing ${shown.length} screens`;
      else if (problem) status = problem;
      else if (sources.length > 0) status = 'Choose a screen';
      else status = opts.agentOn() ? 'No screens from your bridge' : 'Turn your agent on on the page';
      let mouseStatus: string;
      if (!mouse) mouseStatus = 'Pointing does not move that computer’s mouse';
      else if (pictures.length === 0) mouseStatus = 'Applies to the screens you show';
      else if (shown.some((s) => hostTakesMouse(s.id))) mouseStatus = shown.some((s) => typeable(s.id)) ? 'Aim at your screen: trigger clicks, hold A/X to dictate' : 'Aim at your screen: trigger clicks, grip right-clicks';
      else mouseStatus = 'That computer does not allow it (view only)';
      return {
        status,
        sources: sources.map((s) => ({ id: s.id, label: s.label, state: !showsHere(s.id) ? 'off' : playing(s.id) ? 'shown' : 'starting' })),
        mouse,
        mouseStatus,
      };
    },

    /** The page's buttons: one a screen, and the mouse switch. */
    pageButtons(): HTMLButtonElement[] {
      const { sources, pictures } = opts.video();
      const make = (text: string, press: () => void): HTMLButtonElement => {
        const button = document.createElement('button');
        button.textContent = text;
        button.onclick = press;
        return button;
      };
      return [
        ...sources.map((source) => {
          const shown = showsHere(source.id);
          const playing = pictures.some((p) => p.source.id === source.id);
          const button = make(shown ? `${playing ? 'Hide' : 'Starting'} ${source.label}` : `Show ${source.label}`, () => this.toggleSource(source.id));
          button.classList.toggle('active', shown);
          return button;
        }),
        make(`Mouse control: ${mouse ? 'on' : 'off'}`, () => this.toggleMouse()),
      ];
    },
  };
}
