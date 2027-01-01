import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import { createFieldInput, type FieldInput } from '../persona/field.ts';
import { isControlMessage, type ControlMessage } from '../protocol/controlMessages.ts';
import { Button, Field, ownerOnly, Window, type UiContent } from '../ui/elements.ts';
import { SharedElements } from '../ui/share.ts';
import { roughMeasure } from '../ui/fonts.ts';
import { UiWindow } from '../ui/window.ts';
import { createPanelGuest } from './panelGuest.ts';

const HOST = 0;
const FRIEND = 1;

/** The owner's page with one shared panel, and the friend's page that is shown it. */
function pages() {
  let now = 0;
  const pressed: string[] = [];
  const field: FieldInput = createFieldInput({} as HTMLElement, () => now);
  let value = 'Hi';
  let active = false;
  const window = new UiWindow({ measure: roughMeasure, onClose: () => pressed.push('close') });
  const content = (): UiContent =>
    Window('Panel', [
      Button('Press', () => pressed.push('press')),
      ownerOnly(Button('Delete', () => pressed.push('delete'))),
      Field('Name', value, active, () => {
        active = true;
        field.open({
          value,
          max: 40,
          label: 'the name',
          onChange: (next) => {
            value = next;
            window.setContent(content());
          },
          onDone: () => {
            active = false;
            field.close();
            window.setContent(content());
          },
        });
        window.setContent(content());
      }, { key: 'name' }),
    ]);
  window.setContent(content());
  window.share(true);
  window.update(new THREE.Vector3());
  const shared = new SharedElements(
    () => [window],
    () => true,
    () => ({ track: {} as MediaStreamTrack, width: 100, height: 100, refresh: () => {}, dispose: () => {} }),
  );
  window.picture = () => ({ canvas: {} as HTMLCanvasElement });
  shared.update(0);
  const screen = shared.screens[0]!;

  const wire: ControlMessage[] = [];
  const screens = {
    usable: new Set<string>(),
    set: () => {},
    get: () => undefined,
  };
  const page = (peerId: number, to: () => { receive(msg: ControlMessage): boolean }) =>
    createPanelGuest({
      peerId: () => peerId,
      remoteName: () => 'Sam',
      send: (msg) => {
        expect(isControlMessage(msg)).toBe(true);
        wire.push(msg);
        to().receive(JSON.parse(JSON.stringify(msg)) as ControlMessage);
      },
      shared,
      field: () => field,
      scene: () => ({ screens, inVR: true }) as never,
      say: () => {},
      now: () => (now += 100),
    });
  const owner = page(HOST, () => friend);
  const friend = page(FRIEND, () => owner);
  friend.show([{ id: screen.id, label: 'Panel', width: 100, height: 100, placement: null, stream: null, usable: screen.usable === true }]);

  /** The friend presses what `part` names, where it is on the picture. */
  const press = (part: Parameters<UiWindow['rectOf']>[0]): void => {
    const rect = window.rectOf(part)!;
    const hit = { screen: 'remote' as const, id: screen.id, u: (rect.x + rect.w / 2) / window.size.widthPx, v: (rect.y + rect.h / 2) / window.heightPx };
    friend.button(hit, true);
    friend.button(hit, false);
  };
  return { window, shared, owner, friend, field, press, pressed, wire, value: () => value, wait: (ms: number) => (now += ms) };
}

describe('a shared panel', () => {
  let open: ReturnType<typeof pages> | null = null;
  const make = () => (open = pages());
  afterEach(() => {
    open?.window.dispose();
    open = null;
  });

  it('is pressed by the friend, but not what is its owner’s alone', () => {
    const p = make();
    p.press(0);
    p.press(1);
    p.press('close');
    expect(p.pressed).toEqual(['press', 'close']);
  });

  it('takes nothing once it is private again', () => {
    const p = make();
    p.window.share(false);
    p.press(0);
    expect(p.pressed).toEqual([]);
  });

  it('is typed and talked into, and the owner’s page has no element for it', () => {
    const p = make();
    p.press('key:name');
    expect(p.field.element()).toBeNull();
    const target = p.friend.target()!;
    expect(target.label).toBe("Sam's panel: the name");
    expect(target.insert('there')).toBe(true);
    expect(p.value()).toBe('Hi there');
    target.undo();
    expect(p.value()).toBe('Hi');
    target.clear();
    expect(p.value()).toBe('');
  });

  it('ends the friend’s field when the panel is taken back', () => {
    const p = make();
    p.press('key:name');
    const target = p.friend.target()!;
    p.window.share(false);
    p.shared.update(1000);
    p.owner.update();
    expect(p.field.guestLabel()).toBeNull();
    expect(p.friend.target()).toBeNull();
    expect(target.insert('late')).toBe(false);
    expect(p.value()).toBe('Hi');
  });

  it('drops text for a panel whose field they do not hold', () => {
    const p = make();
    p.press('key:name');
    p.owner.receive({ type: 'panel_input', peer_id: FRIEND, screen_id: 'w-ui99', input: { kind: 'insert', text: 'x' } });
    expect(p.value()).toBe('Hi');
  });
});
