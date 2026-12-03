import { db } from '@/lib/db/client';
import { displayEvents } from '@/lib/db/schema';
import { authenticateAgent, authFailureResponse } from '@/lib/devices/auth';
import { ackDeviceCommand, type AckState } from '@/lib/devices/commands';

const NO_STORE = { 'Cache-Control': 'no-store' };
const STATES: AckState[] = ['received', 'running', 'done', 'failed'];

/**
 * POST /api/agent/ack   Authorization: Bearer <agent token>
 * Body: { id, state: 'received' | 'running' | 'done' | 'failed', result? }
 *
 * Idempotent: repeats and backwards transitions are ignored. A terminal
 * state writes one display_events row so the outcome survives the live
 * store's retention.
 */
export async function POST(req: Request) {
  const auth = await authenticateAgent(req);
  if ('error' in auth) return authFailureResponse(auth.error);
  const { device } = auth;

  let body: { id?: unknown; state?: unknown; result?: unknown } = {};
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return Response.json({ error: 'Bad request' }, { status: 400, headers: NO_STORE });
  }
  if (typeof body.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(body.id) || !STATES.includes(body.state as AckState)) {
    return Response.json({ error: 'id and state required' }, { status: 400, headers: NO_STORE });
  }
  const result = typeof body.result === 'string' ? body.result : undefined;
  const now = new Date();
  const cmd = await ackDeviceCommand({ tenantId: device.tenantId, deviceId: device.id }, body.id, body.state as AckState, result, now);
  if (!cmd) return Response.json({ error: 'Unknown command' }, { status: 404, headers: NO_STORE });

  if (body.state === 'done' || body.state === 'failed') {
    await db
      .insert(displayEvents)
      .values({
        tenantId: device.tenantId,
        displayId: device.displayId,
        kind: 'command_result',
        at: now,
        meta: { deviceId: device.id, deviceName: device.name, commandId: cmd.id, command: cmd.type, state: body.state, result: result?.slice(0, 500) ?? null, by: cmd.by },
      })
      .catch((err) => console.error('[agent/ack] event insert failed', err));
  }
  return Response.json({ ok: true, state: cmd.state }, { headers: NO_STORE });
}
