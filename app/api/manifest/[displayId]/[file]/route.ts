import { getManifestText, isVersionString } from '@/lib/manifest/build';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /api/manifest/<displayId>/<version>.json
 *
 * The playlist for one display at one version. The URL names the hash of
 * everything that affects the content, so the response is immutable and
 * the CDN keeps it for a year: every player, every reload, every region
 * is served from the edge after the first request. Built from Neon once
 * per version, then from the live store. Public, like the display page.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ displayId: string; file: string }> }) {
  const { displayId: rawId, file } = await params;
  const displayId = rawId.toLowerCase();
  const version = file.endsWith('.json') ? file.slice(0, -5) : file;
  if (!isVersionString(version) || !UUID.test(displayId)) return new Response('Not found', { status: 404 });
  const text = await getManifestText(version);
  // The version hash covers the display id, so a manifest requested under
  // another display's URL is somebody guessing; 404 rather than leak it.
  if (text && !text.startsWith(`{"version":${JSON.stringify(version)},"displayId":${JSON.stringify(displayId)}`)) {
    return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }
  if (!text) {
    return new Response('Unknown version', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }
  return new Response(text, {
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Robots-Tag': 'noindex',
    },
  });
}
