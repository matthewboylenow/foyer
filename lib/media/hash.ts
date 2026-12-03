import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { eq, isNull } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { media } from '@/lib/db/schema';

/**
 * Content hashes for media rows. A Raspberry Pi stores files by hash and
 * verifies them before use (public/pi/foyer-agent.sh), so every file the
 * manifest lists should carry one. Bundled files (/media/...) are read
 * from public/; uploads are fetched from Blob once.
 */
export async function hashUrl(url: string): Promise<{ sha256: string; bytes: number } | null> {
  let buf: Buffer;
  if (url.startsWith('/media/')) {
    const rel = decodeURIComponent(url.slice('/media/'.length));
    if (rel.includes('..') || rel.startsWith('/')) return null;
    buf = await readFile(path.join(process.cwd(), 'public', 'media', rel));
  } else if (/^https:\/\/[^/]+\.public\.blob\.vercel-storage\.com\//.test(url)) {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    buf = Buffer.from(await res.arrayBuffer());
  } else {
    return null;
  }
  return { sha256: createHash('sha256').update(buf).digest('hex'), bytes: buf.length };
}

/** Fill in hashes for rows that lack one, a few at a time (cron). Returns
 *  how many rows were updated. */
export async function backfillMediaHashes(limit = 5): Promise<number> {
  const rows = await db.query.media.findMany({ where: isNull(media.sha256), limit, columns: { id: true, blobUrl: true } });
  let n = 0;
  for (const r of rows) {
    try {
      const h = await hashUrl(r.blobUrl);
      if (!h) continue;
      await db.update(media).set({ sha256: h.sha256, bytes: h.bytes }).where(eq(media.id, r.id));
      n++;
    } catch (err) {
      console.error('[media] hash failed', r.id, err);
    }
  }
  return n;
}

/** File extension for a hash-named copy, so a local server can type it. */
export function extOf(url: string): string {
  const m = /\.([a-z0-9]{2,5})(?:[?#]|$)/i.exec(url);
  return m ? m[1].toLowerCase() : 'bin';
}
