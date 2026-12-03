import { randomInt } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { devices, displays } from '@/lib/db/schema';
import type { Device } from '@/lib/db/schema';
import { live } from '@/lib/live';
import { issueCredential } from './keys';
import { invalidateDeviceCache } from './auth';
import { invalidateDisplayCache } from '@/lib/fleet';
import { sql } from 'drizzle-orm';
import { publicKeyPem, releaseKeyConfigured } from './release';

/**
 * Enrollment: how a Raspberry Pi gets its identity and credentials without
 * anything secret in a URL, a shell history or a log.
 *
 * 1. An admin mints a one-time code for a display (15 minutes, single use,
 *    kept only in the live store).
 * 2. The installer (or an already-running v1 agent handed the code over the
 *    legacy route) posts the code plus the device's hostname and model to
 *    /api/enroll.
 * 3. The server burns the code, creates the device row, and returns the
 *    device id, the player key, the agent token and the release public key.
 *    The agent writes them under /etc/foyer with mode 0600.
 *
 * The code is useless after one use or fifteen minutes, so its appearance
 * in a terminal is harmless.
 */

export const ENROLL_TTL_SEC = 15 * 60;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I

export function newEnrollCode(): string {
  const pick = () => ALPHABET[randomInt(ALPHABET.length)];
  return `${pick()}${pick()}${pick()}${pick()}-${pick()}${pick()}${pick()}${pick()}`;
}

export function normalizeCode(raw: string): string | null {
  const c = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (c.length !== 8) return null;
  return `${c.slice(0, 4)}-${c.slice(4)}`;
}

interface EnrollTicket {
  tenantId: string;
  displayId: string;
  deviceName: string;
  by: string | null;
  /** When re-enrolling an existing device (key rotation, re-image). */
  deviceId?: string;
}

const key = (code: string) => `enroll:${code}`;

export async function mintEnrollCode(ticket: EnrollTicket): Promise<{ code: string; expiresAt: Date }> {
  const code = newEnrollCode();
  await live().set(key(code), JSON.stringify(ticket), ENROLL_TTL_SEC);
  return { code, expiresAt: new Date(Date.now() + ENROLL_TTL_SEC * 1000) };
}

export interface EnrollmentResult {
  tenantId: string;
  deviceId: string;
  displayId: string;
  displayName: string;
  playerKey: string;
  agentToken: string;
  releasePublicKey: string | null;
  config: Device['config'];
}

/** Burns the code and issues credentials. Null when the code is unknown,
 *  used, or expired. */
export async function redeemEnrollCode(
  rawCode: string,
  info: { hostname?: string; model?: string; agentVersion?: string },
): Promise<EnrollmentResult | null> {
  const code = normalizeCode(rawCode);
  if (!code) return null;
  const raw = await live().getdel(key(code));
  if (!raw) return null;
  let ticket: EnrollTicket;
  try {
    ticket = JSON.parse(raw) as EnrollTicket;
  } catch {
    return null;
  }
  const display = await db.query.displays.findFirst({
    where: and(eq(displays.id, ticket.displayId), eq(displays.tenantId, ticket.tenantId)),
  });
  if (!display) return null;

  let device: Device | undefined;
  if (ticket.deviceId) {
    // Re-enrolment rotates: new key version, previous one honoured for the
    // grace period so a device mid-update is not locked out.
    [device] = await db
      .update(devices)
      .set({
        hostname: info.hostname?.slice(0, 120) ?? null,
        agentVersion: info.agentVersion?.slice(0, 32) ?? null,
        enrolledAt: new Date(),
        enrolledBy: ticket.by,
        keyVersion: sql`${devices.keyVersion} + 1`,
        keyRotatedAt: new Date(),
      })
      .where(and(eq(devices.id, ticket.deviceId), eq(devices.tenantId, ticket.tenantId)))
      .returning();
    // A rotation code for a device that no longer exists (revoked in the
    // meantime) must not resurrect it.
    if (!device) return null;
    await invalidateDeviceCache(device.id);
  }
  if (!device) {
    [device] = await db
      .insert(devices)
      .values({
        tenantId: ticket.tenantId,
        displayId: ticket.displayId,
        name: ticket.deviceName,
        kind: 'pi',
        hostname: info.hostname?.slice(0, 120) ?? null,
        agentVersion: info.agentVersion?.slice(0, 32) ?? null,
        enrolledBy: ticket.by,
        config: display.orientation === 'landscape' ? { rotation: 0 } : {},
      })
      .returning();
  }
  // The display is a Pi display from now on.
  if (display.hardware !== 'pi') {
    await db.update(displays).set({ hardware: 'pi' }).where(eq(displays.id, display.id));
    await invalidateDisplayCache(display.id);
  }
  return {
    tenantId: device.tenantId,
    deviceId: device.id,
    displayId: display.id,
    displayName: display.name,
    playerKey: issueCredential('player', device.id, device.keyVersion),
    agentToken: issueCredential('agent', device.id, device.keyVersion),
    releasePublicKey: releaseKeyConfigured() ? publicKeyPem() : null,
    config: device.config,
  };
}
