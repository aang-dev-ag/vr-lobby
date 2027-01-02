import * as THREE from 'three';
import { defaultMeasure } from '../../ui/fonts.ts';
import { HUD_FADE_MS, HUD_PAD, HudPanel, meterLead } from '../../ui/hud.ts';
import { wrapTail } from '../../ui/text.ts';
import { PALETTE, TYPE } from '../../ui/theme.ts';
import type { TalkNote, TalkState } from './agentTalk.ts';

/** The strip in logical pixels: 0.32 m wide, one line high or two. */
const WIDTH = 512;
const ROW = 72;
const TWO_ROWS = 112;
/** How long what was heard stays after it has been sent. */
export const HEARD_SEC = 3;
const METER_STEPS = 8;
/** Steps per second that the meter falls by. */
const METER_FALL = 24;

/** RMS (0..1) as a part of the meter: nothing at -50 dB and under, full from -15 dB. */
export function meterLevel(rms: number): number {
  return rms > 0 ? THREE.MathUtils.clamp((20 * Math.log10(rms) + 50) / 35, 0, 1) : 0;
}

/**
 * Says in VR, where the page cannot be seen, that the player is being listened to: a strip low in view
 * that comes along with the head (ui/hud.ts). It shows how loud the microphone is and, as the bridge
 * writes it down, what is being said. Made on the first use; one draw call while it shows.
 */
export class TalkIndicator {
  private readonly panel = new HudPanel('talk');
  /** What is painted now, and its lines. */
  private shownText: string | null = null;
  private lines: string[] = [];
  private shownState: TalkState | null = null;
  private shownLevel = -1;
  /** What was heard so far of the recording that runs, or ran last. */
  private heard = '';
  private lingerSec = 0;
  private meter = 0;

  get group(): THREE.Group {
    return this.panel.group;
  }

  /** What became of the talk: call on every change of it. */
  note(state: TalkState, note?: TalkNote): void {
    if (state === 'starting' || note?.kind === 'problem' || note?.kind === 'hint') {
      this.heard = '';
      this.lingerSec = 0;
    } else if (note?.kind === 'partial') {
      this.heard = note.text;
    } else if (note?.kind === 'heard' && state === 'idle') {
      this.heard = note.text;
      this.lingerSec = HEARD_SEC;
    }
  }

  /**
   * Every frame while it may show. `label` says who is listened to, until there are words; null hides it
   * (outside VR). `rms`: how loud the microphone is now. Poses are in the room frame.
   */
  update(label: string | null, state: TalkState, rms: number, dtSec: number, head: THREE.Vector3, forward: THREE.Vector3): void {
    if (state === 'idle') this.lingerSec = Math.max(0, this.lingerSec - dtSec);
    if (label === null || (state === 'idle' && this.lingerSec === 0)) {
      this.panel.hide();
      return;
    }
    this.meter = Math.max(meterLevel(rms) * METER_STEPS, this.meter - METER_FALL * dtSec);
    this.draw(this.heard || label, state, Math.round(this.meter));
    this.panel.follow(head, forward, dtSec, state === 'idle' ? this.lingerSec * 1000 : HUD_FADE_MS);
  }

  dispose(): void {
    this.panel.dispose();
    this.shownText = null;
  }

  /** Only when what it shows has changed. */
  private draw(text: string, state: TalkState, level: number): void {
    if (text === this.shownText && state === this.shownState && level === this.shownLevel) return;
    // The meter: red while the microphone is open, green once the words are sent, else grey.
    const lead = meterLead(level / METER_STEPS, state === 'listening' ? PALETTE.bad : state === 'idle' ? PALETTE.good : PALETTE.track);
    if (text !== this.shownText) this.lines = wrapTail(text, TYPE.small, WIDTH - lead.width - HUD_PAD * 2, 2, defaultMeasure());
    this.shownText = text;
    this.shownState = state;
    this.shownLevel = level;
    this.panel.paint(`${state} ${level} ${text}`, {
      lines: this.lines,
      font: TYPE.small,
      // Grey until the words are final, once the player has let go.
      color: state === 'waiting' ? PALETTE.muted : PALETTE.ink,
      lead,
      width: WIDTH,
      height: this.lines.length > 1 ? TWO_ROWS : ROW,
      frame: TWO_ROWS,
    });
  }
}
