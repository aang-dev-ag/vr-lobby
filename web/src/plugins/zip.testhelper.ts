const join = (parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const all = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
};
/** `fields`: where, how many bytes, and the value. */
const record = (length: number, fields: ReadonlyArray<readonly [number, 2 | 4, number]>): Uint8Array => {
  const view = new DataView(new ArrayBuffer(length));
  for (const [at, bytes, value] of fields) {
    if (bytes === 2) view.setUint16(at, value, true);
    else view.setUint32(at, value, true);
  }
  return new Uint8Array(view.buffer);
};
const deflate = async (raw: Uint8Array<ArrayBuffer>): Promise<Uint8Array> =>
  new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());

/** A zip file as the systems' own tools write it, each file deflated unless `stored`, with `extra` bytes more in each header. */
export async function makeZip(files: Record<string, string>, { stored = false, extra = 0 } = {}): Promise<Blob> {
  const text = new TextEncoder();
  const parts: Uint8Array[] = [];
  const list: Uint8Array[] = [];
  let at = 0;
  for (const [path, content] of Object.entries(files)) {
    const name = text.encode(path);
    const raw = text.encode(content);
    const body = stored ? raw : await deflate(raw);
    const header = join([record(30, [[0, 4, 0x04034b50], [26, 2, name.length], [28, 2, extra]]), name, new Uint8Array(extra)]);
    parts.push(header, body);
    list.push(record(46, [[0, 4, 0x02014b50], [10, 2, stored ? 0 : 8], [20, 4, body.length], [24, 4, raw.length], [28, 2, name.length], [42, 4, at]]), name);
    at += header.length + body.length;
  }
  const directory = join(list);
  const end = record(22, [[0, 4, 0x06054b50], [10, 2, Object.keys(files).length], [12, 4, directory.length], [16, 4, at]]);
  return new Blob([join([...parts, directory, end])]);
}
