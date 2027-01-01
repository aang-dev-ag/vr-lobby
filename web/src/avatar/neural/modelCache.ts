/**
 * Gets a model's files: from the browser's private file system (OPFS) when they are there, else from
 * where the model is published, keeping them for next time. Without OPFS the browser's HTTP cache is
 * all there is. Runs in the worker.
 */
import { modelBytes, NEURAL_MODELS, type ModelFile, type NeuralModel } from './config.ts';

export interface LoadedModel {
  graph: Uint8Array;
  /** The weights, when they are a file of their own. */
  weights: Uint8Array | null;
  /** Every file was already in the browser. */
  cached: boolean;
}

async function folder(): Promise<FileSystemDirectoryHandle | null> {
  try {
    return (await navigator.storage?.getDirectory?.()) ?? null;
  } catch {
    // No private file system here (an old browser, or storage switched off).
    return null;
  }
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function kept(dir: FileSystemDirectoryHandle, file: ModelFile): Promise<Uint8Array | null> {
  try {
    const found = await (await dir.getFileHandle(file.cacheName)).getFile();
    // A download that was cut off leaves a short file.
    if (found.size !== file.bytes) return null;
    return new Uint8Array(await found.arrayBuffer());
  } catch {
    // Not there yet.
    return null;
  }
}

async function download(file: ModelFile, progress: (loaded: number) => void): Promise<Uint8Array> {
  const response = await fetch(file.url, { mode: 'cors', credentials: 'omit' });
  if (!response.ok || !response.body) throw new Error(`the model could not be downloaded (HTTP ${response.status})`);
  const total = Number(response.headers.get('content-length')) || file.bytes;
  if (file.sha256 && total !== file.bytes) throw new Error('the model on the server is not the expected file');
  const bytes = new Uint8Array(total);
  const reader = response.body.getReader();
  let loaded = 0;
  let told = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (loaded + value.length > bytes.length) throw new Error('the model is larger than it should be');
    bytes.set(value, loaded);
    loaded += value.length;
    if (loaded - told >= 1_000_000) {
      told = loaded;
      progress(loaded);
    }
  }
  if (loaded !== total) throw new Error(`the model's download ended early (${loaded} of ${total} bytes)`);
  progress(loaded);
  return bytes;
}

async function loadFile(dir: FileSystemDirectoryHandle | null, file: ModelFile, progress: (loaded: number) => void): Promise<{ bytes: Uint8Array; cached: boolean }> {
  const checked = file.sha256 !== '';
  const had = dir && checked ? await kept(dir, file) : null;
  if (had) {
    progress(had.length);
    return { bytes: had, cached: true };
  }
  const bytes = await download(file, progress);
  if (checked) {
    if ((await sha256(bytes)) !== file.sha256) throw new Error('the downloaded model is not the expected file');
    if (dir) {
      try {
        const writable = await (await dir.getFileHandle(file.cacheName, { create: true })).createWritable();
        await writable.write(bytes as Uint8Array<ArrayBuffer>);
        await writable.close();
      } catch (err) {
        // Out of room, or not allowed: it works without, and is downloaded again next time.
        console.warn('[vr-lobby] the face model could not be kept in the browser:', err);
      }
    }
  }
  return { bytes, cached: false };
}

/** The model's files, checked against what was published. `progress`: bytes so far, of all there are. */
export async function loadModel(model: NeuralModel, progress: (loaded: number, total: number) => void): Promise<LoadedModel> {
  const dir = await folder();
  const total = modelBytes(model);
  const graph = await loadFile(dir, model.graph, (loaded) => progress(loaded, total));
  const weights = model.weights ? await loadFile(dir, model.weights, (loaded) => progress(model.graph.bytes + loaded, total)) : null;
  return { graph: graph.bytes, weights: weights?.bytes ?? null, cached: graph.cached && (weights?.cached ?? true) };
}

/** Deletes every kept file of every build of the model; how many there were. */
export async function forgetModels(): Promise<number> {
  const dir = await folder();
  if (!dir) return 0;
  let removed = 0;
  for (const model of Object.values(NEURAL_MODELS)) {
    for (const file of [model.graph, model.weights]) {
      if (!file) continue;
      try {
        await dir.removeEntry(file.cacheName);
        removed++;
      } catch {
        // There was none.
      }
    }
  }
  return removed;
}
