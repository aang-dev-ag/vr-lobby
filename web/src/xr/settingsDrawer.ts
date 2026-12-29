/** The Settings drawer of the wrist menu: tabs of rows, each a label over the choices side by side. */
import type { ComfortSettings } from './comfort.ts';

export type SettingsTab = 'moving' | 'comfort' | 'sound';
export type SettingsTarget = `settings_tab:${SettingsTab}` | `setting:${string}:${string}` | 'comfort_recenter' | 'comfort_reset';

/** Where the drawer lays itself out, on the menu's canvas. */
export interface SettingsFrame {
  x: number;
  w: number;
  tabY: number;
  tabH: number;
  listTop: number;
  bottom: number;
}

interface Button {
  target: SettingsTarget;
  label: string;
  selected: boolean;
  rect: { x: number; y: number; w: number; h: number };
}

interface Row {
  label: string;
  choices: ReadonlyArray<{ target: SettingsTarget; label: string; selected: boolean }>;
}

const GAP = 12;
const ROW_H = 132;
const LABEL_H = 38;
const BUTTON_H = 80;
const TABS: ReadonlyArray<readonly [SettingsTab, string]> = [['moving', 'Moving'], ['comfort', 'Comfort'], ['sound', 'Sound']];

function choice(s: Readonly<ComfortSettings>, key: keyof ComfortSettings, label: string, options: ReadonlyArray<readonly [string, string]>): Row {
  return {
    label,
    choices: options.map(([value, text]) => ({ target: `setting:${key}:${value}` as const, label: text, selected: s[key] === value })),
  };
}

function rows(tab: SettingsTab, s: Readonly<ComfortSettings>): Row[] {
  if (tab === 'moving') {
    return [
      choice(s, 'turn', 'Turning', [['snap', 'Snap'], ['smooth', 'Smooth'], ['off', 'Off']]),
      s.turn === 'smooth'
        ? choice(s, 'turnSpeed', 'Turning speed', [['slow', 'Slow'], ['medium', 'Medium'], ['fast', 'Fast']])
        : choice(s, 'snapDeg', 'Snap angle', [['15', '15°'], ['30', '30°'], ['45', '45°'], ['90', '90°']]),
      choice(s, 'move', 'Walking', [['smooth', 'Smooth'], ['teleport', 'Teleport'], ['off', 'Off']]),
      choice(s, 'moveSpeed', 'Walking speed', [['slow', 'Slow'], ['normal', 'Normal'], ['fast', 'Fast']]),
      choice(s, 'direction', 'Forward is where you', [['head', 'Look'], ['hand', 'Point']]),
      choice(s, 'sticks', 'Walking stick', [['left', 'Left'], ['right', 'Right']]),
    ];
  }
  if (tab === 'sound') {
    return [
      choice(s, 'announce', 'Announce lobby updates', [['on', 'On'], ['off', 'Off']]),
      choice(s, 'announceVolume', 'Announcement volume', ['25', '50', '75', '100', '125', '150'].map((v) => [v, `${v}%`] as const)),
    ];
  }
  const height = s.heightCm === 0 ? 'Seat height' : `${s.heightCm > 0 ? '+' : ''}${s.heightCm} cm`;
  return [
    choice(s, 'vignette', 'Vignette while moving', [['off', 'Off'], ['light', 'Light'], ['strong', 'Strong']]),
    choice(s, 'blink', 'Blink on snap turn and teleport', [['off', 'Off'], ['on', 'On']]),
    {
      label: 'Your height',
      choices: [
        { target: 'setting:height:down', label: 'Lower', selected: false },
        { target: 'setting:height:zero', label: height, selected: s.heightCm === 0 },
        { target: 'setting:height:up', label: 'Higher', selected: false },
      ],
    },
    choice(s, 'space', 'Personal space (hides a close friend)', [['off', 'Off'], ['on', 'On']]),
    choice(s, 'voice', "Friend's voice", [['50', '50%'], ['100', '100%'], ['150', '150%']]),
    {
      label: '',
      choices: [
        { target: 'comfort_recenter', label: 'Recentre me', selected: false },
        { target: 'comfort_reset', label: 'Reset settings', selected: false },
      ],
    },
  ];
}

function buttons(frame: SettingsFrame, tab: SettingsTab, settings: Readonly<ComfortSettings>): Button[] {
  const tabW = (frame.w - GAP * (TABS.length - 1)) / TABS.length;
  const out: Button[] = TABS.map(([id, label], i) => ({
    target: `settings_tab:${id}`,
    label,
    selected: tab === id,
    rect: { x: frame.x + i * (tabW + GAP), y: frame.tabY, w: tabW, h: frame.tabH },
  }));
  rows(tab, settings).forEach((row, i) => {
    const w = (frame.w - GAP * (row.choices.length - 1)) / row.choices.length;
    const y = frame.listTop + i * ROW_H + LABEL_H;
    row.choices.forEach((c, j) => out.push({ ...c, rect: { x: frame.x + j * (w + GAP), y, w, h: BUTTON_H } }));
  });
  return out;
}

export function settingsTargets(frame: SettingsFrame, tab: SettingsTab, settings: Readonly<ComfortSettings>): Array<Pick<Button, 'target' | 'rect'>> {
  return buttons(frame, tab, settings);
}

export function drawSettingsDrawer(
  ctx: CanvasRenderingContext2D,
  frame: SettingsFrame,
  tab: SettingsTab,
  settings: Readonly<ComfortSettings>,
  hovered: string | null,
): void {
  for (const { target, label, selected, rect: r } of buttons(frame, tab, settings)) {
    const hot = hovered === target;
    ctx.beginPath();
    ctx.roundRect(r.x, r.y, r.w, r.h, 14);
    ctx.fillStyle = hot ? '#24405c' : selected ? '#0c4a6e' : '#152438';
    ctx.fill();
    if (hot || selected) {
      ctx.strokeStyle = hot ? '#ffffff' : '#7dd3fc';
      ctx.lineWidth = hot ? 6 : 3;
      ctx.stroke();
    }
    ctx.textAlign = 'center';
    ctx.fillStyle = '#eaf3fc';
    ctx.font = '600 28px "Segoe UI", system-ui, sans-serif';
    ctx.fillText(label, r.x + r.w / 2, r.y + r.h / 2, r.w - 16);
  }
  ctx.textAlign = 'left';
  ctx.fillStyle = 'rgba(186, 212, 238, 0.95)';
  ctx.font = '26px "Segoe UI", system-ui, sans-serif';
  rows(tab, settings).forEach((row, i) => {
    ctx.fillText(row.label, frame.x + 4, frame.listTop + i * ROW_H + LABEL_H / 2, frame.w);
  });
}
