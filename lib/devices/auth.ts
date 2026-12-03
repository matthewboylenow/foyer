import { eq } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { devices } from '@/lib/db/schema';
import type { Device } from '@/lib/db/schema';
import { cached, uncache } from '@/lib/live/state';
import { bearerToken, keyVersionAccepted, verifyCredential, type CredentialKind } from './keys';

/** The slow-changing device fields the hot path needs. */
export type DeviceCore = Pick<Device, 'id' | 'tenantId' | 'displayId' | 'name' | 'kind' | 'keyVersion' | 'keyRotatedAt' | 'config'>;

const DEVICE_CACHE_SEC = 10 * 60;
const memory = new Map<string, { at: number; d: DeviceCore | null }>();

/** Device row cached ten minutes in memory and in the live store (same
 *  pattern as the display row in lib/fleet.ts). */
export async function getDeviceCached(deviceId: string): Promise<DeviceCore | null> {
  const mem = memory.get(deviceId);
  if (mem && Date.now() - mem.at < DEVICE_CACHE_SEC * 1000) return mem.d;
  const hit = await cached<{ d: DeviceCore | null }>('global', `device:${deviceId}`, DEVICE_CACHE_SEC, async () => {
    const row = await db.query.devices.findFirst({
      where: eq(devices.id, deviceId),
      columns: { id: true, tenantId: true, displayId: true, name: true, kind: true, keyVersion: true, keyRotatedAt: true, config: true },
    });
    return { d: row ?? null };
  });
  memory.set(deviceId, { at: Date.now(), d: hit.d });
  return hit.d;
}

export async function invalidateDeviceCache(deviceId: string): Promise<void> {
  memory.delete(deviceId);
  await uncache('global', `device:${deviceId}`);
}

export type AuthFailure = 'missing' | 'invalid' | 'unknown' | 'rotated';

/**
 * Authenticates a credential of the given kind and returns the device. No
 * Neon on the hot path: the MAC check is local, the device row is cached.
 */
export async function authenticateDevice(
  kind: CredentialKind,
  token: string | null,
): Promise<{ device: DeviceCore } | { error: AuthFailure }> {
  if (!token) return { error: 'missing' };
  const parsed = verifyCredential(kind, token);
  if (!parsed) return { error: 'invalid' };
  const device = await getDeviceCached(parsed.deviceId);
  if (!device) return { error: 'unknown' };
  if (!keyVersionAccepted(parsed.keyVersion, device)) return { error: 'rotated' };
  return { device };
}

export async function authenticateAgent(req: Request) {
  return authenticateDevice('agent', bearerToken(req));
}

export function authFailureResponse(error: AuthFailure): Response {
  const status = error === 'missing' ? 401 : 403;
  const message =
    error === 'missing'
      ? 'Agent token required'
      : error === 'rotated'
        ? 'Agent token has been rotated; re-enrol this device'
        : 'Agent token not accepted';
  return Response.json({ error: message, code: error }, { status, headers: { 'Cache-Control': 'no-store' } });
}
