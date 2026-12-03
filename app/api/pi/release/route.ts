import { buildManifest, manifestText, releaseKeyConfigured, signManifest } from '@/lib/devices/release';

export const dynamic = 'force-dynamic';

/**
 * GET /api/pi/release
 *
 * The signed release manifest for the Pi software: `{ manifest, signature }`
 * where `signature` is Ed25519 over the exact `manifest` text (base64).
 * Public and unauthenticated (it contains only hashes of public files);
 * what it provides is integrity, not secrecy. 503 while no signing key is
 * configured, so a device never installs an unsigned release.
 */
export async function GET() {
  if (!releaseKeyConfigured()) {
    return Response.json({ error: 'Release signing key not configured' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
  const manifest = await buildManifest();
  const text = manifestText(manifest);
  const signature = signManifest(text);
  return new Response(JSON.stringify({ manifest: text, signature }), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' },
  });
}
