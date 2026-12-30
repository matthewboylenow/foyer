import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Signed release manifests for the Pi software.
 *
 * `/api/pi/release` serves `{ version, builtAt, files: [{ path, sha256,
 * bytes }] }` and an Ed25519 signature over that exact JSON text. The
 * private key is RELEASE_SIGNING_KEY (Vercel env, base64 of the 32-byte
 * seed or a PKCS#8 PEM); the public key is handed to each device at
 * enrollment and pinned in /etc/foyer/release.pub. The agent verifies the
 * signature with OpenSSL, then each file's sha256, before installing
 * anything, so neither a tampered CDN nor a wrong deploy can push code to
 * a Pi. Without the key configured, updates are refused (503), never
 * served unsigned.
 */

/** Every file a verified update installs. A change to any of them needs an
 *  AGENT_VERSION bump in foyer-agent.sh, or devices answer "already on". */
export const RELEASE_FILES = ['pi/foyer-agent.sh', 'pi/install.sh', 'pi/foyer-media-server.py', 'pi/foyer-cec.sh', 'pi/foyer-player.py'] as const;

export interface ReleaseManifest {
  version: string;
  builtAt: string;
  files: { path: string; sha256: string; bytes: number }[];
}

export function releaseKeyConfigured(): boolean {
  return !!process.env.RELEASE_SIGNING_KEY;
}

export function loadPrivateKey(raw = process.env.RELEASE_SIGNING_KEY): KeyObject {
  if (!raw) throw new Error('RELEASE_SIGNING_KEY is not set');
  if (raw.includes('-----BEGIN')) return createPrivateKey(raw);
  // 32-byte Ed25519 seed, base64: wrap it in the PKCS#8 prefix.
  const seed = Buffer.from(raw.trim(), 'base64');
  if (seed.length !== 32) throw new Error('RELEASE_SIGNING_KEY must be a base64 32-byte Ed25519 seed or a PEM');
  const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]);
  return createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
}

export function publicKeyPem(priv: KeyObject = loadPrivateKey()): string {
  return createPublicKey(priv).export({ format: 'pem', type: 'spki' }).toString();
}

/** Agent version as declared in the script itself (AGENT_VERSION="x.y.z"). */
export function versionFromScript(text: string): string {
  const m = /^AGENT_VERSION="([^"]+)"/m.exec(text);
  return m ? m[1] : '0.0.0';
}

export async function buildManifest(publicDir = path.join(process.cwd(), 'public')): Promise<ReleaseManifest> {
  const files = [];
  let version = '0.0.0';
  for (const rel of RELEASE_FILES) {
    const buf = await readFile(path.join(publicDir, rel));
    if (rel.endsWith('foyer-agent.sh')) version = versionFromScript(buf.toString('utf8'));
    files.push({ path: `/${rel}`, sha256: createHash('sha256').update(buf).digest('hex'), bytes: buf.length });
  }
  return { version, builtAt: new Date().toISOString(), files };
}

/** Canonical bytes that are signed: the manifest JSON exactly as served. */
export function manifestText(m: ReleaseManifest): string {
  return JSON.stringify(m);
}

export function signManifest(text: string, priv: KeyObject = loadPrivateKey()): string {
  return sign(null, Buffer.from(text, 'utf8'), priv).toString('base64');
}

export function verifyManifest(text: string, signatureB64: string, publicPem: string): boolean {
  try {
    return verify(null, Buffer.from(text, 'utf8'), createPublicKey(publicPem), Buffer.from(signatureB64, 'base64'));
  } catch {
    return false;
  }
}
