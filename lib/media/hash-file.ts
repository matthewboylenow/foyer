/**
 * SHA-256 of a File in the browser, slice by slice, so a multi-gigabyte
 * video never has to fit in memory. The hash is what the Raspberry Pis
 * verify the downloaded file against, so it is computed from the very
 * bytes being uploaded. Yields to the event loop between slices so the
 * progress bar keeps moving.
 */
import { Sha256Stream } from '@/lib/manifest/sha256';

const SLICE = 8 * 1024 * 1024;

export async function hashFile(file: Blob, onProgress?: (fraction: number) => void): Promise<string> {
  const h = new Sha256Stream();
  for (let off = 0; off < file.size; off += SLICE) {
    const buf = await file.slice(off, Math.min(file.size, off + SLICE)).arrayBuffer();
    h.update(new Uint8Array(buf));
    onProgress?.(Math.min(1, (off + buf.byteLength) / Math.max(1, file.size)));
    await new Promise((r) => setTimeout(r, 0));
  }
  onProgress?.(1);
  return h.digestHex();
}

/** Duration and dimensions from the browser's own decoder (null when it cannot read them). */
export function readVideoMetadata(file: Blob): Promise<{ durationSec: number | null; width: number | null; height: number | null }> {
  return new Promise((resolve) => {
    if (typeof document === 'undefined') return resolve({ durationSec: null, width: null, height: null });
    const el = document.createElement('video');
    el.preload = 'metadata';
    const url = URL.createObjectURL(file);
    const done = (v: { durationSec: number | null; width: number | null; height: number | null }) => {
      URL.revokeObjectURL(url);
      resolve(v);
    };
    el.onloadedmetadata = () => done({ durationSec: Number.isFinite(el.duration) ? Math.round(el.duration * 10) / 10 : null, width: el.videoWidth || null, height: el.videoHeight || null });
    el.onerror = () => done({ durationSec: null, width: null, height: null });
    el.src = url;
  });
}
