/**
 * What the Voice recorder window shows, built strictly from the reusable components of `src/ui/`.
 */
import { isValidVoiceName, sanitizeVoiceName } from '../../audio/wavEncode.ts';
import {
  Button,
  Card,
  Field,
  Item,
  Label,
  Progress,
  Row,
  Text,
  Window,
  type UiContent,
  type UiElement,
} from '../../ui/elements.ts';
import type { Tone } from '../../ui/theme.ts';
import type { VoiceTemplateTarget } from './templateLink.ts';

export type RecorderFieldId = 'name' | 'transcript';
export type RecorderPhase = 'idle' | 'loading' | 'recording' | 'recorded' | 'transcribing' | 'saving' | 'testing' | 'saved' | 'error';

export const SAMPLE_LINES: readonly string[] = [
  'Radiator arrays aligned, coolant pressure steady, two backlog items open, systems nominal.',
  'Acknowledged. Telemetry confirms clean signal across all channels. Standing by for further orders.',
  'Sensors detect no anomalies in this sector. Routing power to auxiliary banks now.',
  'Briefing complete. Weather holds clear, schedule is current, and all checks show green.',
];

export interface RecorderModel {
  phase: RecorderPhase;
  status: string;
  targets: readonly VoiceTemplateTarget[];
  targetId: string | null;
  name: string;
  transcript: string;
  activeField: RecorderFieldId | null;
  selection: readonly [number, number] | null;
  hasClip: boolean;
  clipSeconds: number;
  recordedSeconds: number;
  maxSeconds: number;
  canTranscribe: boolean;
  confirmDelete: string | null;
}

export interface RecorderActions {
  refresh: () => void;
  pickTarget: (id: string) => void;
  field: (id: RecorderFieldId, value: string, selection?: readonly [number, number]) => void;
  clearField: (id: RecorderFieldId) => void;
  doneField: () => void;
  nextLine: () => void;
  record: () => void;
  stop: () => void;
  play: () => void;
  transcribe: () => void;
  save: () => void;
  testVoice: (voice: string) => void;
  askDelete: (voice: string) => void;
  confirmDelete: (voice: string) => void;
  cancelDelete: () => void;
}

const keyed = (label: string, press: (() => void) | undefined, key: string, style: 'normal' | 'primary' | 'danger' = 'normal', on = false): UiElement => ({
  type: 'Button',
  label,
  style,
  on,
  key,
  ...(press ? { press } : {}),
});

const statusTone = (phase: RecorderPhase): Tone => {
  if (phase === 'recording') return 'warn';
  if (phase === 'saved') return 'good';
  if (phase === 'error') return 'bad';
  return 'muted';
};

const statusActivity = (phase: RecorderPhase): 'recording' | 'running' | 'idle' => {
  if (phase === 'recording') return 'recording';
  if (phase === 'saving' || phase === 'transcribing' || phase === 'testing') return 'running';
  return 'idle';
};

function targetSection(
  m: RecorderModel,
  target: VoiceTemplateTarget | null,
  busy: boolean,
  a: RecorderActions,
): UiElement | null {
  if (m.targets.length === 0) {
    return Text(
      m.phase === 'loading'
        ? 'Checking your bridge for writable voice servers…'
        : 'No writable voice server was found on your bridge. Connect your bridge with the native LuxTTS server running, then press Refresh.',
      m.phase === 'loading' ? 'muted' : 'warn',
    );
  }
  if (m.targets.length > 1) {
    return Card(
      'Voice server',
      m.targets.map((entry) =>
        Item(
          `${entry.id === target?.id ? '✓ ' : ''}${entry.id}`,
          `${entry.voices.length} saved · max ${entry.maxSeconds.toFixed(1)} s`,
          busy ? undefined : () => a.pickTarget(entry.id),
        ),
      ),
    );
  }
  return null;
}

function captureSection(
  m: RecorderModel,
  target: VoiceTemplateTarget | null,
  busy: boolean,
  canSave: boolean,
  a: RecorderActions,
): UiElement {
  const maxSec = target?.maxSeconds ?? m.maxSeconds;
  const isRecording = m.phase === 'recording';
  const shownSeconds = isRecording ? m.recordedSeconds : m.clipSeconds;
  const ratio = maxSec > 0 ? Math.min(1, Math.max(0, shownSeconds / maxSec)) : 0;
  const progressCaption = isRecording
    ? `Recording ${shownSeconds.toFixed(1)} / ${maxSec.toFixed(1)} s`
    : m.hasClip
      ? `Captured ${m.clipSeconds.toFixed(1)} s active speech (limit ${maxSec.toFixed(1)} s)`
      : `Up to ${maxSec.toFixed(1)} s of clean speech`;
  const progressTone: Tone = isRecording ? 'warn' : m.hasClip ? 'good' : 'accent';

  return Card('Capture', [
    { type: 'Status', activity: statusActivity(m.phase), detail: m.status, tone: statusTone(m.phase) },
    Progress(ratio, progressCaption, progressTone),
    Row([
      isRecording
        ? keyed('Stop', () => a.stop(), 'rec:stop', 'danger', true)
        : keyed(m.hasClip ? 'Record again' : 'Record', busy ? undefined : () => a.record(), 'rec:start', 'primary'),
      keyed('Play', !busy && m.hasClip ? () => a.play() : undefined, 'rec:play'),
      keyed('Save voice', canSave ? () => a.save() : undefined, 'rec:save', 'primary'),
    ]),
  ]);
}

function templateSection(
  m: RecorderModel,
  slug: string,
  validName: boolean,
  busy: boolean,
  a: RecorderActions,
): UiElement {
  const trimmedName = m.name.trim();
  const nameHint = trimmedName && slug !== trimmedName.toLowerCase()
    ? `Saved as “${slug || 'invalid'}”`
    : 'Lowercase letters, digits, - or _';
  const nameActive = m.activeField === 'name';
  const transcriptActive = m.activeField === 'transcript';

  return Card('Template', [
    Field('Voice name', m.name, nameActive, () => a.field('name', m.name), {
      key: 'field:name',
      ...(nameActive && m.selection ? { selection: m.selection } : {}),
      onSelect: (start, end) => a.field('name', m.name, [start, end]),
      onClear: () => a.clearField('name'),
      onDone: () => a.doneField(),
    }),
    Label(nameHint, trimmedName && !validName ? 'bad' : 'muted'),
    Field('Transcript (read this line clearly)', m.transcript, transcriptActive, () => a.field('transcript', m.transcript), {
      key: 'field:transcript',
      ...(transcriptActive && m.selection ? { selection: m.selection } : {}),
      onSelect: (start, end) => a.field('transcript', m.transcript, [start, end]),
      onClear: () => a.clearField('transcript'),
      onDone: () => a.doneField(),
    }),
    Row([
      Button('Next sample line', busy ? undefined : () => a.nextLine()),
      keyed(
        'Auto-transcribe',
        !busy && m.hasClip && m.canTranscribe ? () => a.transcribe() : undefined,
        'rec:stt',
      ),
    ]),
  ]);
}

function savedVoicesSection(
  m: RecorderModel,
  target: VoiceTemplateTarget | null,
  busy: boolean,
  a: RecorderActions,
): UiElement | null {
  if (!target || target.voices.length === 0) return null;
  return Card(
    `Saved on ${target.id}`,
    target.voices.flatMap((voice) => {
      const rows: UiElement[] = [
        Row([
          Item(voice, '', undefined),
          keyed('Test', busy ? undefined : () => a.testVoice(voice), `test:${voice}`),
          keyed('Delete', busy ? undefined : () => a.askDelete(voice), `del:${voice}`, 'danger'),
        ]),
      ];
      if (m.confirmDelete === voice) {
        rows.push(
          Row([
            keyed(`Yes, delete ${voice}`, () => a.confirmDelete(voice), `delok:${voice}`, 'danger'),
            keyed('Keep', () => a.cancelDelete(), `delkeep:${voice}`),
          ]),
        );
      }
      return rows;
    }),
  );
}

export function recorderContent(m: RecorderModel, a: RecorderActions): UiContent {
  const target = m.targets.find((t) => t.id === m.targetId) ?? m.targets[0] ?? null;
  const slug = sanitizeVoiceName(m.name);
  const validName = isValidVoiceName(slug);
  const busy = m.phase === 'recording' || m.phase === 'transcribing' || m.phase === 'saving' || m.phase === 'testing';
  const canSave = !busy && target !== null && m.hasClip && m.clipSeconds >= 1.0 && validName && m.transcript.trim().length > 0;
  const out: UiElement[] = [];

  const server = targetSection(m, target, busy, a);
  if (server) out.push(server);
  out.push(captureSection(m, target, busy, canSave, a));
  out.push(templateSection(m, slug, validName, busy, a));
  const saved = savedVoicesSection(m, target, busy, a);
  if (saved) out.push(saved);

  return {
    ...Window('Voice recorder', out),
    subtitle: target ? `Saving to ${target.id}` : 'Record a custom voice template',
    bar: [{ id: 'refresh', label: 'Refresh', ...(busy ? {} : { press: () => a.refresh() }) }],
  };
}
