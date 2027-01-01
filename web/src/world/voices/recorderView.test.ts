import { describe, expect, it, vi } from 'vitest';
import type { UiElement } from '../../ui/elements.ts';
import { recorderContent, type RecorderActions, type RecorderModel } from './recorderView.ts';

function fakeActions(): RecorderActions {
  return {
    refresh: vi.fn(),
    pickTarget: vi.fn(),
    field: vi.fn(),
    clearField: vi.fn(),
    doneField: vi.fn(),
    nextLine: vi.fn(),
    record: vi.fn(),
    stop: vi.fn(),
    play: vi.fn(),
    transcribe: vi.fn(),
    save: vi.fn(),
    testVoice: vi.fn(),
    askDelete: vi.fn(),
    confirmDelete: vi.fn(),
    cancelDelete: vi.fn(),
  };
}

function baseModel(overrides: Partial<RecorderModel> = {}): RecorderModel {
  return {
    phase: 'idle',
    status: 'Ready.',
    targets: [{ id: 'guppi-tts', voices: ['guppi'], maxSeconds: 5 }],
    targetId: 'guppi-tts',
    name: '',
    transcript: 'Systems nominal.',
    activeField: null,
    selection: null,
    hasClip: false,
    clipSeconds: 0,
    recordedSeconds: 0,
    maxSeconds: 5,
    canTranscribe: true,
    confirmDelete: null,
    ...overrides,
  };
}

function findElements(nodes: readonly UiElement[], pred: (el: UiElement) => boolean): UiElement[] {
  const out: UiElement[] = [];
  for (const el of nodes) {
    if (pred(el)) out.push(el);
    if ('children' in el) out.push(...findElements(el.children, pred));
  }
  return out;
}

describe('recorderContent', () => {
  it('shows warning when no writable voice server is connected', () => {
    const content = recorderContent(baseModel({ targets: [], targetId: null }), fakeActions());
    expect(content.title).toBe('Voice recorder');
    const texts = findElements(content.children, (e) => e.type === 'Text');
    expect(texts.some((t) => t.type === 'Text' && t.text.includes('No writable voice server'))).toBe(true);
  });

  it('enables Save voice only when clip, valid name, and transcript exist', () => {
    const actions = fakeActions();
    const locked = recorderContent(baseModel({ hasClip: true, clipSeconds: 3.2, name: '   ' }), actions);
    const saveLocked = findElements(locked.children, (e) => e.type === 'Button' && e.label === 'Save voice')[0];
    expect(saveLocked && saveLocked.type === 'Button' && saveLocked.press).toBeUndefined();

    const ready = recorderContent(baseModel({ phase: 'recorded', hasClip: true, clipSeconds: 3.2, name: 'Karel', transcript: 'Hello.' }), actions);
    const saveReady = findElements(ready.children, (e) => e.type === 'Button' && e.label === 'Save voice')[0];
    expect(saveReady && saveReady.type === 'Button' && saveReady.press).toBeDefined();
    if (saveReady && saveReady.type === 'Button') saveReady.press?.();
    expect(actions.save).toHaveBeenCalledTimes(1);
  });

  it('shows Stop during recording and two-click delete confirmation for saved voices', () => {
    const actions = fakeActions();
    const recording = recorderContent(baseModel({ phase: 'recording', recordedSeconds: 2.1 }), actions);
    const stopBtn = findElements(recording.children, (e) => e.type === 'Button' && e.label === 'Stop')[0];
    expect(stopBtn).toBeDefined();

    const deleting = recorderContent(baseModel({ confirmDelete: 'guppi' }), actions);
    const confirmBtn = findElements(deleting.children, (e) => e.type === 'Button' && e.label === 'Yes, delete guppi')[0];
    expect(confirmBtn && confirmBtn.type === 'Button' && confirmBtn.press).toBeDefined();
    if (confirmBtn && confirmBtn.type === 'Button') confirmBtn.press?.();
    expect(actions.confirmDelete).toHaveBeenCalledWith('guppi');
  });
});
