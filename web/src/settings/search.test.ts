import { describe, expect, it } from 'vitest';
import { defaultDisplaySettings } from '../scene/displaySettings.ts';
import type { AgentLink } from '../agents/agentLink.ts';
import { DEFAULT_COMFORT } from '../xr/comfort.ts';
import { DEFAULT_MENU, isPart } from './menuDocument.ts';
import { named } from './menuLayout.ts';
import { GROUPS, inMenuOrder, SECTIONS, sectionWords, type Setting } from './registry.ts';
import { createPageSettings, type PageAccess } from './pageSettings.ts';
import { plain, queryWords, searchSettings, type Searched } from './search.ts';

/** A page with a little of everything: two screens, a saved game, a persona in front. */
function settings(): Setting[] {
  // A control of the page, as far as the map reads one.
  const button = (): HTMLElement => ({ disabled: false, value: '', click: () => {} }) as unknown as HTMLElement;
  const link = {
    state: 'connected',
    bridgeConfig: {
      facts: [{ label: 'Programs', value: 'claude' }],
      settings: [
        { key: 'permissions', label: 'Permissions', value: 'default', options: [{ value: 'default', name: 'Manual: asks every time' }, { value: 'auto', name: 'Auto: decides routine things itself, asks about the rest' }] },
        { key: 'video.quality', label: 'Screen quality', value: 'medium', options: [{ value: 'low', name: '720p, 30 fps' }, { value: 'medium', name: '1080p, 60 fps' }] },
        { key: 'video.sound', label: 'Screen sound', value: 'off', options: [{ value: 'on', name: 'On: this PC’s screen' }, { value: 'off', name: 'Off' }] },
        { key: 'stt', label: 'Speech to text', value: 'off', options: [{ value: 'off', name: 'Off' }] },
        { key: 'remote.mac', label: 'Bridge: mac', value: 'off', options: [{ value: 'on', name: 'On' }, { value: 'off', name: 'Off' }] },
      ],
    },
    hostedAgent: { model: { current: 'a', options: [{ value: 'a', name: 'Opus' }] }, effort: { current: 'high', options: [{ value: 'high', name: 'High' }] } },
    speechPrefs: { get: () => ({ stt: {}, tts: {} }), setWord: () => {} },
  } as unknown as AgentLink;
  const page = {
    el: button,
    comfort: { settings: DEFAULT_COMFORT, choose: () => {} },
    display: { settings: defaultDisplaySettings('full'), preset: () => 'quality', set: () => {}, reset: () => {} },
    background: () => 'void',
    thumbnails: new Map(),
    setBackground: () => {},
    ideas: () => () => {},
    inVR: () => true,
    gameTable: () => true,
    shelf: () => false,
    loadGames: () => {},
    shelfText: () => ({ gamesLabel: 'Read', gamesStatus: '' }),
    savedGames: () => [{ name: 'golf', title: 'Mini golf', running: false, in: 'games' }],
    assetFolders: () => ['games', 'art', 'experiments'],
    fileSavedGame: () => {},
    addAssetFolder: () => {},
    lookForGames: () => {},
    toggleSavedGame: () => {},
    deleteSavedGame: () => {},
    micOn: () => true,
    flipMic: () => {},
    voices: { on: true, set: () => {} },
    movables: () => [{ key: 'friend-screen:c1', title: 'Friend’s screen', options: () => [{ kind: 'slider', id: 'sound-volume', value: 1, set: () => {} }] }],
    restartSound: () => {},
    forwarded: { menu: () => ({ status: '', sources: [{ id: 'd1', label: 'Desktop 1', state: 'off' }], mouse: false, mouseStatus: '' }), toggleMouse: () => {}, toggleSource: () => {} },
    screens: { all: [{ id: 's1', label: 'Desktop 1' }], prefs: () => ({ shared: true }) },
    screenControls: { control: () => {} },
    sharing: { screen: { on: () => false, line: () => 'Nobody sees it', set: () => {} }, sound: { on: () => false, line: () => 'Only you hear it', set: () => {} } },
    link: () => link,
    on: () => true,
    talkPick: () => 'puppet',
    setTalkPick: () => {},
    personas: { assistant: () => ({ running: true }), callAssistant: () => {} },
    openVoiceRecorder: () => {},
    paired: () => true,
    helper: { menuText: () => ({ helperLabel: 'Update helper', helperStatus: 'Up to date' }), update: () => Promise.resolve() },
  } as unknown as PageAccess;
  return createPageSettings(page, () => {}).list();
}

const searched = (list: readonly Setting[]): Array<Searched & { setting: Setting }> =>
  inMenuOrder(list)
    .filter((s) => !s.hidden)
    .map((setting) => ({ setting, key: setting.key, label: setting.label, help: setting.help, group: setting.group, section: sectionWords(setting.section), keywords: setting.keywords, options: setting.kind === 'choice' ? setting.options().map((o) => o.name) : undefined }));

describe('the config map as the menu shows it', () => {
  const list = settings();

  it('names every setting so that it stands alone, in a group its tab knows', () => {
    const labels = new Map<string, string>();
    for (const s of list) {
      expect(GROUPS[s.section], `${s.key}: ${s.section}`).toBeDefined();
      if (s.hidden) continue;
      // On a service's page the groups are that page's own.
      if (!s.service) expect(GROUPS[s.section], `${s.key} is in the group “${s.group}”`).toContain(s.group);
      expect(labels.get(s.label), `“${s.label}” names both ${labels.get(s.label)} and ${s.key}`).toBeUndefined();
      labels.set(s.label, s.key);
      expect(s.label.split(' ').length, s.label).toBeLessThanOrEqual(7);
    }
  });

  it('has every setting that the room’s own menu names', () => {
    const uses = [...DEFAULT_MENU.tabs.flatMap((t) => t.items), ...DEFAULT_MENU.dock].map((i) => i.use).filter((use) => !isPart(use));
    for (const use of uses) expect(named(list, use), use).not.toHaveLength(0);
  });

  it('has a tab for every section, each a single word', () => {
    expect(SECTIONS.map((s) => s.label)).toEqual(['Sound', 'Screens', 'Personas', 'Assets', 'Moving', 'Graphics', 'Room', 'Setup', 'Network']);
    for (const { id } of SECTIONS) expect(list.some((s) => s.section === id && !s.hidden), id).toBe(true);
  });
});

describe('searching for a setting', () => {
  const all = searched(settings());
  const first = (query: string): string | undefined => searchSettings(all, query)[0]?.key;

  it('takes what was dictated: capitals, a full stop, and the words around what is meant', () => {
    expect(plain('Snap turning.')).toBe('snap turning');
    expect(queryWords('Please turn the vignette off.')).toEqual({ needed: ['vignette'], soft: ['turn', 'off'] });
    expect(first('Snap turning.')).toBe('comfort.turning');
    expect(first('turn the vignette off')).toBe('comfort.vignette');
    expect(searchSettings(all, '')).toEqual([]);
    expect(searchSettings(all, 'the my please')).toEqual([]);
  });

  it('finds a setting while its name is still being typed', () => {
    expect(first('vig')).toBe('comfort.vignette');
    expect(first('recen')).toBe('comfort.recentre');
  });

  it.each([
    // By their names.
    ['game table', 'room.game_table'],
    ['menu arrangement', 'menu.profile'],
    ['I want my settings in one place', 'layout.wrist'],
    ['wrist menu layout', 'menu.profile'],
    ['open the menu editor', 'menu.edit'],
    ['recentre', 'comfort.recentre'],
    ['screen sound', 'screens.sound'],
    ['graphics quality', 'display.preset'],
    ['your name', 'profile.name'],
    // By other words for them, and as a player would put it.
    ['recenter', 'comfort.recentre'],
    ['recalibrate', 'comfort.recentre'],
    ['my friend is too quiet', 'sound.friend_volume'],
    ['I can’t hear my friend', 'sound.friend_volume'],
    ['mute me', 'sound.microphone'],
    ['my friend can’t hear me', 'sound.microphone'],
    ['stop the AI talking', 'sound.persona_voices'],
    ['there’s no sound from the movie', 'screens.sound'],
    ['show my desktop', 'screens.show.d1'],
    ['share my screen', 'screens.share'],
    ['stop sharing my screen', 'screens.share'],
    ['share my sound', 'sound.share'],
    ['their PC is too loud', 'sound.friend_pc_volume'],
    ['hide my screen from my friend', 'screens.shared.s1'],
    ['use my computer from in here', 'screens.mouse_control'],
    ['mouse', 'screens.mouse_control'],
    ['turn off the AI', 'agents.on'],
    ['the AI keeps asking me for permission', 'agents.permissions'],
    ['permissions', 'agents.permissions'],
    ['the wrong AI answers me', 'agents.talk_to'],
    ['make the AI smarter', 'agents.model'],
    ['make it think harder', 'agents.effort'],
    ['new persona', 'agents.manage'],
    ['change the AI’s voice', 'agents.manage'],
    ['record voice', 'agents.record_voice'],
    ['my Steam games aren’t showing up', 'games.load'],
    ['start mini golf', 'games.saved.golf'],
    ['I feel sick', 'comfort.vignette'],
    ['motion sickness', 'comfort.vignette'],
    ['teleport', 'comfort.walking'],
    ['walk faster', 'comfort.walking_speed'],
    ['left handed', 'comfort.walking_stick'],
    ['I’m too low', 'comfort.height_cm'],
    ['my friend is standing too close', 'comfort.personal_space'],
    ['jagged edges', 'display.anti_aliasing'],
    ['anti-aliasing', 'display.anti_aliasing'],
    ['everything looks blurry', 'display.preset'],
    ['change the background', 'room.background'],
    ['change my name', 'profile.name'],
    ['make my friend look like a real person', 'avatar.head'],
    ['lip sync', 'avatar.neural_face'],
    ['free up disk space from the face model', 'avatar.forget_model'],
    ['invite my friend', 'room.invite'],
    ['how do I get out of VR', 'room.leave_vr'],
    ['connect my PC', 'pc.pairing'],
    ['install the helper', 'pc.helper_update'],
    ['it keeps getting my words wrong', 'speech.stt.language'],
    ['what language do I speak', 'speech.stt.language'],
    ['no sound', 'sound.restart'],
    ['send speed to my friend', 'network.send_rate'],
    ['upload cap', 'network.send_rate'],
  ])('“%s” finds %s', (query, key) => {
    expect(first(query)).toBe(key);
  });

  it('gives the settings of one kind together', () => {
    // How sharp a screen is: your friend's, your own PC's, and what you send.
    expect(searchSettings(all, 'the screen is blurry').slice(0, 3).map((s) => s.key).sort()).toEqual(['screens.quality', 'screens.receive_quality', 'screens.send_bitrate']);
  });

  it('gives what has most of the words when no setting has them all', () => {
    // "Fridge" was misheard: the rest still finds it.
    expect(first('fridge pairing link')).toBe('pc.pairing');
    expect(searchSettings(all, 'xyzzy')).toEqual([]);
  });
});
