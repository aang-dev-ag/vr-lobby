/**
 * Hands the microphone's samples to the neural face worker (src/avatar/neural/), straight from the
 * audio thread: the page's own thread never sees them. Mono, at the audio context's rate, in pieces
 * of about 10 ms; the worker brings them to 16 kHz.
 *
 * The worker's port comes in a message: { port }.
 */
class PcmTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.out = null;
    this.piece = new Float32Array(Math.max(128, Math.round(sampleRate / 100 / 128) * 128));
    this.filled = 0;
    this.port.onmessage = (event) => {
      this.out = event.data.port ?? null;
    };
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!this.out) return true;
    const { piece } = this;
    if (channel) piece.set(channel.subarray(0, piece.length - this.filled), this.filled);
    else piece.fill(0, this.filled, Math.min(piece.length, this.filled + 128));
    this.filled += 128;
    if (this.filled >= piece.length) {
      // A copy: the worker takes ownership of it, and this buffer is filled again.
      const copy = piece.slice();
      this.out.postMessage(copy, [copy.buffer]);
      this.filled = 0;
    }
    return true;
  }
}

registerProcessor('vr-lobby-pcm-tap', PcmTap);
