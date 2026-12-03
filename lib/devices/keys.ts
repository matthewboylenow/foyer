import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Device credentials, derived rather than stored.
 *
 *   player key  = <deviceId>.<kv>.<base64url(HMAC(PLAYER_KEY_SECRET, "player:" + deviceId + ":" + kv))>
 *   agent token = <deviceId>.<kv>.<base64url(HMAC(AGENT_KEY_SECRET,  "agent:"  + deviceId + ":" + kv))>
 *
 * The player key is low privilege (heartbeat, manifest, error report) and
 * may live in a kiosk URL on devices that can hold nothing else. The agent
 * token is privileged (vitals, commands, acks, screenshots, updates), is
 * kept in /etc/foyer/agent.token (0600) and only ever travels in an
 * Authorization header. Different secrets mean one cannot be turned into
 * the other.
 *
 * Verification needs no database on the hot path: the token carries the
 * device id and key version, the server recomputes the MAC and compares in
 * constant time, and the caller checks the version against the device row
 * (current, or the previous one inside the rotation grace period).
 *
 * Secrets come from PLAYER_KEY_SECRET and AGENT_KEY_SECRET; when unset they
 * are derived from AUTH_SECRET with distinct labels, so a fresh deployment
 * works without extra configuration and a dedicated secret can be
 * introduced later (which rotates every device's credentials at once).
 */

export type CredentialKind = 'player' | 'agent';

export const KEY_GRACE_DAYS = 7;

function secret(kind: CredentialKind): Buffer {
  const explicit = kind === 'player' ? process.env.PLAYER_KEY_SECRET : process.env.AGENT_KEY_SECRET;
  if (explicit) return Buffer.from(explicit, 'utf8');
  const base = process.env.AUTH_SECRET;
  if (!base) throw new Error('AUTH_SECRET (or PLAYER_KEY_SECRET / AGENT_KEY_SECRET) is not set');
  return createHmac('sha256', base).update(`foyer:${kind}-key-secret`).digest();
}

function mac(kind: CredentialKind, deviceId: string, keyVersion: number): string {
  return createHmac('sha256', secret(kind)).update(`${kind}:${deviceId}:${keyVersion}`).digest('base64url');
}

export function issueCredential(kind: CredentialKind, deviceId: string, keyVersion: number): string {
  return `${deviceId}.${keyVersion}.${mac(kind, deviceId, keyVersion)}`;
}

export interface ParsedCredential {
  deviceId: string;
  keyVersion: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Parses and checks the MAC. Returns null for anything malformed or forged.
 *  The caller still has to check keyVersion against the device row. */
export function verifyCredential(kind: CredentialKind, token: string | null | undefined): ParsedCredential | null {
  if (!token || token.length > 200) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [deviceId, kvText, sig] = parts;
  if (!UUID.test(deviceId)) return null;
  const keyVersion = Number(kvText);
  if (!Number.isInteger(keyVersion) || keyVersion < 1 || keyVersion > 1_000_000) return null;
  const expected = mac(kind, deviceId, keyVersion);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return { deviceId, keyVersion };
}

/** Whether a presented key version is acceptable for a device: the current
 *  one, or the previous one within the grace period after a rotation. */
export function keyVersionAccepted(
  presented: number,
  device: { keyVersion: number; keyRotatedAt: Date | string | null },
  now = new Date(),
): boolean {
  if (presented === device.keyVersion) return true;
  if (presented !== device.keyVersion - 1) return false;
  if (!device.keyRotatedAt) return false;
  const rotated = new Date(device.keyRotatedAt).getTime();
  return now.getTime() - rotated < KEY_GRACE_DAYS * 24 * 3600_000;
}

export function bearerToken(req: Request): string | null {
  const h = req.headers.get('authorization') ?? '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1].trim() : null;
}
