import { createLibrary, defineComponent } from '@openuidev/lang-core';
import { reactive } from '@openuidev/lang-core/runtime';
import { z } from 'zod/v4';
import { STATUS_ACTIVITIES } from '../status.ts';
import { TONES } from '../theme.ts';
import { promptFor } from './prompt.ts';

/**
 * The window components as an agent sees them. Arguments are written by position, so the order here is
 * part of the language: only ever append to a component, and never reuse or remove one
 * (docs/UI-COMPONENTS.md, "Rules of the library"). Sets that may grow are strings, not enums: an older page drops a whole
 * element for an enum value it does not know.
 */

const children = z.array(z.any());
const tone = z.string().optional().describe(`one of ${TONES.join(', ')}`);

const define = (name: string, description: string, props: z.ZodObject) => defineComponent({ name, description, props, component: null });

export const windowLibrary = createLibrary({
  root: 'Window',
  components: [
    define('Window', 'The window: a title bar the player moves and closes it by, and its content from top to bottom', z.object({ title: z.string(), children })),
    define('Column', 'Elements one under another', z.object({ children })),
    define('Row', 'Elements side by side; buttons alone in a row are equally wide', z.object({ children })),
    define('Card', 'A group with a background and an optional heading', z.object({ children, title: z.string().optional() })),
    define('Title', 'A heading', z.object({ text: z.string(), tone })),
    define('Text', 'Running text, wrapped; \\n starts a new line', z.object({ text: z.string(), tone })),
    define('Label', 'Small muted text', z.object({ text: z.string(), tone })),
    define('Value', 'One large number or word, such as a score or a time', z.object({ value: z.union([z.string(), z.number()]), caption: z.string().optional(), tone })),
    define('Badge', 'A short mark, such as a count or a state', z.object({ text: z.string(), tone })),
    define('Progress', 'A bar filled from 0 to 1', z.object({ value: z.number(), caption: z.string().optional(), tone })),
    define('Divider', 'A thin line', z.object({})),
    define('Spacer', 'Room between elements', z.object({})),
    define('List', 'Items one under another', z.object({ children })),
    define('Item', 'A line with a title and a detail; with an action it can be pressed', z.object({ title: z.string(), detail: z.string().optional(), action: z.any().optional() })),
    define('Button', 'A button. Without an action its label is sent to you', z.object({ label: z.string(), action: z.any().optional(), style: z.string().optional().describe('normal, primary or danger') })),
    define('Toggle', 'A switch; bind it to a $variable', z.object({ label: z.string(), value: reactive(z.boolean()) })),
    define('Slider', 'A slider; bind it to a $variable', z.object({ label: z.string(), value: reactive(z.number()), min: z.number().optional(), max: z.number().optional() })),
    define('Status', 'What somebody or something is doing, with an icon', z.object({ activity: z.string().describe(STATUS_ACTIVITIES.join(', ')), detail: z.string().optional() })),
    define('Markdown', 'A document in Markdown: headings, lists, task lists, emphasis, code, quotes, simple tables. Links can be pressed to open a window; images are shown as their description', z.object({ text: z.string() })),
    define('Html', 'HTML with CSS and inline SVG, drawn as a still picture on the dark window, 476 CSS px wide until the player pulls the window to another size (text 19px, never under 16px). It is then laid out anew, so use %, flex, grid, wrapping and vh, and no fixed widths: no scripts, clicks, links, forms, animation, shadows, filters or anything loaded from elsewhere. height, if given, is twice the CSS px, and counts until the window is pulled', z.object({ html: z.string(), height: z.number().optional() })),
    define('Video', 'A video or a screen. source: an https:// address of a video file, which the player presses a button to load, or a screen by name: my-screen, friend-screen, or one of the videos that help_read "windows" names', z.object({ source: z.string(), caption: z.string().optional() })),
    define('EventButton', 'A button that acts at once, without you: it emits `event`, a name of your own, to the rule sets in the room. data: up to 16 numbers, true/false or texts, such as {span: $span}', z.object({ label: z.string(), event: z.string(), data: z.any().optional(), style: z.string().optional().describe('normal, primary or danger') })),
  ],
});

const INTRO = `You show windows to a player in a VR room, written in openui-lang, a small declarative language. A program is the content of one window: \`root = Window(...)\`. The player moves, resizes and closes windows; you choose what is in them.`;

const RULES = [
  'Keep a window small and readable: a title, a few lines, one to three buttons. Text is large, about 45 characters across.',
  '`$name = value` declares a variable. `@Set($n, $n + 1)` and `@Reset($n)` change it on a press; `Toggle` and `Slider` write the one they are given. `+` joins text.',
  'A button that should tell you something: `Button("Stop", @ToAssistant("stop the tests"))`. You then receive that sentence as the player\'s request.',
  'A button that only works the room, such as a reset or a next step, is an EventButton with a rule set that reacts to its event (rules_load): it acts within a frame. Keep @ToAssistant for what needs your thought.',
  'Title, Text and the other text components show text as it is. For a formatted document use Markdown; for a layout or a drawing of your own, Html. There are no queries, tools or loops.',
  'Windows do not billboard by default. For mini-games, mount scoreboards and control boards on a game entity with `on` (it follows the entity\'s position and horizontal +Z facing); pass `billboard: true` only when you explicitly want a billboarded window.',
  'To change a window that is open, send only the statements that change, with the same names (window_patch). `name = null` removes one.',
];

const EXAMPLES = [
  `root = Window("Build", [state, log, row])
state = Status("running", "cargo test")
log = Text("212 of 215 passed")
row = Row([stop, more])
stop = Button("Stop", @ToAssistant("stop the tests"), "danger")
more = Button("Show failures", @ToAssistant("show the failing tests"), "primary")`,
  `$count = 0
$sound = true
root = Window("Score", [score, add, sound])
score = Value($count, "points")
add = Button("+1", @Set($count, $count + 1))
sound = Toggle("Sound", $sound)`,
];

export const WINDOW_EXAMPLES: readonly string[] = EXAMPLES;

/** The instructions for an agent, generated from the library of the page that will draw what it writes. */
export const windowPrompt = (): string => promptFor(windowLibrary, INTRO, RULES, EXAMPLES);
