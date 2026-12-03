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
  // hourly backfill fills it in.
  const hashed = await hashUrl(body.blobUrl).catch(() => null);
  const [row] = await db
    .insert(media)
    .values({
      tenantId: tenant.id,
      type: body.type,
      blobUrl: body.blobUrl,
      filename: body.filename,
      bytes: hashed?.bytes ?? body.bytes ?? null,
      sha256: hashed?.sha256 ?? null,
      uploadedBy: session?.user?.email ?? null,
    })
    .returning();

  return Response.json(row, { status: 201 });
}
