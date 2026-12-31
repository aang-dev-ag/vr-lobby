import { describe, expect, it } from 'vitest';
import { stereoScreenSound } from './stereoSdp.ts';

const audio = (mid: number, fmtp = true): string =>
  [`m=audio 9 UDP/TLS/RTP/SAVPF 111`, `a=mid:${mid}`, 'a=rtpmap:111 opus/48000/2', ...(fmtp ? ['a=fmtp:111 minptime=10;useinbandfec=1'] : [])].join('\r\n') + '\r\n';

describe('the screen sound between the players', () => {
  it('is stereo, and the voice is left as it is', () => {
    const out = stereoScreenSound(`v=0\r\n${audio(0)}${audio(2)}${audio(3, false)}`);
    const [, voice, second, third] = out.split(/^(?=m=)/m);
    expect(voice).toBe(audio(0));
    expect(second).toContain('a=fmtp:111 minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1\r\n');
    expect(third).toContain('a=rtpmap:111 opus/48000/2\r\na=fmtp:111 stereo=1;sprop-stereo=1\r\n');
    expect(stereoScreenSound(out)).toBe(out);
  });
});
