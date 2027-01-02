/**
 * The room tools: what is offered to an agent, and how a call is carried out, by one of the page's ops
 * (`RoomPage`) or by the stores of this folder.
 */
import { MAX_AGENT_NAME_CHARS } from '../../agentChat.ts';
import { sniffMime } from '../../../world/assets/sniff.ts';
import { CAPTURE_DEFAULT_WIDTH } from '../../../scene/captureTypes.ts';
import { WORLD_MAX_ASSET_BYTES, WorldError } from '../../../world/types.ts';
import type { McpContent, McpSession, McpToolProvider, McpToolResult } from '../../../minimalBridge/contracts.ts';
import type { BehaviorStore } from './behaviors.ts';
import {
  DEFAULT_EVENTS,
  DEFAULT_WAIT_S,
  MAX_SAY_CHARS,
  MAX_SCRIPT_CHARS,
  MAX_WAIT_S,
  MOVE_TIMEOUT_MS,
  OP_TIMEOUT_MS,
  PUT_TIMEOUT_MS,
  SHARE_TIMEOUT_MS,
} from './limits.ts';
import { THREAD_ID_RE } from './guests.ts';
import { HELP, type HelpTopic } from './help.ts';
import { ONLY_NEW } from './instructions.ts';
import { encodeBase64, type PictureStore } from './pictures.ts';
import type { Builtin, PageRun, RoomTool } from './schema.ts';
import type { Caller, Delivery, LobbyHub, TaskChange } from './sessions.ts';
import { containsLink, fileText } from './text.ts';
import { fromBase64 } from '../../../shared/bytes.ts';
import { isObject } from '../../../shared/json.ts';
import { FILE_TOOLS } from './toolsFiles.ts';
import { PICTURE_TOOLS } from './toolsPictures.ts';
import { PUPPET_TOOLS } from './toolsPuppets.ts';
import { RULES_TOOLS } from './toolsRules.ts';
import { TALK_TOOLS } from './toolsTalk.ts';
import { WINDOW_TOOLS } from './toolsWindows.ts';
import { WORLD_TOOLS } from './toolsWorld.ts';
import { validate } from './validate.ts';
import { playerName } from '../../../ui/guest.ts';

export const ROOM_TOOLS: readonly RoomTool[] = [...TALK_TOOLS, ...WORLD_TOOLS, ...WINDOW_TOOLS, ...RULES_TOOLS, ...PICTURE_TOOLS, ...FILE_TOOLS, ...PUPPET_TOOLS];

/**
 * Not for an agent the page hosts: what the players say reaches it as a prompt, it is shown under the name it was
 * started by, its state is its turn's, and it leads without saying so.
 */
export const NOT_HOSTED: readonly string[] = ['chat_next', 'agent_set_name', 'agent_set_task', 'agent_set_lead'];

/** Added, once, to what a tool answers an agent whose puppet still goes by a number. */
export const NAME_YOURSELF =
  'Your puppet is still called by a number, which tells the player nothing. Call agent_set_name now: a T3 Code thread with its thread_id, so that the puppet is called by the thread title; anything else with a short name for what you are here to do.';

/** Added to what a tool answers a task whose player has spoken to it. */
export const SPOKEN_TO =
  'Your player faced your puppet and spoke to you. Call chat_next with timeout_s 0 now to hear what they said, and answer with chat_say: you may speak for 5 minutes from then. What you do not take within a minute of their saying it goes to the agent that started you instead.';

const PICTURE_NOTE =
  'The attached picture is what the player saw when they took it; words such as "this" or "that" likely mean something in it.';

const VIEW_TEXT: Record<string, string> = {
  player: "from your player's eyes",
  overview: 'from behind and above the seats, looking towards -Z',
  top: 'straight down, with -Z at the top',
  puppet: 'from the eyes of the puppet',
};

const EXTENSIONS: Record<string, string> = {
  glb: 'model/gltf-binary',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  wav: 'audio/wav',
};

/** The page's ops, as the lobby carries them out for an agent. */
export interface RoomPage {
  /** Rejects with a `WorldError`, or an error with a `code`. */
  run(op: string, args: Record<string, unknown>): Promise<unknown>;
}

export interface RoomToolsOptions {
  page: RoomPage;
  hub: LobbyHub;
  behaviors: BehaviorStore;
  pictures: PictureStore;
  /** A file of the bridge's computer, where its `file_read` is on. */
  readFile?: (session: McpSession, path: string) => Promise<Uint8Array>;
  /** The same of any size that can be shared with the friend, read in pieces. */
  readLarge?: (session: McpSession, path: string) => Promise<Blob>;
  /** Sends a picture to players and agents (photoShare.ts). */
  sharePhoto?: (from: Caller, to: string[], photo: { mime: string; data_b64: string; note?: string }) => Promise<unknown>;
  /** Says it in a voice, where there is one. */
  aloud?: (text: string, caller: Caller) => void;
  /** `voice_set`: the caller's voice and those there are, after choosing `voice` where one is given. */
  voice?: (caller: Caller, voice: string | undefined) => Promise<{ voice: string | null; voices: string[] }>;
  /** The hosted agent used `chat_say` in that conversation: its answer needs no notice of its own. */
  spoke?: (convo: string, text: string) => void;
  /** Whether the caller may move `target`, another agent's body: its player is asked. Without it nothing is held back. */
  mayMove?: (caller: Caller, target: { id: string; name: string }) => Promise<boolean>;
}

/** Longer than the question waits for its press (personas.ts), so that it is the one to say no. */
const ASK_TIMEOUT_MS = 90_000;

/** Who calls, as the page's ops take it. */
const callerArgs = ({ id, convo }: Caller): { by: string; convo?: string } => ({ by: id, ...(convo !== undefined ? { convo } : {}) });

interface Call {
  session: McpSession;
  caller: Caller;
  args: Record<string, unknown>;
  signal: AbortSignal;
}

/** Whose pictures these are: a conversation's, or an agent's session. */
export const pictureOwner = (session: McpSession, caller: Caller): string =>
  caller.convo !== undefined ? `convo:${caller.convo}` : `agent:${session.bridge}/${session.id}`;

const words = (text: string): McpToolResult => ({ content: [{ type: 'text', text }] });
const json = (value: unknown): McpToolResult => words(JSON.stringify(value));
const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const invalid = (message: string): WorldError => new WorldError('invalid', message);
const failure = (code: string, message: string): Error & { code: string } => Object.assign(new Error(message), { code });

/** As the page answers, or a failure after `ms`, or once the call is given up. */
function within<T>(run: Promise<T>, ms: number, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = (): void => reject(failure('cancelled', 'the call was cancelled'));
    const timer = setTimeout(() => reject(failure('timeout', 'the lobby page did not answer in time')), ms);
    signal.addEventListener('abort', abort, { once: true });
    run.then(resolve, reject).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    });
    if (signal.aborted) abort();
  });
}

export function createRoomTools(options: RoomToolsOptions): McpToolProvider {
  const { hub, pictures, behaviors } = options;
  const byName = new Map(ROOM_TOOLS.map((tool) => [tool.name, tool]));

  const op = (call: Call, name: string, args: Record<string, unknown>, ms = OP_TIMEOUT_MS): Promise<unknown> => {
    if (call.signal.aborted) return Promise.reject(failure('cancelled', 'the call was cancelled'));
    return within(options.page.run(name, args), ms, call.signal);
  };

  const offers = (session: McpSession, name: string): boolean => !(hub.isHosted(session) && NOT_HOSTED.includes(name));

  /** The puppet a call is to move, once it may: another agent's body only with its player's yes. */
  const movable = async (call: Call, id: unknown, mayMove: NonNullable<RoomToolsOptions['mayMove']>): Promise<string> => {
    const found = (await op(call, 'puppet_target', { ...(id !== undefined ? { id } : {}), ...callerArgs(call.caller) })) as {
      id: string;
      others: { id: string; name: string } | null;
    };
    if (found.others && !(await within(mayMove(call.caller, found.others), ASK_TIMEOUT_MS, call.signal))) {
      throw failure('denied', `your player did not allow you to move "${found.others.name}", the body of another agent. Do not try again unless they ask you to`);
    }
    return found.id;
  };

  const runPage = async (call: Call, run: PageRun): Promise<McpToolResult> => {
    if (run.oneOf && run.oneOf.filter((name) => Object.hasOwn(call.args, name)).length !== 1) {
      throw invalid(`give exactly one of ${run.oneOf.join(', ')}`);
    }
    let sent: Record<string, unknown> = run.args === 'none' ? {} : { ...call.args };
    if (run.under) sent = { [run.under]: sent };
    if (run.caller) sent.by = call.caller.id;
    if (run.caller === 'body' && call.caller.convo !== undefined) sent.convo = call.caller.convo;
    if (run.moves && options.mayMove) sent.id = await movable(call, sent.id, options.mayMove);
    return json(await op(call, run.page, sent, run.timeout === 'move' ? MOVE_TIMEOUT_MS : OP_TIMEOUT_MS));
  };

  /** The request, with each picture the player sent along as an image of its own. */
  const requestResult = (call: Call, delivery: Delivery): McpToolResult => {
    const { request, rules, for_task } = delivery;
    const out = {
      text: request.text,
      peer_id: request.peer_id,
      // Who it is from: `mine` is the player this agent belongs to.
      ...(request.player ? { from: { player: request.player, name: playerName(request.player) } } : {}),
      at_ms: request.at_ms,
      ...(request.pointing_at !== undefined ? { pointing_at: request.pointing_at } : {}),
      ...(request.head ? { head: request.head } : {}),
      ...(request.source === 'voice' ? { spoken: true } : {}),
      ...(rules !== undefined ? { rules } : {}),
      ...(for_task ? { for_task } : {}),
    };
    const content: McpContent[] = [{ type: 'text', text: JSON.stringify({ request: out }) }];
    for (const picture of [request.picture, ...(request.more_pictures ?? [])]) {
      if (!picture) continue;
      const stored = pictures.save(pictureOwner(call.session, call.caller), {
        source: 'player',
        mime: picture.mime,
        data_b64: picture.data_b64,
      });
      content.push({ type: 'image', data: picture.data_b64, mimeType: picture.mime });
      const saved = stored ? ` Saved as "${stored.id}"; call picture_get to get it again for sharing.` : '';
      content.push({ type: 'text', text: PICTURE_NOTE + saved });
    }
    return { content };
  };

  const nextRequest = async (call: Call): Promise<McpToolResult> => {
    const asked = typeof call.args.timeout_s === 'number' ? call.args.timeout_s : DEFAULT_WAIT_S;
    const seconds = Math.min(MAX_WAIT_S, Math.max(0, asked));
    const delivery = await hub.nextRequest(call.caller.id, seconds * 1000, call.signal);
    if (!delivery) return json({ request: null });
    if (call.signal.aborted) {
      hub.putBack(delivery);
      return json({ request: null });
    }
    hub.taken(call.caller, delivery);
    return requestResult(call, delivery);
  };

  const say = async (call: Call): Promise<McpToolResult> => {
    const text = (str(call.args.text) ?? '').trim();
    if (!text || text.length > MAX_SAY_CHARS) throw invalid(`text must have 1 to ${MAX_SAY_CHARS} characters`);
    if (containsLink(text)) {
      throw invalid('chat_say must not include links or URLs; say it in plain words and put clickable links in your written reply or a window instead');
    }
    const { id, name, convo } = call.caller;
    // Refused before anything is shown, where other agents lead and its player did not speak to it.
    hub.maySay(id);
    hub.spoke(id);
    const agent = { id, name };
    if (convo !== undefined) options.spoke?.(convo, text);
    const result = await op(call, 'room_caption', { text, agent, ...(convo !== undefined ? { convo } : {}) });
    hub.chat.add({ from: 'agent', text, agent, ...(convo !== undefined ? { convo } : {}) });
    options.aloud?.(text, call.caller);
    // Said again here, where it counts, and to conversations that began with older words.
    return json(convo === undefined ? result : { ...(isObject(result) ? result : {}), next: `Said. Your written answer is now optional: ${ONLY_NEW}. With nothing new, write no text at all.` });
  };

  const setName = async (call: Call): Promise<McpToolResult> => {
    const name = str(call.args.name)?.trim();
    if (name !== undefined && (!name || name.length > MAX_AGENT_NAME_CHARS || /\p{C}/u.test(name))) {
      throw invalid('name has no control characters and is not empty');
    }
    const threadId = str(call.args.thread_id);
    const environmentId = str(call.args.environment_id);
    if ((threadId !== undefined && !THREAD_ID_RE.test(threadId)) || (environmentId !== undefined && !THREAD_ID_RE.test(environmentId))) {
      throw invalid('give thread_id and environment_id as T3 Code names them');
    }
    const thread = threadId === undefined ? undefined : { thread_id: threadId, ...(environmentId !== undefined ? { environment_id: environmentId } : {}) };
    if (name === undefined && !thread) throw invalid('give a name, or your thread_id if you are a T3 Code thread');
    const called = await hub.rename(call.session, name, thread);
    // The id may be that of the puppet the thread had before.
    return json({ id: hub.caller(call.session).id, name: called });
  };

  /** A file of the bridge's computer, as `read` gives it. `instead`: what an agent does where none is read. */
  const readPath = async <T>(call: Call, read: ((session: McpSession, path: string) => Promise<T>) | undefined, path: string, instead: string, ms: number): Promise<T> => {
    if (!read) throw invalid(`path is not taken here: ${instead}`);
    if (call.session.bridge !== '') throw invalid(`path is not taken from an agent on another computer: ${instead}`);
    try {
      return await within(read(call.session, path), ms, call.signal);
    } catch (error) {
      if ((error as { code?: unknown }).code !== 'disabled') throw error;
      throw failure('disabled', `${(error as Error).message}: ${instead}`);
    }
  };

  const readFile = (call: Call, path: string, instead: string): Promise<Uint8Array> => readPath(call, options.readFile, path, instead, PUT_TIMEOUT_MS);

  /** A script by its path. The page, or the store of behaviors, checks its length again. */
  const readScript = async (call: Call, path: string): Promise<string> => {
    const script = fileText(await readFile(call, path, 'send the text itself in script'));
    if (script.length > MAX_SCRIPT_CHARS) throw new WorldError('limit', `the file has ${script.length} characters; a script is at most ${MAX_SCRIPT_CHARS}`);
    return script;
  };

  const fileData = async (call: Call, path: string): Promise<{ mime: string; data_b64: string }> => {
    const extension = /\.([A-Za-z0-9]+)$/.exec(path)?.[1].toLowerCase() ?? '';
    const mime = Object.hasOwn(EXTENSIONS, extension) ? EXTENSIONS[extension] : undefined;
    if (!mime) throw invalid(`only .${Object.keys(EXTENSIONS).join(', .')} files are supported`);
    const bytes = await readFile(call, path, 'send the file itself in data_b64, with mime');
    if (bytes.length > WORLD_MAX_ASSET_BYTES) {
      throw new WorldError('limit', `at most ${WORLD_MAX_ASSET_BYTES} bytes (4 MiB) are allowed. Make it smaller`);
    }
    if (sniffMime(bytes) !== mime) throw invalid(`the file is not what its name says it is (${mime})`);
    return { mime, data_b64: encodeBase64(bytes) };
  };

  const upload = async (call: Call): Promise<McpToolResult> => {
    const path = str(call.args.path);
    const data = str(call.args.data_b64);
    if ((path === undefined) === (data === undefined)) throw invalid('give either path or data_b64, and not both');
    let asset: { mime: string; data_b64: string };
    if (data !== undefined) {
      const mime = str(call.args.mime);
      if (!mime) throw invalid(`data_b64 needs mime, one of ${[...new Set(Object.values(EXTENSIONS))].join(', ')}`);
      if (data.length > Math.ceil(WORLD_MAX_ASSET_BYTES / 3) * 4) {
        throw new WorldError('limit', `at most ${WORLD_MAX_ASSET_BYTES} bytes (4 MiB) are allowed. Make it smaller`);
      }
      asset = { mime, data_b64: data };
    } else {
      asset = await fileData(call, path!);
    }
    return json(await op(call, 'asset_put', asset, PUT_TIMEOUT_MS));
  };

  const screenshot = async (call: Call): Promise<McpToolResult> => {
    const { puppet } = call.args;
    const shot = await op(call, 'screenshot', {
      view: str(call.args.view) ?? 'player',
      width: typeof call.args.width === 'number' ? call.args.width : CAPTURE_DEFAULT_WIDTH,
      ...(puppet !== undefined ? { puppet } : {}),
      by: call.caller.id,
      ...(call.caller.convo !== undefined ? { convo: call.caller.convo } : {}),
    });
    if (!isObject(shot) || typeof shot.data_b64 !== 'string' || typeof shot.mime !== 'string') {
      throw failure('internal', 'The page answered with something that is not a picture.');
    }
    const width = typeof shot.width === 'number' ? shot.width : undefined;
    const height = typeof shot.height === 'number' ? shot.height : undefined;
    const stored = pictures.save(pictureOwner(call.session, call.caller), {
      source: 'room',
      mime: shot.mime,
      data_b64: shot.data_b64,
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
    });
    const view = String(shot.view);
    let text = `The room ${VIEW_TEXT[view] ?? view}, ${width} x ${height}. Left out: captions, and your own player, except for their hands in VR.`;
    if (stored) text += ` Saved as "${stored.id}" (${stored.size_bytes} bytes); call picture_get to fetch or share it.`;
    return { content: [{ type: 'image', data: shot.data_b64, mimeType: shot.mime }, { type: 'text', text }] };
  };

  const getPicture = async (call: Call): Promise<McpToolResult> => {
    const owner = pictureOwner(call.session, call.caller);
    const id = str(call.args.id);
    const include = call.args.include_data === true;
    if (call.args.list === true) {
      if (include || id !== undefined) throw invalid('list cannot be combined with id or include_data');
      return json({ pictures: pictures.list(owner) });
    }
    const found = pictures.get(owner, id);
    if (!found) {
      throw new WorldError('not_found', id !== undefined ? `no recent picture "${id}" in this conversation` : 'no recent picture in this conversation');
    }
    const data = encodeBase64(new Uint8Array(await found.data.arrayBuffer()));
    const summary = include ? { ...found.summary, data_b64: data } : found.summary;
    return { content: [{ type: 'text', text: JSON.stringify(summary) }, { type: 'image', data, mimeType: found.summary.mime }] };
  };

  /** The picture a photo tool means: the caller's own, by id or the latest. */
  const ownPicture = async (call: Call): Promise<{ mime: string; data_b64: string }> => {
    const id = str(call.args.picture);
    const found = pictures.get(pictureOwner(call.session, call.caller), id);
    if (!found) {
      throw new WorldError('not_found', id !== undefined ? `no recent picture "${id}" of yours; picture_get with list: true lists them` : 'you have no recent picture; take one with picture_take');
    }
    return { mime: found.summary.mime, data_b64: encodeBase64(new Uint8Array(await found.data.arrayBuffer())) };
  };

  const framePhoto = async (call: Call): Promise<McpToolResult> => {
    const { picture: _, ...placement } = call.args;
    return json(await op(call, 'photo_frame', { ...placement, ...(await ownPicture(call)) }, PUT_TIMEOUT_MS));
  };

  const sendPhoto = async (call: Call): Promise<McpToolResult> => {
    if (!options.sharePhoto) throw failure('unavailable', 'pictures cannot be sent here');
    const note = str(call.args.note)?.replace(/[\p{Cc}\s]+/gu, ' ').trim();
    const to = (call.args.to as string[]).map((t) => t.trim()).filter(Boolean);
    if (!to.length) throw invalid('name someone to send it to');
    const photo = { ...(await ownPicture(call)), ...(note ? { note } : {}) };
    return json(await within(options.sharePhoto(call.caller, to, photo), PUT_TIMEOUT_MS, call.signal));
  };

  const shareFile = async (call: Call): Promise<McpToolResult> => {
    const path = str(call.args.path);
    const text = str(call.args.text);
    const picture = str(call.args.picture);
    if ([path, text, picture].filter((given) => given !== undefined).length !== 1) throw invalid('give exactly one of path, text and picture');
    let name = str(call.args.name) ?? path;
    let blob: Blob;
    if (path !== undefined) blob = await readPath(call, options.readLarge, path, 'send what is in it as text, if it is text', SHARE_TIMEOUT_MS);
    else if (text !== undefined) blob = new Blob([text], { type: 'text/plain' });
    else {
      const { mime, data_b64 } = await ownPicture(call);
      blob = new Blob([fromBase64(data_b64)], { type: mime });
      name ??= `${picture}.${mime === 'image/jpeg' ? 'jpg' : mime.slice(mime.indexOf('/') + 1)}`;
    }
    const last = name?.trim().split(/[\\/]/).at(-1);
    if (!last) throw invalid('give the file a name');
    const about = str(call.args.about);
    return json(await op(call, 'file_offer', { name: last, blob, agent: call.caller.name, ...(about ? { about } : {}) }, SHARE_TIMEOUT_MS));
  };

  /** `rules_load`, where a behavior's name stands for its script and first variables, and a path for the file's text. */
  const loadRules = async (call: Call): Promise<McpToolResult> => {
    const { behavior, path, ...given } = call.args;
    if (['rules', 'script', 'behavior', 'path'].filter((key) => key in call.args).length !== 1) {
      throw invalid('give exactly one of rules, script, behavior and path');
    }
    // Who loads it goes with it: its script moves puppets with their yeses. The schema refuses these as arguments.
    const args: Record<string, unknown> = { ...given, ...callerArgs(call.caller) };
    if (path !== undefined) args.script = await readScript(call, str(path) ?? '');
    if (behavior === undefined) return json(await op(call, 'rules_load', args));
    const found = await behaviors.get(str(behavior) ?? '');
    const vars = { ...found.vars, ...(isObject(args.vars) ? args.vars : {}) };
    return json(await op(call, 'rules_load', { ...args, script: found.script, vars }));
  };

  const help = async (call: Call): Promise<McpToolResult> => {
    const source = HELP[call.args.topic as HelpTopic];
    if ('text' in source) return words(source.text);
    const { help: manual, ...now } = (await op(call, source.op, {})) as { help: string };
    return words(Object.keys(now).length > 0 ? `${manual}\n\nNow: ${JSON.stringify(now)}` : manual);
  };

  const remove = async (call: Call): Promise<McpToolResult> => {
    const { id, all } = call.args;
    if ((id !== undefined) === (all === true)) throw invalid('give either id or all: true');
    return json(await (id !== undefined ? op(call, 'remove', { id }) : op(call, 'clear', {})));
  };

  const setVoice = async (call: Call): Promise<McpToolResult> => {
    const { volume } = call.args;
    const voice = str(call.args.voice);
    if (voice !== undefined && !options.voice) throw failure('unavailable', 'nothing speaks here: what you say is only written');
    const chosen = options.voice ? await options.voice(call.caller, voice) : { voice: null, voices: [] };
    const loud = await op(call, 'puppet_volume', { ...(volume !== undefined ? { volume } : {}), ...callerArgs(call.caller) });
    return json({ ...chosen, ...(loud as { volume: number }) });
  };

  const builtins: Record<Builtin, (call: Call) => McpToolResult | Promise<McpToolResult>> = {
    help_read: help,
    world_remove: remove,
    world_get_events: (call) => json(hub.drainEvents(typeof call.args.max === 'number' ? call.args.max : DEFAULT_EVENTS)),
    chat_next: nextRequest,
    chat_say: say,
    voice_set: setVoice,
    agent_set_name: setName,
    agent_set_task: (call) => {
      const { status } = call.args;
      const change: TaskChange = {
        ...(status === 'working' || status === 'finished' ? { status } : {}),
        ...(str(call.args.thread) !== undefined ? { thread: str(call.args.thread)! } : {}),
        ...(str(call.args.note) !== undefined ? { note: str(call.args.note)! } : {}),
      };
      return json(hub.task(call.session, str(call.args.agent), change));
    },
    agent_set_lead: (call) => json(hub.lead(call.session, call.args.on !== false)),
    asset_upload: upload,
    picture_take: screenshot,
    picture_get: getPicture,
    picture_frame: framePhoto,
    picture_send: sendPhoto,
    file_share: shareFile,
    rules_load: loadRules,
    behavior_list: async (call) => {
      const name = str(call.args.name);
      return json(name !== undefined ? { behavior: await behaviors.get(name) } : { behaviors: await behaviors.list() });
    },
    behavior_save: async (call) => {
      const { name, about, path, vars } = call.args;
      if (('script' in call.args) === ('path' in call.args)) throw invalid('give either script or path, and not both');
      const script = path === undefined ? call.args.script : await readScript(call, str(path) ?? '');
      return json(await behaviors.save(String(name), String(about), String(script), vars));
    },
    behavior_remove: async (call) => json(await behaviors.remove(String(call.args.name))),
  };

  return {
    tools: (session) => ROOM_TOOLS.filter((t) => offers(session, t.name)).map(({ run: _run, ...tool }) => tool),
    async call(session, name, args, signal) {
      const tool = byName.get(name);
      if (!tool || !offers(session, name)) throw new Error(`unknown tool "${name}"`);
      const wrong = validate(tool.inputSchema, args);
      if (wrong.length > 0) {
        const text = `Input validation error: Invalid arguments for tool ${name}: ${wrong.join('; ')}`;
        return { content: [{ type: 'text', text }], isError: true };
      }
      try {
        const call: Call = { session, caller: hub.caller(session, name.startsWith('puppet_') && name !== 'puppet_list'), args, signal };
        const run = async (): Promise<McpToolResult> => {
          try {
            return 'page' in tool.run ? await runPage(call, tool.run) : await builtins[tool.run.builtin](call);
          } catch (error) {
            const code = (error as { code?: unknown } | null)?.code;
            const message = error instanceof Error ? error.message : String(error);
            return { content: [{ type: 'text', text: `${typeof code === 'string' ? code : 'internal'}: ${message}` }], isError: true };
          }
        };
        const result = await run();
        // A task does not wait for its player: it is told with whatever it called.
        const told = call.caller.convo === undefined && name !== 'chat_next' && hub.spokenTo(call.caller.id);
        const unnamed = call.caller.convo === undefined && name !== 'agent_set_name' && name !== 'chat_next' && hub.askName(hub.caller(session).id);
        const added = [...(told ? [SPOKEN_TO] : []), ...(unnamed ? [NAME_YOURSELF] : [])];
        return added.length ? { ...result, content: [...result.content, ...added.map((text) => ({ type: 'text' as const, text }))] } : result;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: 'text', text: `internal: ${message}` }], isError: true };
      }
    },
  };
}
