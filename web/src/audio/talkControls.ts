/** The page's own push-to-talk controls: the button (mouse, touch, keyboard) and the V key. */
import type { TalkState } from '../agents/talk/agentTalk.ts';
import { isDictationField } from './dictation.ts';

/** What the player is told about a push-to-talk: for the agent, or (`typingInto`) for a text field. */
export function talkStatusText(state: TalkState, to: { agent: string; heldByMenu: boolean; typingInto: string | null }): string {
  switch (state) {
    case 'idle':
      return 'Your friend hears what you say to your agent too.';
    case 'starting':
      return 'Starting the microphone…';
    case 'listening':
      if (to.typingInto !== null) return `Dictating into ${to.typingInto}… ${to.heldByMenu ? 'stop on your wrist menu' : 'let go to type'}`;
      return `${to.agent} is listening… ${to.heldByMenu ? 'stop on your wrist menu' : 'let go to send'}`;
    case 'waiting':
      return 'Writing down what you said…';
  }
}

export interface TalkControlsOptions {
  button: HTMLButtonElement;
  talk: {
    press(source: string): Promise<void>;
    release(source: string): void;
    readonly heldBy: string | null;
  };
  listen: (type: 'keydown' | 'keyup' | 'blur', fn: (ev: Event) => void) => void;
  /** The V key talks: the agent is on and the page is not behind a headset. */
  keyWorks: () => boolean;
  /** The V key is held, and the page has lost the keyboard. */
  onKeyLost: () => void;
}

export function wireTalkControls({ button, talk, listen, keyWorks, onKeyLost }: TalkControlsOptions): void {
  button.onpointerdown = (ev) => {
    if (ev.button !== 0) return;
    // The release counts wherever the finger or the mouse is by then.
    button.setPointerCapture(ev.pointerId);
    void talk.press('button');
  };
  button.onpointerup = button.onpointercancel = button.onlostpointercapture = () => talk.release('button');
  button.oncontextmenu = (ev) => ev.preventDefault(); // a long touch
  // The caret stays in the field that is dictated into.
  button.onmousedown = (ev) => ev.preventDefault();
  button.onkeydown = (ev) => {
    if (ev.repeat || (ev.key !== ' ' && ev.key !== 'Enter')) return;
    ev.preventDefault();
    void talk.press('button-key');
  };
  button.onkeyup = button.onblur = () => talk.release('button-key');
  listen('keydown', (event) => {
    const ev = event as KeyboardEvent;
    if (ev.code !== 'KeyV' || ev.repeat || ev.ctrlKey || ev.metaKey || !keyWorks()) return;
    // V talks; in a text field it is a letter, and Alt+V dictates into the field.
    const typing = (ev.target as HTMLElement | null)?.closest?.('input, textarea, select, [contenteditable]');
    if (ev.altKey ? !isDictationField(ev.target) : typing) return;
    ev.preventDefault();
    void talk.press(ev.altKey ? 'key-field' : 'key');
  });
  listen('keyup', (ev) => {
    if ((ev as KeyboardEvent).code === 'KeyV') {
      talk.release('key');
      talk.release('key-field');
    }
  });
  // The key-up goes elsewhere when the window loses focus.
  listen('blur', () => {
    if (talk.heldBy === 'key' || talk.heldBy === 'key-field') onKeyLost();
  });
}
