import type { AgentBridgeAnswer } from '../screen/desktopAgent';
import { parseAgentPairing, type AgentLinkState, type AgentPairing } from './agentLink';

/**
 * Has the desktop helper (tools/desktop-agent) start the lobby bridge that the player has linked to it,
 * and decides how long the helper is needed for that. A bridge the helper started ends with the helper.
 *
 * The caller owns both connections. It keeps the helper connected while `needed`, and reports what happens
 * to them here.
 */

/**
 * `helper`: it is being started. `waiting`: it does not answer, and only a click can start it. `asked`: it was asked for
 * the bridge. `paired`: it answered and the page is connecting to the bridge. The last three are refusals: the helper is
 * let go until the agent is turned on again or the helper connects anew.
 */
export type HelperBridgeStage = 'idle' | 'helper' | 'waiting' | 'asked' | 'paired' | 'old' | 'unlinked' | 'failed';

const REFUSALS: readonly HelperBridgeStage[] = ['old', 'unlinked', 'failed'];
/** A little more than the helper gives the bridge to start. */
const ANSWER_TIMEOUT_MS = 20_000;

export interface HelperBridgeOptions {
  /** The player's AI agent is on. */
  isOn: () => boolean;
  /** The player uses the helper. Without that, nothing here ever contacts localhost. */
  optedIn: () => boolean;
  linkState: () => AgentLinkState;
  helper: { readonly state: string; readonly bridgeReady: boolean; readonly bridgeLinked: boolean; requestBridge(on: boolean): boolean };
  /** The bridge the page is paired with was started by the helper (kept between visits). */
  fromHelper: boolean;
  saveFromHelper: (fromHelper: boolean) => void;
  /** Pair with this bridge and connect to it. Not called for one that is connected already. */
  onPair: (pairing: AgentPairing) => void;
  /** The helper cannot provide a bridge; `needed` is false now. */
  onRefused: (stage: HelperBridgeStage) => void;
  onChange: () => void;
}

export interface BridgeNeed {
  on: boolean;
  optedIn: boolean;
  refused: boolean;
  fromHelper: boolean;
  link: AgentLinkState;
}

/**
 * Whether the helper has to be there for the AI agent: its bridge is in use, or no other bridge works. While a
 * connection is being made with a pairing the player entered, that comes first.
 */
export function bridgeNeedsHelper({ on, optedIn, refused, fromHelper, link }: BridgeNeed): boolean {
  if (!on || !optedIn || refused) return false;
  return fromHelper || (link !== 'connected' && link !== 'connecting');
}

export class HelperBridge {
  private _stage: HelperBridgeStage = 'idle';
  private _message = '';
  private _fromHelper: boolean;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly opts: HelperBridgeOptions) {
    this._fromHelper = opts.fromHelper;
  }

  get stage(): HelperBridgeStage {
    return this._stage;
  }

  /** Why, when `failed`. */
  get message(): string {
    return this._message;
  }

  get fromHelper(): boolean {
    return this._fromHelper;
  }

  get needed(): boolean {
    return bridgeNeedsHelper({
      on: this.opts.isOn(),
      optedIn: this.opts.optedIn(),
      refused: REFUSALS.includes(this._stage),
      fromHelper: this._fromHelper,
      link: this.opts.linkState(),
    });
  }

  /** The agent was turned on or off, or this page stops: forget what was under way. */
  reset(): void {
    this.set('idle');
  }

  /** The helper is being started, which takes up to `timeoutMs`. */
  starting(timeoutMs: number): void {
    if (this._stage === 'asked') return;
    this.set('helper', '', timeoutMs, () => this.set('waiting'));
  }

  /** The player entered a pairing of their own: it goes first from here on. */
  pairedByHand(): void {
    this.keepFromHelper(false);
    this.set('idle');
  }

  /** The helper answered, for the first time or again. It has forgotten what it was asked before. */
  helperConnected(): void {
    if (REFUSALS.includes(this._stage)) this.set('idle');
    if (this.needed) this.ask();
  }

  helperLost(): void {
    if (this._stage === 'asked' || (this._stage === 'idle' && this.needed)) this.set('waiting');
  }

  linkChanged(link: AgentLinkState): void {
    if (link === 'connected') {
      if (['helper', 'waiting', 'paired'].includes(this._stage)) this.set('idle');
    } else if (link === 'unreachable' || link === 'unauthorized') {
      if (this._stage === 'paired') {
        // It was just handed to the page, so asking again would only go round in a circle.
        this.refuse(
          'failed',
          link === 'unauthorized'
            ? 'the bridge that is running has another pairing token. Close it, or paste the link it prints'
            : 'the bridge runs but does not let this page in. Link it again with --origin and the address of this page, ' +
                'and allow this page to use the local network',
        );
      } else if (this._stage === 'idle' && this.needed) {
        if (this.opts.helper.state === 'ready') this.ask();
        else this.set('waiting');
      }
    }
  }

  answered(answer: AgentBridgeAnswer): void {
    // Late: the agent was turned off, or the player paired by hand meanwhile.
    if (this._stage !== 'asked' || !answer.on) return;
    const pairing = answer.ok ? parseAgentPairing(`${answer.url}?token=${encodeURIComponent(answer.token)}`) : null;
    if (!pairing) {
      if (this.opts.helper.bridgeLinked) this.refuse('failed', answer.message || 'the helper gave no usable address');
      else this.refuse('unlinked');
      return;
    }
    const connected = this.opts.linkState() === 'connected';
    // Paired by hand, and that works after all.
    if (!this._fromHelper && connected) return this.set('idle');
    this.keepFromHelper(answer.started);
    this.set(connected ? 'idle' : 'paired');
    if (!connected) this.opts.onPair(pairing);
  }

  private ask(): void {
    if (!this.opts.helper.requestBridge(true)) return this.refuse('old');
    this.set('asked', '', ANSWER_TIMEOUT_MS, () => this.refuse('failed', 'the helper did not answer'));
  }

  private refuse(stage: HelperBridgeStage, message = ''): void {
    this.keepFromHelper(false);
    // Nothing of it stays behind if the helper goes on for another reason.
    this.opts.helper.requestBridge(false);
    this.set(stage, message);
    this.opts.onRefused(stage);
  }

  private keepFromHelper(fromHelper: boolean): void {
    if (fromHelper === this._fromHelper) return;
    this._fromHelper = fromHelper;
    this.opts.saveFromHelper(fromHelper);
  }

  private set(stage: HelperBridgeStage, message = '', timeoutMs = 0, onTimeout?: () => void): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = onTimeout ? setTimeout(onTimeout, timeoutMs) : null;
    if (stage === this._stage && message === this._message) return;
    this._stage = stage;
    this._message = message;
    this.opts.onChange();
  }
}

/** How to link, in one sentence. */
export const LINK_HINT =
  'To have it started for you, run the lobby bridge once with --link-helper on this PC (the guide shows how), then turn the agent on again.';

/** The drawer's line for a stage; null leaves it to the state of the bridge's connection. */
export function helperBridgeText(stage: HelperBridgeStage, message: string): string | null {
  switch (stage) {
    case 'helper':
      return 'Starting the helper on this PC… If your browser asks, choose Open.';
    case 'waiting':
      return 'Waiting for the helper on this PC. It starts when you create or join a lobby, or press Start helper under Desktop Control.';
    case 'asked':
      return 'Starting the lobby bridge on this PC…';
    case 'paired':
      return 'The lobby bridge is running and paired. Connecting to it… If your browser asks for local network access, allow it.';
    case 'old':
      return 'Your helper is too old to start the lobby bridge. Update it here, or start the bridge yourself and paste the link it prints.';
    case 'unlinked':
      return `The helper has no lobby bridge to start. ${LINK_HINT} Or start it yourself and paste the link it prints.`;
    case 'failed':
      return `The helper could not provide the lobby bridge: ${message}. Turn the agent off and on to try again.`;
    case 'idle':
      return null;
  }
}
