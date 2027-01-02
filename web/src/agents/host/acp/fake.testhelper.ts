/** A minimal bridge in memory whose processes are scripted ACP agents, and a storage, for the tests. */
import type { MinimalStorage, MinimalStores, MinimalStream, MinimalTransport, RequestBody, RequestType } from '../../../minimalBridge/contracts.ts';
import type { AgentLinkState } from '../../agentLink.ts';
import type { BridgeFrame, Manifest, PageFrame } from '../../../minimalBridge/wire.ts';
import type { Json } from '../../../shared/json.ts';

export const MANIFEST: Manifest = {
  executables: [
    { id: 'claude', kind: 'stdio-lines', cwd: '/work' },
    { id: 'codex', kind: 'stdio-lines' },
    { id: 'say', kind: 'oneshot-file' },
  ],
  endpoints: [],
  video: [],
  mcp_ingress: { url: 'http://127.0.0.1:47815/mcp', mcp_stdio: '/bin/bridge' },
  features: { web_fetch: false, open_url: false, file_read: false },
};

export class FakeAgent {
  readonly received: Json[] = [];
  /** The `session/prompt` that waits for its answer. */
  prompt: { id: unknown; text: string } | null = null;
  sessionId = '';
  mode = 'default';
  private asked = 1000;
  static sessions = 0;
  /** Modes every agent started from here on offers besides `default`, `acceptEdits` and `plan`: `[{ id: 'auto', name: 'Auto' }]`. */
  static extraModes: Json[] = [];
  /** A mode that `session/set_mode` answers with an error. */
  static refuses: string | null = null;
  /** Modes it does not take: asked for the key, it goes into the value and says so, as Claude Code does for `auto` on a model without it. */
  static lands: Record<string, string> = {};
  /** Models every agent started from here on offers; it starts on the first. */
  static models: string[] = [];
  model = '';

  /** As a test found it: none of the above. */
  static reset(): void {
    FakeAgent.extraModes = [];
    FakeAgent.refuses = null;
    FakeAgent.lands = {};
    FakeAgent.models = [];
  }

  constructor(private readonly write: (message: Json) => void) {}

  receive(message: Json): void {
    this.received.push(message);
    const { id, method } = message;
    const params = (message.params ?? {}) as Json;
    const reply = (result: Json): void => this.write({ jsonrpc: '2.0', id, result });
    if (method === 'initialize') {
      reply({
        protocolVersion: 1,
        agentInfo: { title: 'Fake' },
        agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} }, mcpCapabilities: { http: true } },
      });
    } else if (method === 'session/new') {
      this.sessionId = `s${++FakeAgent.sessions}`;
      this.model = FakeAgent.models[0] ?? '';
      const models = this.model ? { models: { currentModelId: this.model, availableModels: FakeAgent.models.map((modelId) => ({ modelId, name: modelId })) } } : {};
      reply({ sessionId: this.sessionId, ...this.modes(), ...models });
    } else if (method === 'session/load') {
      this.sessionId = String(params.sessionId);
      this.update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'earlier words\n\n(From the lobby: x)' } });
      reply(this.modes());
    } else if (method === 'session/set_mode') {
      const asked = String(params.modeId);
      if (asked === FakeAgent.refuses) {
        this.write({ jsonrpc: '2.0', id, error: { code: -32602, message: `Mode ${asked} is not available in this session` } });
        return;
      }
      this.mode = FakeAgent.lands[asked] ?? asked;
      if (this.mode !== asked) this.update({ sessionUpdate: 'current_mode_update', currentModeId: this.mode });
      reply({});
    } else if (method === 'session/set_model') {
      this.model = String(params.modelId);
      reply({});
    } else if (method === 'session/list') {
      reply({ sessions: [] });
    } else if (method === 'session/prompt') {
      this.prompt = { id, text: String((params.prompt as Array<{ text: string }>)[0]?.text) };
    } else if (method === 'session/cancel') {
      this.finish('cancelled');
    }
  }

  private modes(): Json {
    return { modes: { currentModeId: this.mode, availableModes: [{ id: 'default' }, { id: 'acceptEdits' }, { id: 'plan' }, ...FakeAgent.extraModes] } };
  }

  update(update: Json): void {
    this.write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: this.sessionId, update } });
  }

  chunk(text: string): void {
    this.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  }

  finish(stopReason = 'end_turn'): void {
    const prompt = this.prompt;
    if (!prompt) return;
    this.prompt = null;
    this.write({ jsonrpc: '2.0', id: prompt.id, result: { stopReason } });
  }

  ask(toolCall: Json): number {
    const id = ++this.asked;
    this.write({
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: {
        sessionId: this.sessionId,
        toolCall,
        options: [
          { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
          { optionId: 'no', name: 'Reject', kind: 'reject_once' },
        ],
      },
    });
    return id;
  }

  answerTo(id: unknown): Json | undefined {
    return this.received.find((m) => m.id === id && m.method === undefined)?.result as Json | undefined;
  }
}

interface Process {
  id: string;
  agent: FakeAgent;
  lines: string[];
  dead: boolean;
}

export class FakeBridge implements MinimalTransport {
  state: AgentLinkState = 'connected';
  manifest: Manifest | null = MANIFEST;
  readonly processes = new Map<string, Process>();
  private readonly frames = new Set<(frame: BridgeFrame) => void>();
  private readonly states = new Set<(state: AgentLinkState) => void>();
  private spawned = 0;

  /** The processes that run, oldest first. */
  get agents(): FakeAgent[] {
    return [...this.processes.values()].filter((p) => !p.dead).map((p) => p.agent);
  }

  get agent(): FakeAgent {
    const last = this.agents.at(-1);
    if (!last) throw new Error('no agent runs');
    return last;
  }

  private emit(frame: BridgeFrame): void {
    queueMicrotask(() => {
      if (this.state === 'connected') for (const listener of this.frames) listener(frame);
    });
  }

  private start(id: string): string {
    const handle = `h${++this.spawned}`;
    const process: Process = {
      id,
      lines: [],
      dead: false,
      agent: new FakeAgent((message) => {
        const line = JSON.stringify(message);
        process.lines.push(line);
        this.emit({ type: 'exec.stdout', handle_id: handle, seq: process.lines.length - 1, line });
      }),
    };
    this.processes.set(handle, process);
    return handle;
  }

  connect(): void {
    this.state = 'connected';
    for (const listener of this.states) listener(this.state);
  }

  disconnect(): void {
    this.state = 'connecting';
    for (const listener of this.states) listener(this.state);
  }

  exit(handle: string): void {
    const process = this.processes.get(handle);
    if (!process || process.dead) return;
    process.dead = true;
    this.emit({ type: 'exec.exited', handle_id: handle, code: 1 });
  }

  send(frame: Exclude<PageFrame, { type: 'hello' | RequestType }>): boolean {
    if (this.state !== 'connected') return false;
    if (frame.type === 'exec.write') {
      const process = this.processes.get(frame.handle_id);
      queueMicrotask(() => process?.agent.receive(JSON.parse(frame.line) as Json));
    } else if (frame.type === 'exec.close') {
      this.exit(frame.handle_id);
    }
    return true;
  }

  request<T extends RequestType>(frame: RequestBody<T>): Promise<never> {
    const asked = frame as unknown as Extract<PageFrame, { type: RequestType }>;
    let answer: unknown = null;
    if (asked.type === 'exec.spawn') {
      answer = { type: 'exec.spawned', req_id: 0, handle_id: this.start(asked.id), cwd: '/work' };
    } else if (asked.type === 'exec.list') {
      const handles = [...this.processes].filter(([, p]) => !p.dead).map(([handle_id, p]) => ({ handle_id, id: p.id, cwd: '/work' }));
      answer = { type: 'exec.listed', req_id: 0, handles };
    } else if (asked.type === 'exec.attach') {
      const process = this.processes.get(asked.handle_id);
      process?.lines.forEach((line, seq) => this.emit({ type: 'exec.stdout', handle_id: asked.handle_id, seq, line }));
      answer = { type: 'exec.attached', req_id: 0, handle_id: asked.handle_id, cwd: '/work', truncated: false };
    }
    return Promise.resolve(answer as never);
  }

  openStream(): Promise<MinimalStream> {
    return Promise.reject(new Error('no streams here'));
  }

  onFrame(listener: (frame: BridgeFrame) => void): () => void {
    this.frames.add(listener);
    return () => this.frames.delete(listener);
  }

  onState(listener: (state: AgentLinkState) => void): () => void {
    this.states.add(listener);
    return () => this.states.delete(listener);
  }

  dispose(): void {}
}

export function memoryStorage(): MinimalStorage {
  const all = new Map<string, unknown>();
  return {
    get: <K extends keyof MinimalStores>(store: K, key: string) =>
      Promise.resolve(structuredClone(all.get(`${store}/${key}`)) as MinimalStores[K] | undefined),
    put: (store, key, value) => {
      all.set(`${store}/${key}`, structuredClone(value));
      return Promise.resolve();
    },
    delete: (store, key) => {
      all.delete(`${store}/${key}`);
      return Promise.resolve();
    },
    list: <K extends keyof MinimalStores>(store: K) =>
      Promise.resolve(
        [...all]
          .filter(([key]) => key.startsWith(`${store}/`))
          .map(([, value]) => structuredClone(value) as MinimalStores[K]),
      ),
    close: () => {},
  };
}
