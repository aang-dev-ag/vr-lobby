/** What one conversation thought and did, kept for the page's window of it. */
import { TRACE_MAX_ENTRIES, TRACE_MAX_TEXT, type TraceEntry, type TraceKind, type TracePiece } from '../../../world/agentTrace.ts';

export class TraceLog {
  private readonly entries: TraceEntry[] = [];
  private serial = 0;
  /** By tool call. */
  private readonly tools = new Map<string, TraceEntry>();

  constructor(private readonly tell: (piece: TracePiece) => void) {}

  private push(kind: TraceKind, text: string): TraceEntry {
    const entry: TraceEntry = { seq: ++this.serial, at_ms: Date.now(), kind, text: text.slice(-TRACE_MAX_TEXT) };
    this.entries.push(entry);
    if (this.entries.length > TRACE_MAX_ENTRIES) this.entries.shift();
    this.tell({ ...entry });
    return entry;
  }

  /** A thought right after a thought goes on from it. */
  note(kind: TraceKind, text: string): void {
    const last = this.entries.at(-1);
    if (kind === 'thought' && last?.kind === 'thought') {
      last.text = (last.text + text).slice(-TRACE_MAX_TEXT);
      this.tell({ ...last, text, append: true });
    } else if (text) {
      this.push(kind, text);
    }
  }

  /** News of a tool call takes the place of what was told of it before. `ended`: how, or ''. */
  tool(key: string, title: string, ended: string): void {
    const known = this.tools.get(key);
    const base = title || known?.text.replace(/ · (completed|failed)$/, '') || '';
    // News of the end of a call that was never named says nothing.
    if (!base) return;
    const text = ended ? `${base} · ${ended}` : base;
    const kind: TraceKind = ended === 'failed' ? 'error' : 'tool';
    if (!known) {
      this.tools.set(key, this.push(kind, text));
    } else if (known.text !== text) {
      Object.assign(known, { kind, text });
      this.tell({ ...known });
    }
  }

  all(): TracePiece[] {
    return this.entries.map((e) => ({ ...e }));
  }
}
