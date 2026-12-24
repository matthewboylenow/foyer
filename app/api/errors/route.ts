import { db } from '@/lib/db/client';
import { isUuid } from '@/lib/uuid';
import { errors } from '@/lib/db/schema';
import { getCurrentTenant } from '@/lib/tenant';
import { rateLimit } from '@/lib/live';
import { getDisplayCached } from '@/lib/fleet';
import { countPlayerError } from '@/lib/live/state';
/**
 * POST /api/errors
 *
 * Body: { source, message, stack?, displayId?, slideId?, context? }
 *
 * Unauthenticated — called by the TV player (which is unauthenticated by
 * design), the admin (which posts client-side errors), and server code
 * (via reportServerError helper). Treated as best-effort: never throws,
 * never blocks the caller. A bad payload is logged and ignored.
 *
 * Note: we silently truncate very large stack/context fields so a flood
 * of huge errors can't bloat the row. Postgres can handle big text but
 * the admin list has to render them.
 */
const MAX_STACK = 4000;
const MAX_MESSAGE = 1000;

interface ErrorPayload {
  source?: string;
  message?: string;
  stack?: string;
  displayId?: string;
  slideId?: string;
  context?: Record<string, unknown>;
}

export async function POST(req: Request) {
  try {
    const body = (await req.json()) as ErrorPayload;
    const source = typeof body?.source === 'string' ? body.source.slice(0, 32) : 'unknown';
    const message =
      typeof body?.message === 'string' && body.message.trim()
        ? body.message.slice(0, MAX_MESSAGE)
        : 'Empty error';
    const stack = typeof body?.stack === 'string' ? body.stack.slice(0, MAX_STACK) : null;
    const displayId = typeof body?.displayId === 'string' ? body.displayId : null;
    // Synthetic ids (override:<id>) are kept in the context, not the uuid column.
    const slideId = isUuid(body?.slideId) ? body.slideId : null;
    const context = body?.context && typeof body.context === 'object' ? body.context : {};

    // A looping player must not fill the table: twenty reports an hour per
    // display (and per source for reports without one). The burst counter
    // the cron reads for alert emails is bumped before the limit so a
    // flood still trips the alert.
    let bucket = `src:${source}:${(req.headers.get('x-forwarded-for') ?? 'local').split(',')[0].trim()}`;
    if (displayId) {
      const d = await getDisplayCached(displayId).catch(() => null);
      if (d) {
        await countPlayerError({ tenantId: d.tenantId, id: d.id }).catch(() => {});
        bucket = `${d.tenantId}:${d.id}`;
      }
    }
    if (!(await rateLimit(`err:${bucket}`, 20, 3600))) {
      return Response.json({ ok: false, limited: true }, { status: 200, headers: { 'Cache-Control': 'no-store' } });
    }

    const tenant = await getCurrentTenant();

    await db.insert(errors).values({
      tenantId: tenant?.id ?? null,
      source,
      message,
      stack,
      displayId,
      slideId,
      context,
    });

    return Response.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    console.error('[errors] failed to persist error:', err);
    // Never propagate — error reporting must not itself error-loop.
    return Response.json({ ok: false }, { status: 200 });
  }
}
