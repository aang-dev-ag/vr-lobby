/** A T3 Code with a few threads, answering `t3_thread_read` in the shape the real MCP server does. */
export interface FakeThread {
  title?: string;
  status: string;
  run?: number;
  pending?: number;
  said?: string;
}

export function threadReply(thread: FakeThread): string {
  const run = `run:ordinal:${thread.run ?? 1}`;
  const over = ['completed', 'failed', 'interrupted', 'cancelled'].includes(thread.status);
  return JSON.stringify({
    thread: {
      title: thread.title ?? 'Fix the door',
      status: thread.status,
      latestRunId: run,
      activeRunId: over ? null : run,
      pendingRequestCount: thread.pending ?? 0,
    },
    items: [
      { type: 'user_message', text: 'please' },
      ...(thread.said !== undefined ? [{ type: 'assistant_message', text: thread.said }] : []),
      { type: 'checkpoint' },
    ],
  });
}
