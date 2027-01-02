/**
 * Waits until the persona host has done what it was told. It makes digests, on another thread, which on a busy
 * computer takes longer than any time picked here: so each turn also waits for a digest asked for after its own.
 */
export async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await crypto.subtle.digest('SHA-256', new Uint8Array(1));
  }
}
