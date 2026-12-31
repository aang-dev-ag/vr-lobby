/**
 * Stereo for the sound of a shared screen between the two players. A browser plays, and sends, Opus as mono
 * unless its own session description says `stereo=1` for it, and neither Chromium's offer nor its answer does
 * by itself. The first audio section is the voice (the host offers it first) and is left as it is.
 */
export function stereoScreenSound(sdp: string): string {
  const newline = sdp.includes('\r\n') ? '\r\n' : '\n';
  let audioSections = 0;
  return sdp
    .split(/^(?=m=)/m)
    .map((section) => {
      if (!section.startsWith('m=audio') || ++audioSections === 1) return section;
      const payload = /^a=rtpmap:(\d+) opus\/48000\/2\r?$/im.exec(section)?.[1];
      if (payload === undefined) return section;
      const fmtp = new RegExp(`^a=fmtp:${payload} ([^\r\n]*)`, 'm');
      if (!fmtp.test(section)) return section.replace(new RegExp(`^(a=rtpmap:${payload} [^\r\n]*)`, 'm'), `$1${newline}a=fmtp:${payload} stereo=1;sprop-stereo=1`);
      return section.replace(fmtp, (_, said: string) => {
        const kept = said.split(';').filter((p) => p && !/^(sprop-)?stereo=/.test(p.trim()));
        return `a=fmtp:${payload} ${[...kept, 'stereo=1', 'sprop-stereo=1'].join(';')}`;
      });
    })
    .join('');
}
