import { eq } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { devices } from '@/lib/db/schema';
import type { Device } from '@/lib/db/schema';
import { cached, uncache } from '@/lib/live/state';
import { bearerToken, keyVersionAccepted, verifyCredential, type CredentialKind } from './keys';

/** The slow-changing device fields the hot path needs. */
export type DeviceCore = Pick<Device, 'id' | 'tenantId' | 'displayId' | 'name' | 'kind' | 'keyVersion' | 'keyRotatedAt' | 'config'>;

const DEVICE_CACHE_SEC = 10 * 60;
/** The per-instance copy is short so a rotation or revocation made on
 *  another instance is honoured within a minute; the shared store copy
 *  carries the ten minutes. */
const MEMORY_CACHE_SEC = 60;
const memory = new Map<string, { at: number; d: DeviceCore | null }>();

async function readDevice(deviceId: string): Promise<DeviceCore | null> {
  const row = await db.query.devices.findFirst({
    where: eq(devices.id, deviceId),
    columns: { id: true, tenantId: true, displayId: true, name: true, kind: true, keyVersion: true, keyRotatedAt: true, config: true },
  });
  return row ?? null;
}

/** Device row cached in memory (one minute) and in the live store (ten
 *  minutes), same pattern as the display row in lib/fleet.ts. */
export async function getDeviceCached(deviceId: string): Promise<DeviceCore | null> {
  const mem = memory.get(deviceId);
  if (mem && Date.now() - mem.at < MEMORY_CACHE_SEC * 1000) return mem.d;
  const hit = await cached<{ d: DeviceCore | null }>('global', `device:${deviceId}`, DEVICE_CACHE_SEC, async () => ({ d: await readDevice(deviceId) }));
  memory.set(deviceId, { at: Date.now(), d: hit.d });
  return hit.d;
}

/** Bypass both caches (a credential newer than the cached row proves a
 *  rotation this instance has not seen). Only reachable with a valid MAC. */
async function refreshDevice(deviceId: string): Promise<DeviceCore | null> {
  await uncache('global', `device:${deviceId}`);
  memory.delete(deviceId);
  return getDeviceCached(deviceId);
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
  let device = await getDeviceCached(parsed.deviceId);
  if (device && parsed.keyVersion > device.keyVersion) device = await refreshDevice(parsed.deviceId);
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
