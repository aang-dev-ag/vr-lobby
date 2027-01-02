/** The desktop helper's setup file: read from this site, filled in for this page, and saved to the player's downloads. */
import { HELPER_VERSION } from './helperMessages.ts';

export const HELPER_INSTALLER_FILE = 'vr-lobby-helper-setup.cmd';

/** The helper version inside a setup file, from the line vite.config.ts writes; 0 when it has none. */
export function installerVersion(installer: string): number {
  return Number(/^rem vr-lobby helper version (\d{1,6})\r?$/m.exec(installer)?.[1] ?? 0);
}

/**
 * The name a setup is saved under. It carries the version because browsers add "(1)" to a repeated
 * name, which leaves the plain name on the oldest file in the downloads folder.
 */
export function installerDownloadName(version: number): string {
  return `vr-lobby-helper-setup-v${version}.cmd`;
}

/**
 * Pairs the installer template with the page it is downloaded from: the helper then accepts
 * this exact origin without a token (a browser cannot forge its origin to the helper), and
 * updates itself only from `pageUrl`'s folder.
 */
export function personaliseInstaller(template: string, origin: string, pageUrl = `${origin}/`): string {
  if (!/^https?:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(origin)) throw new Error(`unsupported page origin: ${origin}`);
  if (!template.includes('__VRL_ORIGIN__')) throw new Error('installer template is missing its origin slot');
  const updateUrl = new URL('desktop-agent.ps1', pageUrl);
  // Left empty (no updating from the page) for an address the helper would not accept.
  const usable = updateUrl.origin === origin && /^(\/[A-Za-z0-9._~-]+)+$/.test(updateUrl.pathname);
  return template
    .replace('__VRL_ORIGIN__', origin)
    .replace('__VRL_UPDATE_URL__', usable ? origin + updateUrl.pathname : '');
}

/**
 * Downloads the newest setup; gives the name it is saved under. Running it installs the helper, or replaces an older
 * one. A copy older than this page expects (a cache just after a release) is refused, not offered.
 */
export async function downloadInstaller(): Promise<string> {
  const res = await fetch(`./${HELPER_INSTALLER_FILE}?t=${Date.now()}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const template = await res.text();
  const version = installerVersion(template);
  if (version < HELPER_VERSION) {
    throw new Error(`version ${HELPER_VERSION} is still being published, try again in a few minutes`);
  }
  const fileName = installerDownloadName(version);
  const file = personaliseInstaller(template, window.location.origin, window.location.href);
  const url = URL.createObjectURL(new Blob([file], { type: 'application/octet-stream' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return fileName;
}
