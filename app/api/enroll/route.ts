import { rateLimit } from '@/lib/live';
import { redeemEnrollCode } from '@/lib/devices/enroll';
import { logAudit } from '@/lib/auth/session';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * POST /api/enroll   Body: { code, hostname?, model?, agentVersion? }
 *
 * Public by design: the one-time code is the credential. Five attempts a
 * minute per address, so a code cannot be guessed (32^8 possibilities,
 * fifteen-minute life). Reply carries the device's credentials once; they
 * are never shown again.
 */
export async function POST(req: Request) {
  const ip = (req.headers.get('x-forwarded-for') ?? 'local').split(',')[0].trim();
  if (!(await rateLimit(`enroll:${ip}`, 5, 60))) {
    return Response.json({ error: 'Too many attempts' }, { status: 429, headers: NO_STORE });
  }
  let body: { code?: unknown; hostname?: unknown; model?: unknown; agentVersion?: unknown } = {};
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return Response.json({ error: 'Bad request' }, { status: 400, headers: NO_STORE });
  }
  if (typeof body.code !== 'string') return Response.json({ error: 'Code required' }, { status: 400, headers: NO_STORE });
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  const result = await redeemEnrollCode(body.code, { hostname: str(body.hostname), model: str(body.model), agentVersion: str(body.agentVersion) });
  if (!result) return Response.json({ error: 'Code unknown, used or expired' }, { status: 404, headers: NO_STORE });
  const { tenantId, ...publicResult } = result;
  await logAudit({
    tenantId,
    action: 'device.enrolled',
    targetType: 'device',
    targetId: result.deviceId,
    metadata: { displayId: result.displayId, hostname: str(body.hostname) ?? null, model: str(body.model) ?? null },
  }).catch(() => {});
  return Response.json(publicResult, { headers: NO_STORE });
}
