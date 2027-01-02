/** What the wrist menu shows of the page's features, and what its presses do with them. */
import type { PlayerVoice } from '../audio/playerVoice.ts';
import { pictureActions, type RequestPicture } from '../agents/requestPicture.ts';
import type { createTalkControl } from '../agents/talk/talkControl.ts';
import type { DiagnosticsMonitor } from '../diag/monitor.ts';
import type { createPersonasPage } from '../persona/personasPage.ts';
import type { createSettings } from '../settings/lazy.ts';
import type { Session } from './feature.ts';
import type { WristPanelsDeps } from './wristPanels.ts';

export interface WristMenuParts {
  session: Session;
  voice: PlayerVoice;
  talk: ReturnType<typeof createTalkControl>;
  settings: ReturnType<typeof createSettings>;
  personasPage: ReturnType<typeof createPersonasPage>;
  requestPicture: RequestPicture;
  monitor: DiagnosticsMonitor;
}

/** `of` is read late: the menu is made before most of what it shows. */
export function wristMenuOf(of: () => WristMenuParts): Pick<WristPanelsDeps, 'actions' | 'state'> {
  return {
    actions: () => {
      const { voice, talk, settings, personasPage, monitor } = of();
      return {
        mic: voice.press,
        talk_to_agent: () => talk.toggle(),
        dictation_undo: () => talk.dictation.undo(),
        dictation_clear: () => talk.dictation.clear(),
        config: () => settings.toggle(),
        // The search field is typed into as it opens, and listened for at once: one press, then say it.
        config_search: () => void settings.search().then(() => talk.idle && talk.toggle()),
        open: (section) => settings.open(section),
        cfg: (what) => settings.wristPress(what),
        set: (change) => settings.change(change),
        ...personasPage.actions,
        ...pictureActions(() => of().requestPicture),
        clipboard_paste: (id) => talk.dictation.pasteEntry(id),
        clipboard_delete: (id) => talk.dictation.deleteEntry(id),
        clipboard_clear: () => talk.dictation.clearHistory(),
        diag_report: () => monitor.press('diag_report'),
        diag_audio: () => monitor.press('diag_audio'),
        diag_reset: () => monitor.press('diag_reset'),
      };
    },
    state: () => {
      const { session, voice, talk, settings, personasPage, requestPicture, monitor } = of();
      return {
        mic: { muted: voice.muted, paused: voice.paused },
        friend: { connected: session.connected, name: session.friendName },
        ...settings.menu(),
        ...talk.menu(),
        ...requestPicture.menu(),
        ...personasPage.menu(),
        clipboard: talk.dictation.clipboard(),
        diagnostics: monitor.view,
      };
    },
  };
}
