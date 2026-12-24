import { auth } from '@/lib/auth/config';
import { isOwnMediaUrl } from '@/lib/media-url';
import { db } from '@/lib/db/client';
import { media } from '@/lib/db/schema';
import { getCurrentTenant } from '@/lib/tenant';
import { getMediaByTenant } from '@/lib/db/queries';
import { hashUrl } from '@/lib/media/hash';

export async function GET(req: Request) {
  const session = await auth();
  if (!session && process.env.AUTH_DEV_BYPASS !== '1') {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const tenant = await getCurrentTenant();
  if (!tenant) return Response.json([]);

  const url = new URL(req.url);
  const typeParam = url.searchParams.get('type');
  const type =
    typeParam === 'image' || typeParam === 'logo' || typeParam === 'video' || typeParam === 'image-or-logo'
      ? typeParam
      : undefined;

  const rows = await getMediaByTenant(tenant.id, type);
  return Response.json(rows);
}

/**
 * Register a media row after a client-side Vercel Blob upload completes.
 * The blobUrl must come from our own store — we don't accept arbitrary URLs
 * (that would let an attacker insert references to anything they like).
 */
/** Above this the server never downloads the file to hash it. */
const LARGE_BYTES = 40 * 1024 * 1024;

/** Content-Length of a stored file (HEAD), or null when unknown. */
async function storedBytes(url: string): Promise<number | null> {
  try {
    const res = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    const len = Number(res.headers.get('content-length'));
    return Number.isFinite(len) && len > 0 ? len : null;
  } catch {
    return null;
  }
}

export async function POST(req: Request) {
  const session = await auth();
  if (!session && process.env.AUTH_DEV_BYPASS !== '1') {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const tenant = await getCurrentTenant();
  if (!tenant) return Response.json({ error: 'No tenant' }, { status: 400 });

  const body = (await req.json()) as {
    blobUrl?: string;
    filename?: string;
    bytes?: number;
    type?: 'image' | 'logo' | 'video';
    /** Computed by the uploader from the bytes it sent (large videos the
     *  server cannot hash in a request); the Pis verify against it. */
    sha256?: string;
    durationSec?: number;
    width?: number;
    height?: number;
  };

  if (!body.blobUrl || !body.filename || !body.type) {
    return Response.json({ error: 'Missing fields' }, { status: 400 });
  }
  if (!isOwnMediaUrl(body.blobUrl)) {
    return Response.json({ error: 'Bad media URL' }, { status: 400 });
  }
  if (body.type !== 'image' && body.type !== 'logo' && body.type !== 'video') {
    return Response.json({ error: 'Bad type' }, { status: 400 });
  }

  // Hash now so the manifest can list it for the Pis; if Blob is slow the
  // hourly backfill fills it in. A large file cannot be hashed inside a
  // request: the uploader's own hash is accepted once the stored size
  // matches what it claims (HEAD, no download), and every Pi verifies the
  // bytes it downloads against that hash before playing them.
  const clientSha = typeof body.sha256 === 'string' && /^[0-9a-f]{64}$/.test(body.sha256) ? body.sha256 : null;
  const claimedBytes = typeof body.bytes === 'number' && Number.isFinite(body.bytes) && body.bytes > 0 ? Math.round(body.bytes) : null;
  let hashed = clientSha && claimedBytes && claimedBytes > LARGE_BYTES ? null : await hashUrl(body.blobUrl).catch(() => null);
  if (!hashed && clientSha && claimedBytes) {
    const stored = await storedBytes(body.blobUrl);
    if (stored !== null && stored !== claimedBytes) {
      return Response.json({ error: `The stored file is ${stored} bytes, the upload said ${claimedBytes}; try the upload again` }, { status: 400 });
    }
    hashed = { sha256: clientSha, bytes: claimedBytes };
  }
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
  const [row] = await db
    .insert(media)
    .values({
      tenantId: tenant.id,
      type: body.type,
      blobUrl: body.blobUrl,
      filename: body.filename,
      bytes: hashed?.bytes ?? body.bytes ?? null,
      sha256: hashed?.sha256 ?? null,
      durationSec: n(body.durationSec),
      width: n(body.width) ? Math.round(n(body.width) as number) : null,
      height: n(body.height) ? Math.round(n(body.height) as number) : null,
      uploadedBy: session?.user?.email ?? null,
    })
    .returning();

  return Response.json(row, { status: 201 });
}
