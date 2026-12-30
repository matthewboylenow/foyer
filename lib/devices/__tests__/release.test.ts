import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, createPrivateKey } from 'node:crypto';
import { loadPrivateKey, publicKeyPem, signManifest, verifyManifest, manifestText, versionFromScript, buildManifest } from '../release';

function seedBase64(): string {
  const { privateKey } = generateKeyPairSync('ed25519');
  const der = privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer;
  return der.subarray(der.length - 32).toString('base64');
}

describe('signed release manifests', () => {
  it('loads a base64 seed and a PEM, and the public key matches', () => {
    const seed = seedBase64();
    const k1 = loadPrivateKey(seed);
    const pem = k1.export({ format: 'pem', type: 'pkcs8' }).toString();
    const k2 = loadPrivateKey(pem);
    expect(publicKeyPem(k1)).toBe(publicKeyPem(k2));
    expect(() => loadPrivateKey(Buffer.alloc(16).toString('base64'))).toThrow();
  });

  it('signs and verifies; a changed byte fails', () => {
    const priv = loadPrivateKey(seedBase64());
    const pub = publicKeyPem(priv);
    const text = manifestText({ version: '2.0.0', builtAt: 'x', files: [{ path: '/pi/foyer-agent.sh', sha256: 'ab', bytes: 1 }] });
    const sig = signManifest(text, priv);
    expect(verifyManifest(text, sig, pub)).toBe(true);
    expect(verifyManifest(text.replace('2.0.0', '2.0.1'), sig, pub)).toBe(false);
    expect(verifyManifest(text, sig, publicKeyPem(createPrivateKey(loadPrivateKey(seedBase64()).export({ format: 'pem', type: 'pkcs8' }))))).toBe(false);
  });

  it('the signature verifies with the OpenSSL command the Pi agent runs', () => {
    const priv = loadPrivateKey(seedBase64());
    const dir = mkdtempSync(path.join(tmpdir(), 'foyer-release-'));
    const text = manifestText({ version: '2.0.0', builtAt: 'x', files: [] });
    writeFileSync(path.join(dir, 'release.json'), text);
    writeFileSync(path.join(dir, 'release.sig'), Buffer.from(signManifest(text, priv), 'base64'));
    writeFileSync(path.join(dir, 'release.pub'), publicKeyPem(priv));
    const out = execFileSync('openssl', ['pkeyutl', '-verify', '-pubin', '-inkey', 'release.pub', '-rawin', '-in', 'release.json', '-sigfile', 'release.sig'], { cwd: dir, encoding: 'utf8' });
    expect(out).toMatch(/Signature Verified Successfully/);
  });

  it('reads the agent version from the script and hashes the real files', async () => {
    expect(versionFromScript('#!/bin/bash\nAGENT_VERSION="2.1.0"\n')).toBe('2.1.0');
    const m = await buildManifest();
    expect(m.files.map((f) => f.path)).toEqual(['/pi/foyer-agent.sh', '/pi/install.sh', '/pi/foyer-media-server.py', '/pi/foyer-cec.sh', '/pi/foyer-player.py']);
    expect(m.files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256) && f.bytes > 1000)).toBe(true);
    expect(m.version).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
