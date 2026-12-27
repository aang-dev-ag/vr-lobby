import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readPlayerRequest } from '../src/protocol.js';
import { EventRing, RequestQueue } from '../src/queues.js';

/** @param {string} text */
const req = (text) => ({ text, peer_id: 0, at_ms: 1 });

test('requests come out in order, each once', async () => {
  const q = new RequestQueue();
  q.push(req('a'));
  q.push(req('b'));
  assert.equal((await q.next(0))?.text, 'a');
  assert.equal((await q.next(0))?.text, 'b');
  assert.equal(await q.next(5), null);
});

test('waiting callers are served in the order they came, one request each', async () => {
  const q = new RequestQueue();
  const first = q.next(1000);
  const second = q.next(1000);
  q.push(req('a'));
  q.push(req('b'));
  assert.equal((await first)?.text, 'a');
  assert.equal((await second)?.text, 'b');
  assert.equal(q.size, 0);
});

test('a caller that timed out or went away does not swallow the next request', async () => {
  const q = new RequestQueue();
  assert.equal(await q.next(5), null);
  const gone = new AbortController();
  const waiting = q.next(1000, gone.signal);
  gone.abort();
  assert.equal(await waiting, null);
  assert.equal(await q.next(1000, gone.signal), null);
  q.push(req('a'));
  assert.equal((await q.next(0))?.text, 'a');
});

test('a full queue drops its oldest request and says so', async () => {
  const q = new RequestQueue(2);
  assert.equal(q.push(req('a')), true);
  assert.equal(q.push(req('b')), true);
  assert.equal(q.push(req('c')), false);
  assert.equal((await q.next(0))?.text, 'b');
});

test('the event ring keeps the newest, counts the lost and drains in order', () => {
  /** @type {EventRing<number>} */
  const ring = new EventRing(3);
  for (let i = 1; i <= 5; i++) ring.push(i);
  assert.deepEqual(ring.drain(2), { events: [3, 4], dropped: 2, remaining: 1 });
  assert.deepEqual(ring.drain(10), { events: [5], dropped: 0, remaining: 0 });
});

test('a player request keeps its text when the rest is malformed', () => {
  const head = { pos: [0, 1.6, 0], rot: [0, 0, 0, 1] };
  assert.deepEqual(readPlayerRequest({ text: ' hi ', peer_id: 1, at_ms: 5, pointing_at: 'ball', head }), {
    text: 'hi', peer_id: 1, at_ms: 5, pointing_at: 'ball', head,
  });
  assert.deepEqual(readPlayerRequest({ text: 'hi', peer_id: 1, at_ms: 5, pointing_at: 3, head: { pos: [0] } }), {
    text: 'hi', peer_id: 1, at_ms: 5,
  });
  assert.equal(readPlayerRequest({ text: '  ' }), null);
  assert.equal(readPlayerRequest('hi'), null);
});

test('an addressed request goes to its agent only, an open one to whoever waited longest', async () => {
  /** @type {Array<[string, string | undefined]>} */
  const taken = [];
  const q = new RequestQueue(50, { onTaken: (r, agent) => taken.push([r.text, agent]) });
  const one = q.next(1000, undefined, 'a1');
  const two = q.next(1000, undefined, 'a2');
  assert.equal(q.isWaiting('a2'), true);
  q.push(req('for two'), 'a2');
  q.push(req('for three'), 'a3');
  q.push(req('open'));
  assert.equal((await two)?.text, 'for two');
  assert.equal((await one)?.text, 'open');
  assert.equal(q.isWaiting('a1'), false);
  assert.equal(await q.next(5, undefined, 'a1'), null);
  assert.equal(await q.next(5), null);
  assert.equal((await q.next(0, undefined, 'a3'))?.text, 'for three');
  assert.deepEqual(taken, [['for two', 'a2'], ['open', 'a1'], ['for three', 'a3']]);
});

test('requests for an agent that left are taken out, and the oldest one lost to a full queue is reported', async () => {
  /** @type {string[]} */
  const lost = [];
  const q = new RequestQueue(2, { onLost: (r) => lost.push(r.text) });
  q.push(req('a'), 'a1');
  q.push(req('b'));
  assert.deepEqual(q.forget('a1').map((r) => r.text), ['a']);
  q.push(req('c'));
  assert.equal(q.push(req('d')), false);
  assert.deepEqual(lost, ['b']);
  assert.equal((await q.next(0))?.text, 'c');
});
