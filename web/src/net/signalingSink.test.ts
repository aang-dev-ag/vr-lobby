import { describe, expect, it, vi } from 'vitest';
import { createSignalingSink } from './signalingSink.ts';

function page(state = 'new') {
  const did: string[] = [];
  const peer = {
    connectionState: state,
    onSignalingConnected: async () => void did.push('hello sent'),
    handleSignalingMessage: async () => void did.push('message handled'),
  };
  let greeted = false;
  let alive = false;
  const sink = createSignalingSink({
    peer: () => peer,
    role: () => 'host',
    watch: {
      alive: () => alive,
      reached: (role) => did.push(`reached as ${role}`),
      caller: (event, caller) => did.push(`caller ${caller} ${event}`),
      signallingClosed: (reason, link) => did.push(`closed (${reason}) with link ${link}`),
    },
    status: (text, kind) => did.push(`status ${kind}: ${text}`),
    onProgress: () => did.push('progress'),
    greeted: { get: () => greeted, set: (value) => (greeted = value) },
    resetPeer: () => did.push('peer replaced'),
    recover: (grace) => did.push(grace ? 'recover after grace' : 'recover now'),
  });
  return { sink, did, peer, setAlive: (value: boolean) => (alive = value) };
}

describe('createSignalingSink', () => {
  it('greets the first page that reaches the lobby on the peer it has', () => {
    const p = page();
    p.sink.onPeerConnected!();
    expect(p.did).toEqual(['reached as host', 'hello sent']);
  });

  it('gives a page that reaches it later a fresh peer', () => {
    const p = page();
    p.sink.onPeerConnected!();
    p.did.length = 0;
    p.sink.onPeerConnected!();
    expect(p.did).toEqual(['peer replaced', 'reached as host', 'hello sent']);
  });

  it('answers for the friend’s connection and passes on who dialled', () => {
    const p = page();
    expect(p.sink.linkAlive!()).toBe(false);
    p.setAlive(true);
    expect(p.sink.linkAlive!()).toBe(true);
    p.sink.onCaller!('held', 2);
    expect(p.did).toEqual(['caller 2 held']);
  });

  it('leaves a session alone whose direct link is up when the signaling stream ends', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const p = page('connected');
    p.sink.onPeerDisconnected!('tailcat stream closed');
    expect(p.did).toEqual(['closed (tailcat stream closed) with link connected']);
    p.peer.connectionState = 'connecting';
    p.sink.onPeerDisconnected!('tailcat stream closed');
    expect(p.did.at(-1)).toBe('recover after grace');
    info.mockRestore();
  });

  it('goes back to waiting when the stream ends without a link', () => {
    const p = page('new');
    p.sink.onPeerDisconnected!(undefined);
    expect(p.did).toEqual(['closed (undefined) with link new', 'status idle: Peer disconnected', 'recover now']);
  });

  it('says what the transport says, as still connecting', () => {
    const p = page();
    p.sink.onStatus!('Your friend is joining…');
    expect(p.did).toEqual(['status connecting: Your friend is joining…', 'progress']);
  });
});
