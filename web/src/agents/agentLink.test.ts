import { describe, expect, it } from 'vitest';
import { DEFAULT_BRIDGE_URL, isCurrentPairing, loadAgentPairing, parseAgentFragment, parseAgentPairing, saveAgentPairing, stripAgentFragment } from './agentLink';
import { MINIMAL_DEFAULT_PORT, MINIMAL_WS_PATH } from '../minimalBridge/wire.ts';

const URL_ = 'ws://127.0.0.1:47815/minimal/v1';

describe('pairing', () => {
  const token = 'A'.repeat(43);
  const fragment = `#agent=${encodeURIComponent(`${URL_}?token=${token}`)}`;

  it('reads the fragment the bridge prints', () => {
    expect(parseAgentFragment(fragment)).toEqual({ url: URL_, token });
    expect(parseAgentFragment(`#invite=tcABC&${fragment.slice(1)}`)).toEqual({ url: URL_, token });
    expect(parseAgentFragment('#invite=tcABC')).toBeNull();
    expect(parseAgentFragment('')).toBeNull();
  });

  it('accepts pairing links over ws and wss on loopback', () => {
    const secure = 'wss://127.0.0.1:47815/minimal/v1';
    expect(parseAgentFragment(`#agent=${encodeURIComponent(`${secure}?token=${token}`)}`)).toEqual({ url: secure, token });
    expect(isCurrentPairing({ url: URL_, token })).toBe(true);
    expect(isCurrentPairing({ url: secure, token })).toBe(true);
    expect(parseAgentFragment(`#agent=${encodeURIComponent(`wss://evil.example/minimal/v1?token=${token}`)}`)).toBeNull();
  });

  it('takes a bare token for a bridge at its usual address', () => {
    expect(DEFAULT_BRIDGE_URL).toBe(`ws://127.0.0.1:${MINIMAL_DEFAULT_PORT}${MINIMAL_WS_PATH}`);
  });

  it.each([
    'ws://evil.example/minimal/v1?token=x',
    'ws://127.0.0.1.evil.example/minimal/v1?token=x',
    'ws://127.0.0.1@evil.example/minimal/v1?token=x',
    'https://127.0.0.1/minimal/v1?token=x',
    // Not the bridge's socket for the page.
    'ws://127.0.0.1:47815/page?token=x',
    `${URL_}?token=`,
    'nonsense',
  ])('refuses %s', (address) => {
    expect(parseAgentFragment(`#agent=${encodeURIComponent(address)}`)).toBeNull();
  });

  it('takes its part out of the fragment and leaves the rest as it was', () => {
    expect(stripAgentFragment(fragment)).toBe('');
    expect(stripAgentFragment(`#invite=tcA%2BB&${fragment.slice(1)}`)).toBe('#invite=tcA%2BB');
    expect(stripAgentFragment('#agents=1')).toBe('#agents=1');
    expect(stripAgentFragment('')).toBe('');
  });

  it('accepts a pasted link, address or bare token', () => {
    expect(parseAgentPairing(` https://example.github.io/vr-lobby/${fragment} `)).toEqual({ url: URL_, token });
    expect(parseAgentPairing(`${URL_}?token=${token}`)).toEqual({ url: URL_, token });
    expect(parseAgentPairing(token)).toEqual({ url: DEFAULT_BRIDGE_URL, token });
    expect(parseAgentPairing('hello')).toBeNull();
  });

  it('survives storage that is empty, broken or unavailable', () => {
    const data = new Map<string, string>();
    const storage = {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    };
    expect(loadAgentPairing(storage)).toBeNull();
    saveAgentPairing(storage, { url: URL_, token });
    expect(loadAgentPairing(storage)).toEqual({ url: URL_, token });
    // A stored pairing with an unknown path counts as none.
    saveAgentPairing(storage, { url: 'ws://127.0.0.1:47815/page', token });
    expect(loadAgentPairing(storage)).toBeNull();
    data.set([...data.keys()][0]!, '{"url":1}');
    expect(loadAgentPairing(storage)).toBeNull();
    saveAgentPairing(storage, null);
    expect(data.size).toBe(0);
    const blocked = () => {
      throw new Error('blocked');
    };
    const none = { getItem: blocked, setItem: blocked, removeItem: blocked };
    expect(loadAgentPairing(none)).toBeNull();
    expect(() => saveAgentPairing(none, null)).not.toThrow();
  });
});

