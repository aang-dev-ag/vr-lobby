import { createServer } from 'node:http';
import { isLoopbackHost, tokenMatches } from './security.js';
import { SpeechError } from './transcribe.js';

/**
 * A speech server for another machine: it takes what the bridge's `--stt-url` posts and has it written
 * down by a program there (`--stt-cmd`). For recognisers that are a command and not a server.
 */

/** A 30 s recording is under 1 MiB; the rest is the form around it. */
const MAX_BODY_BYTES = 2 * 1024 * 1024;

const STATUS = /** @type {Record<string, number>} */ ({ invalid: 400, stt_busy: 503, stt_timeout: 504 });

/**
 * @param {object} opts
 * @param {string} opts.host  Address of this machine to listen on.
 * @param {number} opts.port  0 picks a free one.
 * @param {import('./transcribe.js').Transcriber} opts.transcriber
 * @param {string} [opts.key]  Asked of every caller as a bearer token. Needed unless `host` is this machine alone.
 * @param {(line: string) => void} [opts.log]
 */
export async function startRelay({ host, port, transcriber, key, log = () => {} }) {
  if (!transcriber.about) throw new Error('The relay needs --stt-cmd: the program that writes down a recording');
  if (!key && !isLoopbackHost(host)) {
    throw new Error(`Listening on ${host} lets other machines send recordings. Put a key of your choice in the environment as LOBBY_STT_KEY, here and for the bridge`);
  }

  const server = createServer(async (req, res) => {
    /** @param {number} status @param {object} body */
    const answer = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
    };
    try {
      if (req.method !== 'POST') return answer(405, { error: 'Post the recording as the multipart field "file"' });
      if (key && !tokenMatches((req.headers.authorization ?? '').replace(/^Bearer /, ''), key)) {
        req.resume();
        return answer(401, { error: 'The key is missing or wrong' });
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) return answer(413, { error: 'The recording is too long' });
        chunks.push(chunk);
      }
      let file;
      try {
        const type = String(req.headers['content-type']);
        file = (await new Response(new Uint8Array(Buffer.concat(chunks)), { headers: { 'Content-Type': type } }).formData()).get('file');
      } catch {
        file = null;
      }
      if (!file || typeof file === 'string') return answer(400, { error: 'Post the recording as the multipart field "file"' });
      const audio = Buffer.from(await file.arrayBuffer()).toString('base64');
      answer(200, { text: await transcriber.transcribe(audio) });
    } catch (err) {
      // The bridge that asked tells its player that no words were heard.
      if (err instanceof SpeechError && err.code === 'stt_empty') return answer(200, { text: '' });
      if (!(err instanceof SpeechError)) log(`A recording could not be taken: ${err instanceof Error ? err.message : String(err)}`);
      answer((err instanceof SpeechError && STATUS[err.code]) || 500, { error: err instanceof SpeechError ? err.message : 'It could not be written down' });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(undefined));
  });

  return {
    port: /** @type {import('node:net').AddressInfo} */ (server.address()).port,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await transcriber.close();
    },
  };
}
