/**
 * The Wyoming protocol (`rhasspy/wyoming`): over TCP, each event is a line of JSON, then optionally
 * `data_length` bytes of JSON and `payload_length` bytes of sound. The bridge forwards the TCP
 * stream as it is, so the framing is here. Where a message of the stream ends means nothing.
 */

export const WYOMING_MAX_LINE = 64 * 1024;
export const WYOMING_MAX_DATA = 1024 * 1024;
export const WYOMING_MAX_PAYLOAD = 4 * 1024 * 1024;

export interface WyomingEvent {
  type: string;
  data: Record<string, unknown>;
  /** Empty where the event has none. */
  payload: Uint8Array<ArrayBuffer>;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeWyoming(type: string, data: Record<string, unknown> = {}, payload?: Uint8Array): Uint8Array<ArrayBuffer> {
  const body = encoder.encode(JSON.stringify(data));
  const extra = payload?.length ?? 0;
  const header = encoder.encode(`${JSON.stringify({ type, data_length: body.length, ...(extra ? { payload_length: extra } : {}) })}\n`);
  const out = new Uint8Array(header.length + body.length + extra);
  out.set(header);
  out.set(body, header.length);
  if (payload && extra) out.set(payload, header.length + body.length);
  return out;
}

interface Header {
  type: string;
  data: Record<string, unknown>;
  dataLength: number;
  payloadLength: number;
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function length(value: unknown, max: number): number {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) throw new Error('a Wyoming event is too large');
  return value;
}

function readHeader(line: Uint8Array): Header {
  const header = object(JSON.parse(decoder.decode(line)) as unknown);
  return {
    type: typeof header['type'] === 'string' ? header['type'] : '',
    data: object(header['data']),
    dataLength: length(header['data_length'], WYOMING_MAX_DATA),
    payloadLength: length(header['payload_length'], WYOMING_MAX_PAYLOAD),
  };
}

/** Takes the stream in the pieces it arrives in, and gives the events that are whole. */
export class WyomingDecoder {
  private buffer = new Uint8Array(4096);
  private start = 0;
  private end = 0;
  /** How far the header line has been searched. */
  private scanned = 0;
  private header: Header | null = null;

  /** Throws on a stream that is not Wyoming; nothing more can be read from it then. */
  push(chunk: Uint8Array): WyomingEvent[] {
    this.append(chunk);
    const events: WyomingEvent[] = [];
    for (let event = this.next(); event; event = this.next()) events.push(event);
    return events;
  }

  private append(chunk: Uint8Array): void {
    if (this.end + chunk.length > this.buffer.length) {
      const held = this.end - this.start;
      let size = this.buffer.length;
      while (size < held + chunk.length) size *= 2;
      const grown = size === this.buffer.length ? this.buffer : new Uint8Array(size);
      grown.set(this.buffer.subarray(this.start, this.end));
      this.buffer = grown;
      this.scanned -= this.start;
      this.start = 0;
      this.end = held;
    }
    this.buffer.set(chunk, this.end);
    this.end += chunk.length;
  }

  private next(): WyomingEvent | null {
    if (!this.header) {
      let at = Math.max(this.scanned, this.start);
      while (at < this.end && this.buffer[at] !== 0x0a) at++;
      this.scanned = at;
      if (at - this.start >= WYOMING_MAX_LINE) throw new Error("a Wyoming event's first line is too long");
      if (at === this.end) return null;
      this.header = readHeader(this.buffer.subarray(this.start, at));
      this.start = at + 1;
    }
    const { type, data, dataLength, payloadLength } = this.header;
    if (this.end - this.start < dataLength + payloadLength) return null;
    const extra = dataLength ? object(JSON.parse(decoder.decode(this.buffer.subarray(this.start, this.start + dataLength))) as unknown) : {};
    const from = this.start + dataLength;
    const payload = this.buffer.slice(from, from + payloadLength);
    this.start = from + payloadLength;
    this.scanned = this.start;
    this.header = null;
    return { type, data: { ...data, ...extra }, payload };
  }
}
