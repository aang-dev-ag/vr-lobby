/** How to do what the page cannot: start the bridge, and put things into its file. Short; each leads to the whole guide. */
import type { Guide } from './setupChecks.ts';

const REPO = 'https://github.com/aang-dev-ag/vr-lobby';
const DOCS = `${REPO}/blob/main`;

export interface GuideText {
  title: string;
  /** In Markdown. */
  text: string;
  link: { label: string; url: string };
}

/** What every change of the bridge's file ends with. */
const THEN = 'Save the file, then press **Restart** on the bridge’s tray icon. This page follows by itself.';
/** `config.toml` is opened from the tray icon. */
const OPEN = 'On your PC, open the bridge’s file `config.toml` from its tray icon and add:';

export const GUIDES: Readonly<Record<Guide, GuideText>> = {
  bridge: {
    title: 'Get the bridge',
    text: [
      'A small program on your PC. It shows your screens in the room and runs your personas.',
      '1. Download the newest **minimal-bridge** release and unpack it into a folder of its own.',
      '2. In that folder run `vr-lobby-minimal-bridge config init`, once.',
      '3. Start `vr-lobby-minimal-bridge-tray`. Its icon is green while the bridge runs.',
      '4. Run `vr-lobby-minimal-bridge pair` and open the link it prints in Chrome, or paste it here under **Pair it**.',
    ].join('\n\n'),
    link: { label: 'Open the downloads', url: `${REPO}/releases?q=minimal-bridge` },
  },
  start: {
    title: 'Start the bridge',
    text: [
      'This page is paired with a bridge that does not answer.',
      '- Start `vr-lobby-minimal-bridge-tray` on your PC. Its icon is green while the bridge runs; where it is red, its menu says why.',
      '- If Chrome asks whether this page may reach your local network, allow it.',
      'The page connects by itself as soon as the bridge answers.',
    ].join('\n\n'),
    link: { label: 'Open the guide', url: `${DOCS}/docs/AGENT-WORLD-GUIDE.md#if-it-does-not-work` },
  },
  agent: {
    title: 'Add an agent',
    text: [
      `Personas think with an agent such as Claude Code. ${OPEN}`,
      '```toml\n[features.mcp_ingress]\nenabled = true\n\n[[features.executables]]\nid = "claude"\nkind = "stdio-lines"\ncommand = "npx -y @agentclientprotocol/claude-agent-acp"\ncwd = "~/vr-lobby-workspace"\nclean_env = true\npage_env = true\n```',
      'If `[features.mcp_ingress]` is there already, change it instead of adding it again. Create the folder that `cwd` names. The agent has a sign-in of its own: the guide says how.',
      THEN,
    ].join('\n\n'),
    link: { label: 'Open the guide', url: `${DOCS}/docs/TUTORIAL-PERSONAS.md` },
  },
  stt: {
    title: 'Add speech to text',
    text: [
      `Then you talk to personas instead of typing. Run a speech-to-text server, such as whisper.cpp. ${OPEN}`,
      '```toml\n[[features.endpoints]]\nid = "whisper"\nprotocol = "http"\nurl = "http://127.0.0.1:8080/v1/audio/transcriptions"\n```',
      THEN,
    ].join('\n\n'),
    link: { label: 'Open the guide', url: `${DOCS}/docs/AGENT-WORLD-GUIDE.md#set-up-transcription` },
  },
  tts: {
    title: 'Add voices',
    text: [
      `Then you hear personas speak. Run a text-to-speech server. ${OPEN}`,
      '```toml\n[[features.endpoints]]\nid = "tts"\nprotocol = "http"\nurl = "http://127.0.0.1:8880/v1/audio/speech"\n```',
      'The guide shows how the bridge starts a voice program only while it is used.',
      THEN,
    ].join('\n\n'),
    link: { label: 'Open the guide', url: `${DOCS}/minimal-bridge/README.md#voices-that-run-only-while-they-are-used` },
  },
};
