import { describe, expect, it } from 'vitest';
import { stereoOpus } from './stereoSdp.ts';

const sdp = [
  'v=0',
  'a=group:BUNDLE 0 1 2',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111 63',
  'a=mid:0',
  'a=rtpmap:111 opus/48000/2',
  'a=fmtp:111 minptime=10;useinbandfec=1',
  'a=rtpmap:63 red/48000/2',
  'a=fmtp:63 111/111',
  'm=video 9 UDP/TLS/RTP/SAVPF 102',
  'a=mid:1',
  'a=rtpmap:102 H264/90000',
  'a=fmtp:102 packetization-mode=1',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=mid:2',
  'a=rtpmap:111 opus/48000/2',
  'a=fmtp:111 minptime=10;useinbandfec=1',
  '',
].join('\r\n');

describe('stereoOpus', () => {
  it('asks for stereo in the sections it is told, and leaves the rest as they were', () => {
    const out = stereoOpus(sdp, (mid) => mid === '2');
    const lines = out.split('\r\n');
    expect(lines.length).toBe(sdp.split('\r\n').length);
    expect(lines[5]).toBe('a=fmtp:111 minptime=10;useinbandfec=1');
    expect(lines[11]).toBe('a=fmtp:102 packetization-mode=1');
    expect(lines[15]).toBe('a=fmtp:111 minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1');
  });

  it('takes every audio section when none is named, and says it once however often it is asked', () => {
    const once = stereoOpus(sdp);
    expect(once.match(/;stereo=1;sprop-stereo=1/g)?.length).toBe(2);
    expect(once).toContain('a=fmtp:63 111/111');
    expect(stereoOpus(once)).toBe(once);
  });

  it('replaces a mono that was said, and adds the line when Opus has none', () => {
    expect(stereoOpus('m=audio 9 X 111\na=mid:0\na=rtpmap:111 opus/48000/2\na=fmtp:111 stereo=0;usedtx=1\n')).toBe(
      'm=audio 9 X 111\na=mid:0\na=rtpmap:111 opus/48000/2\na=fmtp:111 usedtx=1;stereo=1;sprop-stereo=1\n',
    );
    expect(stereoOpus('m=audio 9 X 96\r\na=mid:0\r\na=rtpmap:96 opus/48000/2\r\na=sendonly\r\n')).toBe(
      'm=audio 9 X 96\r\na=mid:0\r\na=rtpmap:96 opus/48000/2\r\na=fmtp:96 stereo=1;sprop-stereo=1\r\na=sendonly\r\n',
    );
  });

  it('leaves a description without Opus alone', () => {
    const other = 'v=0\r\nm=audio 9 X 0\r\na=mid:0\r\na=rtpmap:0 PCMU/8000\r\n';
    expect(stereoOpus(other)).toBe(other);
  });
});
