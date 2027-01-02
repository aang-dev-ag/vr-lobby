/**
 * The list of conversations the page shows: those the agent in use tells of, those kept here (records.ts), and those
 * that are open.
 */
import { MAX_SESSIONS, type AgentSessions, type SessionInfo } from '../../agentChat.ts';
import type { Records } from './records.ts';
import { openConvo, stateOf, type Slot } from './slot.ts';

export interface SessionListDeps {
  slots: readonly Slot[];
  records: Records;
  /** The agent in use. */
  getActive: () => string | null;
  getFront: () => string | null;
  personasOnly: boolean;
  publish: () => void;
}

export class SessionList {
  /** The agent's own list of its conversations, as it last gave it. */
  private listed: SessionInfo[] = [];

  constructor(private readonly deps: SessionListDeps) {}

  titleOf(slot: Slot): string {
    return slot.title || this.deps.records.get(slot.acpId ?? '')?.title || this.listed.find((s) => s.id === slot.acpId)?.title || '';
  }

  /** Every conversation known of the agent in use, the last changed first. */
  all(): Array<SessionInfo & { archived: boolean }> {
    const active = this.deps.getActive();
    if (active === null) return [];
    const rows = new Map<string, SessionInfo & { archived: boolean }>();
    for (const s of this.listed) {
      const record = this.deps.records.get(s.id);
      // The agent knows nothing of personas, and lists theirs with its own.
      if (!record?.persona && !record?.forgotten) rows.set(s.id, { ...s, archived: record?.archived === true });
    }
    for (const r of this.deps.records.of(active)) {
      if (!r.prompted) continue;
      const known = rows.get(r.id);
      rows.set(r.id, {
        id: r.id,
        title: r.title || known?.title || '',
        changedMs: Math.max(r.updated_ms, known?.changedMs ?? 0),
        archived: r.archived,
      });
    }
    return [...rows.values()].sort((a, b) => b.changedMs - a.changedMs);
  }

  /** As the page is told it; null while there is nothing to list. */
  view(): AgentSessions | null {
    const { slots } = this.deps;
    const active = this.deps.getActive();
    if (active === null || slots.length === 0) return null;
    const frontKey = this.deps.getFront();
    const all = this.all();
    const row = (s: SessionInfo): SessionInfo => {
      const open = slots.find((x) => x.acpId === s.id);
      return { id: s.id, title: s.title, changedMs: s.changedMs, ...(open ? { state: stateOf(open) } : {}) };
    };
    const rows = all.filter((s) => !s.archived).map(row);
    // A new one is not among them before it was asked something. In front it is "a new conversation";
    // behind, it needs a row to come back by.
    for (const slot of slots) {
      // A persona's is listed by the page, from `open`; another agent's is not among this one's.
      if (slot.persona || slot.source !== active || slot.key === frontKey || slot.acpId === null || all.some((s) => s.id === slot.acpId)) continue;
      rows.unshift({ id: slot.acpId, title: 'New conversation', changedMs: slot.updatedMs, state: stateOf(slot) });
    }
    const sessions = rows.slice(0, MAX_SESSIONS);
    const front = slots.find((s) => s.key === frontKey);
    return {
      sessions,
      current: sessions.find((s) => s.id === front?.acpId)?.id ?? null,
      // Also where no agent can load one: with false the page takes the program for one to talk to, with a body.
      can: this.deps.personasOnly || slots.some((s) => s.session?.canLoad === true) || slots.length > 1,
      open: slots.map((s) => openConvo(s, this.titleOf(s))),
      front: frontKey,
      archived: all.filter((s) => s.archived).slice(0, MAX_SESSIONS).map(row),
      canArchive: true,
    };
  }

  /** Another agent is in use: what the one before told does not count. */
  clear(): void {
    this.listed = [];
  }

  /** Asks the agent of `slot` for its conversations. */
  refresh(slot: Slot): void {
    slot.session
      ?.list()
      .then((rows) => {
        if (!rows || slot.source !== this.deps.getActive()) return;
        this.listed = rows.map((r) => ({ id: r.id, title: r.title, changedMs: r.updated_ms }));
        this.deps.publish();
      })
      .catch((e: unknown) => console.warn('the conversations could not be listed', e));
  }
}
