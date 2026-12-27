import { describe, expect, it } from 'vitest';
import {
  lobbyFileText,
  openSealedLobby,
  parseLobbyFile,
  readUnlockedLobby,
  sealLobby,
  writeUnlockedLobby,
} from './passwordLobby.ts';

const FAST = 1000;
const input = { name: 'Our Lobby', addr: 'tcABC123', password: 'correct horse battery' };

describe('password lobby', () => {
  it('survives the published file and opens only with the right password', async () => {
    const text = lobbyFileText(await sealLobby(input, FAST));
    expect(text).not.toContain(input.addr);
    expect(text).not.toContain(input.password);
    const lobby = parseLobbyFile(JSON.parse(text))!;
    expect(lobby.name).toBe('Our Lobby');
    expect(await openSealedLobby(lobby, input.password)).toBe('tcABC123');
    expect(await openSealedLobby(lobby, 'wrong password')).toBeNull();
  });

  it('treats an empty or malformed file as no lobby', async () => {
    const lobby = await sealLobby(input, FAST);
    for (const file of [null, {}, { lobby: null }, { lobby: { ...lobby, v: 2 } }, { lobby: { ...lobby, iv: 1 } }]) {
      expect(parseLobbyFile(file)).toBeNull();
    }
    expect(parseLobbyFile({ lobby: { ...lobby, iterations: 1e12 } })).toBeNull();
  });

  it('remembers an unlocked lobby until a new one is published', async () => {
    const items = new Map<string, string>();
    const storage = {
      getItem: (k: string) => items.get(k) ?? null,
      setItem: (k: string, v: string) => void items.set(k, v),
      removeItem: (k: string) => void items.delete(k),
    };
    const lobby = await sealLobby(input, FAST);
    expect(readUnlockedLobby(lobby, storage)).toBeNull();
    writeUnlockedLobby(lobby, input.addr, storage);
    expect(readUnlockedLobby(lobby, storage)).toBe(input.addr);
    expect(readUnlockedLobby(await sealLobby(input, FAST), storage)).toBeNull();
  });
});
