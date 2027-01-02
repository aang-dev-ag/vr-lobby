/** Reads a zip file, which is how a plugin with its pictures and models is handed around. */
const END = 0x06054b50;
const ENTRY = 0x02014b50;
/** Stands for a value that is only in the zip64 records, which files over 4 GiB need. */
const ELSEWHERE = 0xffffffff;

export interface ZipEntry {
  path: string;
  size: number;
  bytes: () => Promise<Blob>;
}

/**
 * Handed over whole and not as the file's stream: each piece of a stream waits for its turn on the page, which draws the
 * room meanwhile, and a large file has hundreds.
 */
async function inflate(packed: Blob): Promise<Blob> {
  const bytes = new Uint8Array(await packed.arrayBuffer());
  const unpacked = new DecompressionStream('deflate-raw');
  const result = new Response(unpacked.readable).blob();
  const writer = unpacked.writable.getWriter();
  const [blob] = await Promise.all([result, writer.write(bytes), writer.close()]);
  return blob;
}

const damaged = (): Error => new Error('that zip file is damaged, or not all of it is here');

/** What is in it, folders left out; each is unpacked when it is asked for. Throws with words for the player. */
export async function readZip(zip: Blob): Promise<ZipEntry[]> {
  const view = async (from: number, to: number): Promise<DataView> => new DataView(await zip.slice(from, to).arrayBuffer());
  // The end record is 22 bytes and a comment of at most 64 KiB.
  const tailAt = Math.max(0, zip.size - 65_557);
  const tail = await view(tailAt, zip.size);
  let end = tail.byteLength - 22;
  while (end >= 0 && tail.getUint32(end, true) !== END) end--;
  if (end < 0) throw damaged();
  const [count, length, start] = [tail.getUint16(end + 10, true), tail.getUint32(end + 12, true), tail.getUint32(end + 16, true)];
  if (start === ELSEWHERE || count === 0xffff) throw new Error('that zip file is of a kind that cannot be read here: unpack it and add the folder');
  if (start + length > zip.size) throw damaged();

  const list = await view(start, start + length);
  const entries: ZipEntry[] = [];
  const names = new TextDecoder();
  for (let at = 0, i = 0; i < count; i++) {
    if (at + 46 > list.byteLength || list.getUint32(at, true) !== ENTRY) throw damaged();
    const u16 = (offset: number): number => list.getUint16(at + offset, true);
    const u32 = (offset: number): number => list.getUint32(at + offset, true);
    const [flags, method, packed, size, nameLength, headerAt] = [u16(8), u16(10), u32(20), u32(24), u16(28), u32(42)];
    const path = names.decode(new Uint8Array(list.buffer, at + 46, nameLength)).replaceAll('\\', '/');
    at += 46 + nameLength + u16(30) + u16(32);
    if (path.endsWith('/')) continue;
    if (flags & 1) throw new Error('that zip file has a password');
    if (method !== 0 && method !== 8) throw new Error(`"${path}" is packed in a way that cannot be read here: unpack the zip and add the folder`);
    entries.push({
      path,
      size,
      async bytes() {
        // The name and the extra field can be longer here than in the list.
        const header = await view(headerAt, headerAt + 30);
        if (header.byteLength < 30) throw damaged();
        const from = headerAt + 30 + header.getUint16(26, true) + header.getUint16(28, true);
        const body = zip.slice(from, from + packed);
        try {
          const blob = method === 0 ? body : await inflate(body);
          if (blob.size === size) return blob;
        } catch {
          // Said below.
        }
        throw damaged();
      },
    });
  }
  return entries;
}
