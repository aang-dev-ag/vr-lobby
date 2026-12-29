/**
 * Stereo for the sound of a shared screen. A browser plays, and sends, Opus as mono unless the session
 * description says `stereo=1` for it; neither Chromium's offer nor its answer does by itself.
 */

/**
 * `sdp` with stereo asked for in the Opus of its audio sections; `wanted` picks them by `a=mid`. Voice stays
 * mono, so a caller with both names the section it means.
 */
export function stereoOpus(sdp: string, wanted: (mid: string) => boolean = () => true): string {
  const newline = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(newline);
  const out: string[] = [];
  for (let start = 0; start < lines.length; ) {
    let end = start + 1;
    while (end < lines.length && !lines[end].startsWith('m=')) end++;
    const section = lines.slice(start, end);
    start = end;
    const mid = section.find((l) => l.startsWith('a=mid:'))?.slice(6) ?? '';
    const payload = section[0].startsWith('m=audio')
      ? section.map((l) => /^a=rtpmap:(\d+) opus\/48000\/2$/i.exec(l)?.[1]).find((p) => p !== undefined)
      : undefined;
    if (payload === undefined || !wanted(mid)) {
      out.push(...section);
      continue;
    }
    const prefix = `a=fmtp:${payload} `;
    const said = section.some((l) => l.startsWith(prefix));
    for (const line of section) {
      if (line.startsWith(prefix)) {
        const kept = line
          .slice(prefix.length)
          .split(';')
          .filter((p) => p && !/^(sprop-)?stereo=/.test(p.trim()));
        out.push(prefix + [...kept, 'stereo=1', 'sprop-stereo=1'].join(';'));
      } else {
        out.push(line);
        if (!said && line.toLowerCase().startsWith(`a=rtpmap:${payload} opus/`)) out.push(`${prefix}stereo=1;sprop-stereo=1`);
      }
    }
  }
  return out.join(newline);
}
