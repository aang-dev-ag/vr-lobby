/**
 * A slow path between two pages on this machine, for scripts/check-two-peers.mjs. Browsers cannot
 * throttle WebRTC, so each page is given, instead of the other's UDP candidates, ports of this relay,
 * which passes everything on (poses, voice and data channels alike) at a limited rate, late by a
 * fixed delay, and dropping what does not fit its queue, as a slow line does.
 *
 * Needs Chromium to show real addresses: `--disable-features=WebRtcHideLocalIpsWithMdns`.
 */
import { createSocket } from 'node:dgram';

/** Runs in the page: the other side's candidates are swapped for the relay's, and arrivals are noted. */
const inPage = () => {
  const proto = RTCPeerConnection.prototype;
  const addIceCandidate = proto.addIceCandidate;
  proto.addIceCandidate = async function (init) {
    const parts = init?.candidate?.split(' ');
    // foundation component transport priority address port typ type ...
    if (!parts) return addIceCandidate.call(this, init);
    if (parts[2].toLowerCase() !== 'udp' || !/^\d+\.\d+\.\d+\.\d+$/.test(parts[4])) return undefined;
    const port = await window.__slowFront(parts[4], Number(parts[5]));
    if (port === 0) return undefined;
    parts[5] = String(port);
    return addIceCandidate.call(this, { candidate: parts.join(' '), sdpMid: init.sdpMid, sdpMLineIndex: init.sdpMLineIndex });
  };
  const setRemoteDescription = proto.setRemoteDescription;
  proto.setRemoteDescription = function (description) {
    const sdp = description.sdp?.replace(/^a=candidate:.*\r?\n/gm, '');
    return setRemoteDescription.call(this, { type: description.type, sdp });
  };

  /** When each pose packet arrived, and the most that was ever queued to leave on the control channel. */
  window.__link = { poses: [], queued: 0 };
  const watch = (dc) => {
    if (dc.label === 'avatar') dc.addEventListener('message', () => window.__link.poses.push(performance.now()));
    if (dc.label === 'control') {
      const send = dc.send;
      dc.send = (data) => {
        send.call(dc, data);
        window.__link.queued = Math.max(window.__link.queued, dc.bufferedAmount);
      };
    }
    return dc;
  };
  const createDataChannel = proto.createDataChannel;
  proto.createDataChannel = function (...args) {
    return watch(createDataChannel.apply(this, args));
  };
  window.RTCPeerConnection = class extends RTCPeerConnection {
    constructor(...args) {
      super(...args);
      this.addEventListener('datachannel', (ev) => watch(ev.channel));
    }
  };
};

export async function slowLink(context, { bytesPerSec, delayMs = 40, queueBytes = 96 * 1024 }) {
  /** One relay port for each real endpoint: what is sent to it goes on to that endpoint. */
  const fronts = new Map();
  let closed = false;
  /** When a packet found the queue full, and how late this relay itself was with what it sent: [at, ms]. */
  const drops = [];
  const late = [];

  const front = (address, port) => {
    const key = `${address}:${port}`;
    let made = fronts.get(key);
    if (made) return made;
    const socket = createSocket('udp4');
    // Each destination has its own line, so each direction has one.
    let free = 0;
    let queued = 0;
    socket.on('message', (data, from) => {
      if (queued + data.length > queueBytes) return void drops.push(Date.now());
      queued += data.length;
      const now = performance.now();
      free = Math.max(free, now) + (data.length / bytesPerSec) * 1000;
      const sent = free;
      setTimeout(() => (queued -= data.length), sent - now);
      void front(from.address, from.port).then((source) => {
        setTimeout(() => {
          late.push([Date.now(), performance.now() - sent - delayMs]);
          if (!closed && source) source.socket.send(data, port, address);
        }, Math.max(0, sent + delayMs - performance.now()));
      });
    });
    made = new Promise((done) => {
      // An address that cannot be bound gets no port. Later, a port that cannot be reached is reported
      // on the socket too (Windows), which is no failure of the relay.
      socket.on('error', () => done(null));
      socket.bind(0, address, () => done({ socket, port: socket.address().port }));
    });
    fronts.set(key, made);
    return made;
  };

  await context.exposeFunction('__slowFront', async (address, port) => (await front(address, port))?.port ?? 0);
  await context.addInitScript(inPage);

  return {
    drops,
    late,
    async close() {
      closed = true;
      for (const made of fronts.values()) (await made)?.socket.close();
    },
  };
}
