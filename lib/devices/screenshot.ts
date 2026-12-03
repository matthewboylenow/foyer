import { put } from '@vercel/blob';
import { eq } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { displays, displayEvents, tenants } from '@/lib/db/schema';

const NO_STORE = { 'Cache-Control': 'no-store' };
const MAX_BYTES = 3 * 1024 * 1024;

/** Shared by the v2 agent route and the legacy display route. */
export async function storeScreenshot(
  req: Request,
  who: { tenantId: string; displayId: string; deviceId?: string },
): Promise<Response> {
  const contentType = req.headers.get('content-type') ?? '';
  const isJpeg = contentType.startsWith('image/jpeg');
  const isPng = contentType.startsWith('image/png');
  if (!isJpeg && !isPng) {
    return Response.json({ error: 'Send image/jpeg or image/png' }, { status: 415, headers: NO_STORE });
  }
  const bytes = await req.arrayBuffer();
  if (bytes.byteLength === 0) return Response.json({ error: 'Empty body' }, { status: 400, headers: NO_STORE });
  if (bytes.byteLength > MAX_BYTES) {
    return Response.json({ error: `Screenshot over ${MAX_BYTES / 1024 / 1024} MB` }, { status: 413, headers: NO_STORE });
  }
  const tenant = await db.query.tenants.findFirst({ where: eq(tenants.id, who.tenantId) });
  const slug = tenant?.slug ?? 'tenant';
  const ext = isJpeg ? 'jpg' : 'png';
  try {
    // Tenant slug first: Blob paths are tenant-scoped like everything else.
    const blob = await put(`${slug}/screens/${who.displayId}.${ext}`, Buffer.from(bytes), {
      access: 'public',
      contentType: isJpeg ? 'image/jpeg' : 'image/png',
      addRandomSuffix: false,
      allowOverwrite: true,
      cacheControlMaxAge: 60,
    });
    const now = new Date();
    await db.update(displays).set({ screenshotUrl: blob.url, screenshotAt: now }).where(eq(displays.id, who.displayId));
    await db.insert(displayEvents).values({
      tenantId: who.tenantId,
      displayId: who.displayId,
      kind: 'screenshot',
      at: now,
      meta: { bytes: bytes.byteLength, deviceId: who.deviceId ?? null },
    });
    return Response.json({ ok: true, url: blob.url }, { headers: NO_STORE });
  } catch (err) {
    console.error('[screenshot] upload failed', err);
    return Response.json({ error: 'Upload failed' }, { status: 500, headers: NO_STORE });
  }
}
