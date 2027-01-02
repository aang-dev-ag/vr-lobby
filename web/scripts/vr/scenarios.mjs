/**
 * What check-vr.mjs has the virtual player do. Each scenario gets the lab (lab.mjs), and a `report` that takes
 *
 *   expect(what, ok, detail)    must hold: the run fails where it does not
 *   measure(what, value, kind)  a number to look at. `kind`: `same` holds on every computer and headset,
 *                               `estimate` rests on the model of a hand in player.js, `here` is this computer's
 *
 * They work in the room as a player does: by what is written there, never by the page's own functions, except to
 * put up what an agent would build.
 */

/** How unsteady a hand is, in degrees: assumed, not measured on anybody. */
export const HANDS = {
  steady: { tremor: 0.15, jerk: 0.3 },
  ordinary: { tremor: 0.3, jerk: 0.6 },
  shaky: { tremor: 0.6, jerk: 1.0 },
};
const WRIST = ['⠿  Pull off', 'Recentre'];
const EDITOR = ['Menu editor', 'Done'];
const SETTINGS = ['Settings', 'Your microphone'];
const percent = (share) => `${Math.round(share * 100)}%`;
const deg = (v) => `${v.toFixed(2)}°`;
const ms = (v) => `${v < 10 ? v.toFixed(1) : Math.round(v)} ms`;

/** Turns the wrist, and looks at the menu on it. */
const openWrist = (page) =>
  page.evaluate(async () => {
    const P = window.__player;
    P.look(P.toWorld([window.__xr.head.p[0] - 0.16, 1.45, window.__xr.head.p[2] - 0.36]));
    await P.raiseWrist();
  });

/** Pulls the menu off the wrist, leaves it at `to` from the seat, and opens the editor from its ring. */
async function openEditor(page, to = [-0.1, 1.75, -0.75]) {
  await openWrist(page);
  return page.evaluate(
    async ([WRIST, EDITOR, to]) => {
      const P = window.__player;
      const grip = P.find(WRIST, '⠿  Pull off');
      await P.drag('right', grip, P.toWorld(to));
      P.rest('left');
      P.rest('right');
      await P.frames(6);
      const off = ['Waiting for your friend  ›', 'Recentre'];
      const menu = P.panel(...off);
      if (!menu) return { failed: 'the menu did not come off the wrist' };
      P.look(menu.middle);
      await P.frames(4);
      // Pointing at it brings up its ring, a hand's breadth over its top.
      P.point('right', () => menu.middle);
      await P.frames(8);
      await P.press('right', P.add(menu.middle, [0, menu.h / 2 + 0.14, 0]));
      await P.frames(6);
      const own = P.find(['Menu on your wrist'], 'My menu 1');
      if (!own) return { failed: 'the ring of the pulled-off menu did not open its options' };
      // The pencil has no words: it is at the right of the menu's name.
      const pencil = P.find(['Menu on your wrist'], 'My menu 1', { dx: 285 });
      P.look(pencil);
      await P.press('right', pencil);
      for (let i = 0; i < 60 && !P.panel(...EDITOR); i++) await P.frames(1);
      await P.frames(6);
      P.rest('right');
      await P.frames(2);
      const editor = P.panel(...EDITOR);
      return editor ? { editor, covered: P.covered(...EDITOR) } : { failed: 'the pencil did not open the editor' };
    },
    [WRIST, EDITOR, to],
  );
}

async function menuEditor(lab, report) {
  const context = await lab.browserContext();
  const page = await lab.open(context);
  const opened = await openEditor(page);
  report.expect('the menu comes off the wrist, and its ring and pencil open the editor', !opened.failed, opened.failed);
  if (opened.failed) return context.close();
  const { editor, covered } = opened;
  report.expect('nothing in the room hides more than 2% of the editor', covered <= 0.02, `hidden: ${percent(covered)}`);
  report.expect('the editor opens within 65° of where the player looks', editor.offGazeDeg <= 65, deg(editor.offGazeDeg));
  report.measure('distance of the editor', `${editor.dist.toFixed(2)} m`, 'same');
  report.measure('turn of the head to look at it', deg(editor.offGazeDeg), 'same');
  report.measure('smallest letters on it', deg(editor.smallestTextDeg), 'same');

  const tries = await page.evaluate(
    async ([EDITOR, HANDS, each]) => {
      const P = window.__player;
      P.look(P.panel(...EDITOR).middle);
      const BACK = '‹ Back to the list';
      const NAMES = ['PC mouse', 'Hear personas', 'Other volumes'];
      const dots = (name) => P.find(EDITOR, name, { edge: true, dx: -48, dy: 17 });
      const calm = async (at) => {
        P.steadiness({ tremor: 0, jerk: 0 });
        await P.press('right', at);
        await P.frames(3);
      };
      const out = {};
      for (const [hand, how] of Object.entries(HANDS)) {
        P.seed(7);
        const got = { right: 0, nothing: 0, other: 0 };
        for (let i = 0; i < each; i++) {
          const name = NAMES[i % NAMES.length];
          P.steadiness(how);
          await P.press('right', dots(name));
          await P.frames(3);
          const texts = P.textsOf(...EDITOR);
          if (!texts.includes(BACK)) got.nothing++;
          else if (texts.filter((t) => t === name).length > 1) got.right++;
          else got.other++;
          if (texts.includes(BACK)) await calm(P.find(EDITOR, BACK));
          // What a slip of the hand moved is put back.
          const moved = P.textsOf(...EDITOR).some((t) => t === 'Moved' || t.startsWith('Taken off') || t.startsWith('Added'));
          if (moved) await calm(P.find(EDITOR, 'Undo'));
        }
        out[hand] = got;
      }
      return out;
    },
    [EDITOR, HANDS, report.tries],
  );
  for (const [hand, { right, nothing, other }] of Object.entries(tries)) {
    report.measure(`dots hit at the first try, ${hand} hand`, `${right} of ${right + nothing + other}${other ? `, ${other} on something else` : ''}`, 'estimate');
  }
  report.expect('a steady hand hits the dots every time', tries.steady.right === report.tries, JSON.stringify(tries.steady));

  const drag = await page.evaluate(
    async ([EDITOR, how]) => {
      const P = window.__player;
      P.seed(3);
      const place = (name) => P.textsOf(...EDITOR).indexOf(name);
      const before = place('Hear personas') - place('PC mouse');
      P.steadiness(how);
      await P.drag('right', P.find(EDITOR, 'Hear personas', { edge: true, dx: -48, dy: 17 }), P.find(EDITOR, 'PC mouse', { edge: true, dx: -10, dy: 17 }));
      await P.frames(4);
      P.steadiness({ tremor: 0, jerk: 0 });
      P.rest('right');
      return { before, after: place('Hear personas') - place('PC mouse') };
    },
    [EDITOR, HANDS.ordinary],
  );
  report.expect('a thing dragged by its dots goes where it is let go', drag.before > 0 && drag.after < 0, JSON.stringify(drag));

  const subs = await page.evaluate(
    async ([EDITOR, how]) => {
      const P = window.__player;
      P.seed(5);
      P.steadiness(how);
      const press = async (name, at) => {
        await P.press('right', P.find(EDITOR, name, at));
        await P.frames(4);
      };
      await press('+ Sub tab');
      const made = P.textsOf(...EDITOR);
      await press('Sub 1');
      const back = P.textsOf(...EDITOR);
      P.steadiness({ tremor: 0, jerk: 0 });
      P.rest('right');
      return { made: made.includes('Sub 1') && made.includes('Sub 2') && !made.includes('Hear personas'), back: back.includes('Hear personas') };
    },
    [EDITOR, HANDS.ordinary],
  );
  report.expect('a tab gets sub tabs, and what was on it is on the first', subs.made && subs.back, JSON.stringify(subs));
  await context.close();
}

/** The menu is left low over the game table, which must not take the pointer from it. */
async function overTable(lab, report) {
  const context = await lab.browserContext();
  const opened = await openEditor(await lab.open(context), [0.12, 1.45, -0.75]);
  report.expect('a menu left low over the game table shows its ring and opens the editor', !opened.failed, opened.failed);
  await context.close();
}

/** The sound of the PC from the ring over a shared window: picked from the browser's list, called off, and stopped. */
async function screenSound(lab, report) {
  const context = await lab.browserContext();
  await context.addInitScript(() => {
    // A window to share, and then what the player picks in the browser's list, which a test cannot click in.
    window.__picks = [];
    window.__pick = 'window';
    navigator.mediaDevices.getDisplayMedia = async (options) => {
      window.__picks.push({ surface: options.video.displaySurface, sound: options.audio !== false });
      if (window.__pick === 'nothing') throw new DOMException('Permission denied by user', 'NotAllowedError');
      const canvas = Object.assign(document.createElement('canvas'), { width: 1280, height: 720 });
      const ctx = canvas.getContext('2d');
      setInterval(() => ((ctx.fillStyle = '#2b5f8a'), ctx.fillRect(0, 0, 1280, 720)), 200);
      const stream = canvas.captureStream(5);
      if (window.__pick === 'sound') stream.addTrack(new AudioContext().createMediaStreamDestination().stream.getAudioTracks()[0]);
      return stream;
    };
  });
  const page = await lab.open(context);
  const seen = await page.evaluate(async () => {
    const P = window.__player;
    const MENU = ['Share sound', 'Pick a window or tab…'];
    document.getElementById('btn-share').click();
    let middle = null;
    for (let i = 0; i < 90 && !middle; i++) {
      await P.frames(1);
      middle = window.__vrLobbyDiag().screenPositions.local;
    }
    if (!middle) return { failed: 'the window did not come into the room' };
    P.look(middle);
    await P.frames(4);
    P.point('right', () => middle);
    await P.frames(8);
    // Its ring stands a hand's breadth over its top, and the screen is as high as its place says.
    const ring = (h) => P.add(middle, [0, h / 2 + 0.14, 0]);
    for (let h = 0.5; h < 2.6 && !P.panel(...MENU); h += 0.05) {
      P.point('right', () => middle);
      await P.frames(3);
      await P.press('right', ring(h));
      await P.frames(4);
    }
    if (!P.panel(...MENU)) return { failed: 'its ring did not open a menu with the sound in it' };
    const press = async (text) => {
      await P.press('right', P.find(MENU, text));
      await P.frames(8);
      return P.textsOf(...MENU);
    };
    const menu = P.textsOf(...MENU);
    window.__pick = 'nothing';
    const off = await press('Share sound');
    window.__pick = 'sound';
    const on = await press('Pick a window or tab…');
    const stopped = await press('Share sound');
    return { menu, off, on, stopped, picks: window.__picks };
  });
  report.expect('the ring of a shared window has the sound under who sees it', !seen.failed, seen.failed);
  if (!seen.failed) {
    const { menu, off, on, stopped, picks } = seen;
    report.expect('the sound comes before everything else the menu has', menu.indexOf('Share sound') < menu.indexOf('Tilt ▲'), menu.join(' | '));
    report.expect('turning it on opens the list of windows and tabs, with sound', picks[1]?.surface === 'window' && picks[1].sound, JSON.stringify(picks));
    report.expect('a list that is closed leaves it off, and the menu says so', off.includes('Nothing was picked'), off.join(' | '));
    report.expect('what is picked is heard by the friend', on.includes('They hear your PC'), on.join(' | '));
    report.expect('pressed again, it stops without asking', stopped.includes('Only you hear it') && picks.length === 3, stopped.join(' | '));
  }
  await context.close();
}

/** A bare hand pinches the tabs of the editor's list, which are as small as buttons get here. */
async function pinches(lab, report) {
  const context = await lab.browserContext();
  const page = await lab.open(context);
  const opened = await openEditor(page);
  if (opened.failed) {
    report.expect('the editor opens', false, opened.failed);
    return context.close();
  }
  const tries = await page.evaluate(
    async ([EDITOR, HANDS, each]) => {
      const P = window.__player;
      P.look(P.panel(...EDITOR).middle);
      P.bare(true);
      // Only names that no tab of the menu beside the list has: found by its name, that one would be pressed.
      const TABS = ['Sound', 'Screens', 'Moving', 'Graphics', 'Assets'];
      // Held with the thumb up, as the quick keys do not open then (they have a scenario of their own).
      const how = { roll: 90 };
      const page_ = () => P.textsOf(...EDITOR).join('|');
      const looks = {};
      for (const tab of TABS) {
        await P.press('right', P.find(EDITOR, tab), how);
        await P.frames(3);
        looks[tab] = page_();
      }
      const out = { distinct: new Set(Object.values(looks)).size === TABS.length };
      for (const [hand, steadiness] of Object.entries(HANDS)) {
        P.seed(11);
        let right = 0;
        for (let i = 0; i < each; i++) {
          const tab = TABS[(i * 2) % TABS.length];
          P.steadiness(steadiness);
          await P.press('right', P.find(EDITOR, tab), how);
          await P.frames(3);
          if (page_() === looks[tab]) right++;
        }
        out[hand] = right;
      }
      return out;
    },
    [EDITOR, HANDS, report.tries],
  );
  report.expect('each tab of the list shows a list of its own', tries.distinct);
  report.expect('a steady pinch presses the tab it meant every time', tries.steady === report.tries, `${tries.steady} of ${report.tries}`);
  for (const hand of Object.keys(HANDS)) report.measure(`pinches that pressed the tab they meant, ${hand} hand`, `${tries[hand]} of ${report.tries}`, 'estimate');
  await context.close();
}

/** Points about the room with each kind of hand, and looks whether the menus of the wrists come up unasked. */
async function quickKeys(lab, report) {
  const context = await lab.browserContext();
  const page = await lab.open(context);
  const found = await page.evaluate(async () => {
    const P = window.__player;
    P.look(P.toWorld([0, 1.5, -1]));
    const out = {};
    for (const bare of [false, true]) {
      P.bare(bare);
      await P.frames(3);
      for (const roll of bare ? [0, 30, 60, 90] : [-30, 0, 30]) {
        let open = 0;
        let all = 0;
        for (const [reach, low] of [[0.25, 0.3], [0.35, 0.2], [0.45, 0.1], [0.5, 0]]) {
          for (const target of [[-0.3, 1.2, -1], [0.1, 1.45, -1], [0.4, 1.7, -1]]) {
            P.rest('right');
            await P.frames(2);
            P.point('right', () => P.toWorld(target), { reach, low, roll });
            // Longer than the menu waits before it opens.
            const until = performance.now() + 260;
            while (performance.now() < until) await P.frames(1);
            all++;
            if (P.panel('Quick keys')) open++;
          }
        }
        (out[bare ? 'bare' : 'controller'] ??= {})[roll] = open / all;
      }
    }
    return out;
  });
  report.expect('pointing with a controller never opens the quick keys', Object.values(found.controller).every((v) => v === 0), JSON.stringify(found.controller));
  for (const [roll, share] of Object.entries(found.bare)) report.measure(`quick keys open while a bare hand points, ${roll === '0' ? 'palm down' : roll === '90' ? 'thumb up' : `turned ${roll}°`}`, percent(share), 'estimate');
  await context.close();
}

async function settingsCorner(lab, report) {
  const context = await lab.browserContext();
  const page = await lab.open(context);
  await openWrist(page);
  const got = await page.evaluate(
    async ([WRIST, SETTINGS]) => {
      const P = window.__player;
      await P.press('right', P.find(WRIST, 'Settings'));
      await P.frames(4);
      await P.press('right', P.find(WRIST, 'Sound'));
      for (let i = 0; i < 90 && !P.panel(...SETTINGS); i++) await P.frames(1);
      P.rest('left');
      P.rest('right');
      const before = P.panel(...SETTINGS);
      if (!before) return null;
      P.look(before.middle);
      await P.frames(20);
      P.record();
      await P.frames(40);
      const still = P.recorded();
      const corner = P.corner(...SETTINGS);
      P.record();
      await P.drag('right', corner, P.add(P.midpoint(before.middle, corner, 1.5), [0, 0.1, 0]), { steps: 40 });
      const pulling = P.recorded();
      P.rest('right');
      await P.frames(4);
      const after = P.panel(...SETTINGS);
      return { before, after, still, pulling };
    },
    [WRIST, SETTINGS],
  );
  report.expect('Sound, among the settings on the wrist, opens the window there', got !== null);
  if (got) {
    const letter = ({ h, canvas }) => h / canvas[1];
    report.expect('its corner makes it wider', got.after.w > got.before.w * 1.1, `${got.before.w.toFixed(2)} m to ${got.after.w.toFixed(2)} m`);
    report.expect('the letters keep their size', Math.abs(letter(got.after) / letter(got.before) - 1) < 0.01);
    report.measure('smallest letters in the window', deg(got.before.smallestTextDeg), 'same');
    report.measure('page work in a frame, standing still', `${ms(got.still.work.median)}, at worst ${ms(got.still.work.worst)}`, 'here');
    report.measure('page work in a frame, pulling the corner', `${ms(got.pulling.work.median)}, at worst ${ms(got.pulling.work.worst)}`, 'here');
  }
  await context.close();
}

/** A game's board of HTML that ticks, pulled wider by its corner: laid out anew, not zoomed, and as it was left after a reload. */
async function htmlCorner(lab, report) {
  const context = await lab.browserContext();
  const page = await lab.open(context);
  const BOARD = ['HTML board'];
  const script = `
    const show = (n) => world.window.show('html-board', 'root = Window("HTML board", [a])\\na = Html("<h1>Tick ' + n + '</h1><p>${'Words that wrap. '.repeat(20)}</p>")');
    let n = 0;
    show(n);
    let waited = 0;
    world.on('tick', (e) => { if ((waited += e.dt) > 1) { waited = 0; show(++n); } });`;
  const got = await page.evaluate(
    async ([BOARD, script]) => {
      const P = window.__player;
      await window.__vrLobbyDiag().roomCheck.games.agentRules.load({ name: 'html-board', script });
      for (let i = 0; i < 200 && !P.panel(...BOARD); i++) await P.frames(1);
      const opened = P.panel(...BOARD);
      if (!opened) return null;
      P.look(opened.middle);
      await P.frames(40);
      const before = P.panel(...BOARD);
      const corner = P.corner(...BOARD);
      P.record();
      await P.drag('right', corner, P.add(P.midpoint(before.middle, corner, 1.5), [0, 0.05, 0]), { steps: 40 });
      const pulling = P.recorded();
      P.rest('right');
      await P.frames(60);
      return { before, pulling, after: P.panel(...BOARD) };
    },
    [BOARD, script],
  );
  report.expect('the board opens', got !== null);
  if (got) {
    const metresPerPx = ({ h, canvas }) => h / canvas[1];
    report.expect('its corner makes it wider', got.after.w > got.before.w * 1.1, `${got.before.w.toFixed(2)} m to ${got.after.w.toFixed(2)} m`);
    report.expect('the letters keep their size', Math.abs(metresPerPx(got.after) / metresPerPx(got.before) - 1) < 0.01);
    report.measure('page work in a frame, pulling the corner', `${ms(got.pulling.work.median)}, at worst ${ms(got.pulling.work.worst)}`, 'here');
    await lab.reload(page);
    const back = await page.evaluate(async (BOARD) => {
      const P = window.__player;
      for (let i = 0; i < 300 && !P.panel(...BOARD); i++) await P.frames(1);
      await P.frames(40);
      return P.panel(...BOARD);
    }, BOARD);
    report.expect('after a reload it is as large as it was left', back !== null && Math.abs(back.w - got.after.w) < 0.01 && Math.abs(back.h - got.after.h) < 0.01, back ? `${back.w.toFixed(2)} by ${back.h.toFixed(2)} m, was ${got.after.w.toFixed(2)} by ${got.after.h.toFixed(2)} m` : 'it is not there');
  }
  await context.close();
}

/** A portal as an agent builds one, and `things` other things in the room. */
function buildPortal({ things, to }) {
  const store = window.__vrLobbyDiag().worldStore;
  const pos = window.__player.toWorld([-1.2, 0, 1.2]);
  pos[1] = 1.05;
  const rot = [Math.SQRT1_2, 0, 0, Math.SQRT1_2];
  const tags = ['portal', `to-${to}`];
  store.spawn({ id: 'ring', pos, rot, shape: { kind: 'torus', size: [0.8, 0.05] }, material: { color: '#7dd3fc' }, tags });
  store.spawn({ id: 'disc', pos, rot, shape: { kind: 'cylinder', size: [0.75, 0.01] }, material: { color: '#7dd3fc', opacity: 0.3 }, label: { text: to, size: 0.12 }, tags });
  const kinds = [['box', [0.1, 0.1, 0.1]], ['sphere', [0.06]], ['cylinder', [0.05, 0.1]]];
  for (let i = 0; i < things; i++) {
    const [kind, size] = kinds[i % 3];
    store.spawn({ id: `thing-${i}`, pos: [-2 + (i % 12) * 0.35, 0.1 + Math.floor(i / 36) * 0.3, -2 - (Math.floor(i / 12) % 3) * 0.4], shape: { kind, size }, material: { color: '#8b5a2b' }, ...(i % 2 ? { body: { type: 'dynamic', mass: 0.2 } } : {}) });
  }
  return pos;
}

/** Walks through the portal at `at`, then on out of it. Gives the frames of the walk and what it took to be there. */
async function walkThrough({ at, room }) {
  const P = window.__player;
  const where = () => window.__vrLobbyDiag().roomCheck.rooms.current();
  P.look(at);
  await P.frames(20);
  P.record();
  await P.frames(30);
  const still = P.recorded();
  P.record();
  let crossed = 0;
  let there = 0;
  const watch = () => {
    const eye = P.eye();
    if (!crossed && Math.hypot(eye[0] - at[0], eye[2] - at[2]) < 0.45) crossed = performance.now();
    if (!there && where() === room) there = performance.now();
  };
  P.each.push(watch);
  await P.walk(at);
  for (let i = 0; i < 200 && !there; i++) await P.frames(1);
  await P.frames(20);
  P.each.splice(P.each.indexOf(watch), 1);
  const going = P.recorded();
  await P.walk(P.add(at, [1.2, 0, 0.6]));
  await P.frames(5);
  return { there: where(), took: there ? there - crossed : null, still, going };
}

async function portal(lab, report) {
  for (const things of [0, 120]) {
    const context = await lab.browserContext();
    const page = await lab.open(context);
    const at = await page.evaluate(buildPortal, { things, to: 'arcade' });
    await page.evaluate(() => window.__player.frames(30));
    const label = things ? `a room of ${things} things` : 'an empty room';
    const out = await page.evaluate(walkThrough, { at, room: 'arcade' });
    const back = await page.evaluate(walkThrough, { at, room: 'lobby' });
    report.expect(`walking through the ring changes the room and back again (${label})`, out.there === 'arcade' && back.there === 'lobby', `${out.there}, ${back.there}`);
    const freeze = ({ going, still }) => `${ms(Math.max(0, going.gap.worst - still.gap.median))} longer than a usual frame, page work ${ms(going.work.worst)}`;
    report.measure(`longest freeze going out of ${label}, the first time`, freeze(out), 'here');
    report.measure(`longest freeze coming back to ${label}`, freeze(back), 'here');
    report.measure(`from stepping in to being in the other room (${label})`, `${ms(out.took ?? NaN)}, back ${ms(back.took ?? NaN)}`, 'here');
    await context.close();
  }
}

/** Two players: one walks through, the friend's page goes along. */
async function portalTogether(lab, report) {
  const context = await lab.browserContext();
  const query = (role) => `&transport=local&room=vr${Date.now().toString(36)}&role=${role}`;
  const shared = query('host');
  const host = await lab.open(context, { query: shared });
  const guest = await lab.open(context, { query: shared.replace('role=host', 'role=guest'), vr: false });
  await guest.waitForFunction(() => window.__vrLobbyDiag().peerState === 'connected', null, { timeout: 30_000 });
  const at = await host.evaluate(buildPortal, { things: 40, to: 'arcade' });
  await guest.waitForFunction(() => window.__vrLobbyDiag().worldStore.size >= 42, null, { timeout: 20_000 });
  const arrival = guest.evaluate(
    () =>
      new Promise((done) => {
        let there = 0;
        const look = () => {
          if (!there && window.__vrLobbyDiag().roomCheck.rooms.current() === 'arcade') there = Date.now();
          if (there && Date.now() - there > 800) done(there);
          else requestAnimationFrame(look);
        };
        look();
        setTimeout(() => done(0), 25_000);
      }),
  );
  await host.bringToFront();
  const out = await host.evaluate(walkThrough, { at, room: 'arcade' });
  const hostThere = await host.evaluate(() => window.__vrLobbyDiag().roomCheck.rooms.current());
  await guest.bringToFront();
  const friend = await arrival;
  report.expect('both players are in the other room', hostThere === 'arcade' && friend > 0, `${hostThere}, friend ${friend ? 'there' : 'not there'}`);
  report.measure('longest freeze for the one who walks', `${ms(Math.max(0, out.going.gap.worst - out.still.gap.median))} longer than a usual frame`, 'here');
  await context.close();
}

/** The player's own menu, a panel pulled off and moved, and a window a game put up: all where they were, after a reload. */
async function reload(lab, report) {
  const context = await lab.browserContext();
  const page = await lab.open(context);
  const opened = await openEditor(page);
  report.expect('the editor opens', !opened.failed, opened.failed);
  const before = await page.evaluate(
    async ([EDITOR]) => {
      const P = window.__player;
      P.look(P.panel(...EDITOR).middle);
      await P.drag('right', P.find(EDITOR, 'Hear personas', { edge: true, dx: -48, dy: 17 }), P.find(EDITOR, 'PC mouse', { edge: true, dx: -10, dy: 17 }));
      await P.press('right', P.find(EDITOR, 'Done'));
      P.rest('right');
      const script = `world.on('start', () => world.window.show('board', 'root = Window("Score board", [a])\\\\na = Text("Red 3, blue 2")'));`;
      await window.__vrLobbyDiag().roomCheck.games.agentRules.load({ name: 'board', script });
      for (let i = 0; i < 90 && !P.panel('Score board'); i++) await P.frames(1);
      const board = P.panel('Score board');
      if (!board) return { failed: 'the window of the game did not come up' };
      // Carried to a side by the grip, as a player would.
      P.look(board.middle);
      const from = P.find(['Score board'], 'Score board');
      await P.drag('right', from, P.add(from, [-0.3, 0.25, 0.1]), { grip: true });
      P.rest('right');
      await new Promise((done) => setTimeout(done, 1500));
      const off = ['Waiting for your friend  ›', 'Recentre'];
      return { opened: board.middle, board: P.panel('Score board')?.middle, menu: P.panel(...off)?.middle, order: P.textsOf(...off) };
    },
    [EDITOR],
  );
  if (before.failed) {
    report.expect('a game puts up a window', false, before.failed);
    return context.close();
  }
  await lab.reload(page);
  const after = await page.evaluate(async () => {
    const P = window.__player;
    for (let i = 0; i < 200 && !P.panel('Score board'); i++) await P.frames(1);
    await P.frames(10);
    const off = ['Waiting for your friend  ›', 'Recentre'];
    return { board: P.panel('Score board')?.middle, menu: P.panel(...off)?.middle, order: P.textsOf(...off) };
  });
  const apart = (a, b) => (a && b ? Math.hypot(...a.map((v, i) => v - b[i])) : Infinity);
  const first = (texts) => texts.indexOf('Hear personas') < texts.indexOf('PC mouse') && texts.includes('Hear personas');
  report.expect('the window could be carried', apart(before.opened, before.board) > 0.15, `${apart(before.opened, before.board).toFixed(2)} m`);
  report.expect('the edited menu is as it was left', first(before.order) && first(after.order));
  report.expect('the pulled-off menu stands where it stood', apart(before.menu, after.menu) < 0.01, `${apart(before.menu, after.menu).toFixed(3)} m away`);
  report.expect("the game's window stands where it was put", apart(before.board, after.board) < 0.01, `${apart(before.board, after.board).toFixed(3)} m away`);
  await context.close();
}

/** `timed`: it measures time, so nothing may run beside it. */
export const SCENARIOS = {
  editor: { title: 'Menu editor and its dots', run: menuEditor },
  table: { title: 'Menu over the game table', run: overTable },
  'screen-sound': { title: 'Sound of a shared window', run: screenSound },
  pinches: { title: 'Pinches', run: pinches },
  'quick-keys': { title: 'Quick keys while pointing', run: quickKeys },
  settings: { title: 'Settings and its corner', run: settingsCorner, timed: true },
  html: { title: 'HTML panel and its corner', run: htmlCorner, timed: true },
  portal: { title: 'Portal', run: portal, timed: true },
  together: { title: 'Portal with a friend', run: portalTogether, timed: true },
  reload: { title: 'After a reload', run: reload },
};
