import * as THREE from 'three';
import type { ChatMessage } from './agentChat.ts';
import { PanelStack } from '../scene/panelStack.ts';
import { ChatShareSender } from './chatShare.ts';
import { ChatWindows, FriendChatWindows, type ChatWindowView } from './chatWindow.ts';

/** The conversations' windows with made-up lines, answering to the mouse. Only for looking at; the app does not load this. */

const agent = { id: 'acp', name: 'Claude Code' };
const long =
  'I looked at the queue and found that a request sent while a turn was running was refused rather than kept. It now waits its turn, up to twenty of them, ' +
  'and each becomes a turn of its own in the order you said them. Stop ends only the turn that runs; what waits is asked next. If the agent has ended, the ' +
  'first request starts it again. I also changed the wording of a line that was not delivered so that it says why.';
let id = 0;
const line = (from: 'player' | 'agent', text: string, convo: string): ChatMessage => ({ id: ++id, at_ms: 0, from, text, agent, convo, ...(from === 'player' ? { taken_by: agent } : {}) });
const chats: Record<string, ChatMessage[]> = {
  c1: [line('player', 'Fix the message queue so nothing I say is dropped.', 'c1'), line('agent', long, 'c1'), line('player', 'Good. Now add a test for it.', 'c1'), line('agent', `${long} ${long}`, 'c1')],
  c2: [line('player', 'Build me a kitchen timer.', 'c2')],
  c3: [],
};
// With ?long: a conversation with more in it than is sent to the other player at once.
if (new URLSearchParams(location.search).has('long')) {
  chats.c1.unshift(...Array.from({ length: 120 }, (_, i) => line(i % 2 ? 'agent' : 'player', i % 2 ? `Answer number ${(i - 1) / 2 + 1}.` : `Question number ${i / 2 + 1}?`, 'c1')));
  // Ids rise in the order things were said.
  chats.c1.forEach((m, i) => (m.id = 1000 + i));
}
let front = 'c1';
/** Those that were handed to the Claude desktop app: here the button alone does it, and again takes it back. */
const onDesktop = new Set<string>();
const views = (): ChatWindowView[] => [
  { key: 'c1', title: 'Message queuing for verbal commands', mark: onDesktop.has('c1') ? 'on desktop' : '', selected: front === 'c1', chat: chats.c1, canDesktop: true, desktop: onDesktop.has('c1') },
  { key: 'c2', title: front === 'c2' ? 'Kitchen timer panel · working' : 'Kitchen timer panel', mark: 'working', selected: front === 'c2', chat: chats.c2, panel: 'changed', trace: [{ seq: 1, at_ms: 1, kind: 'thought', text: 'A timer needs a widget and a button.' }, { seq: 2, at_ms: 2, kind: 'tool', text: 'Write ui/widgets/timer.json · completed' }], canDesktop: true, desktop: onDesktop.has('c2') },
  { key: 'c3', title: 'New conversation', mark: 'asks you', selected: front === 'c3', chat: chats.c3 },
];

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(window.devicePixelRatio);
renderer.setSize(window.innerWidth, window.innerHeight);
document.body.append(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x3b4a5c);
const camera = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.05, 50);
camera.position.set(0, 1.5, 0.35);
const windows = new ChatWindows(undefined, {
  onSelect: (key) => {
    front = key;
    windows.set(views());
  },
  onDesktop: (key) => {
    if (!onDesktop.delete(key)) onDesktop.add(key);
    windows.set(views());
  },
  onCome: () => undefined,
  onPanel: () => undefined,
});
scene.add(windows.group);
windows.set(views());
for (const { key } of views()) windows.open(key, { head: new THREE.Vector3(0, 1.6, 0), forward: new THREE.Vector3(0, 0, -1) });

// With ?friend: what the other player would see of the windows that are shared, drawn above them.
const friend = new URLSearchParams(location.search).has('friend') ? new FriendChatWindows(undefined) : null;
const sender = new ChatShareSender();
if (friend) {
  scene.add(friend.group);
  friend.group.position.y = 0.66;
  camera.position.set(0, 1.9, 0.9);
}

/** What the mouse points at: the player's own windows, and the other player's view of them. */
const panels = new PanelStack(() => (friend ? [windows, friend] : [windows]));
const caster = new THREE.Raycaster();
const ray = (e: { clientX: number; clientY: number }): THREE.Ray => {
  caster.setFromCamera(new THREE.Vector2((e.clientX / window.innerWidth) * 2 - 1, 1 - (e.clientY / window.innerHeight) * 2), camera);
  return caster.ray;
};
const canvas = renderer.domElement;
canvas.addEventListener('pointermove', (e) => void panels.aim(ray(e).origin, ray(e).direction));
canvas.addEventListener('pointerdown', (e) => {
  panels.aim(ray(e).origin, ray(e).direction);
  panels.press();
});
canvas.addEventListener('pointerup', () => panels.release());
canvas.addEventListener('wheel', (e) => panels.scroll(e.deltaY));
renderer.setAnimationLoop(() => {
  windows.update();
  if (friend) {
    sender.tick(performance.now(), windows.sharedNow(), 0, 'Abe', (m) => friend.apply(m, 'Abe'));
    for (const { key, up } of friend.takeScrolls(performance.now())) windows.applyScroll(key, up);
    friend.update();
  }
  renderer.render(scene, camera);
});
