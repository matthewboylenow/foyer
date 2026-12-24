import { getDisplayCached } from '@/lib/fleet';
import { countPageLoad } from '@/lib/live/state';
import { getPubRecord, versionDocFor, versionOf } from '@/lib/manifest/pointer';
import { rememberVersionDoc } from '@/lib/manifest/build';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * GET /api/display/[displayId]
 *
 * "Which playlist should this screen be on right now?" Resolves the
 * current manifest version from the publication pointer (live store, no
 * database) and redirects to the immutable manifest URL, which the CDN
 * serves. The player follows the redirect on start-up and whenever the
 * heartbeat says the version moved. `?resolve=1` answers the version and
 * URL as JSON instead of redirecting (the player's refetch path). Every
 * plain request is counted as a page load so a kiosk that reloads itself
 * every few minutes is visible on the Displays page; the resolve calls
 * (polls) are not.
 *
 * Before the tenant's first publish there is no pointer; the player then
 * gets an empty playlist and shows the fallback slide.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ displayId: string }> },
) {
  const { displayId } = await params;
  try {
    const display = await getDisplayCached(displayId);
    if (!display) return Response.json({ error: 'Unknown display' }, { status: 404, headers: NO_STORE });
    const resolveOnly = new URL(req.url).searchParams.get('resolve') === '1';
    if (!resolveOnly) {
      void countPageLoad({ tenantId: display.tenantId, id: display.id }, req.headers.get('user-agent')).catch(() => {});
    }
    const pub = await getPubRecord(display.tenantId);
    if (!pub) {
      return Response.json({ orientation: display.orientation, slides: [], version: null }, { headers: NO_STORE });
    }
    // ?default=1: the same display with no override applied (what it goes
    // back to), so a player can keep that playlist for an offline expiry.
    const wantDefault = resolveOnly && new URL(req.url).searchParams.get('default') === '1';
    const live = versionDocFor(display, pub, new Date());
    const doc = wantDefault ? { ...live, overrideId: '' } : live;
    const version = versionOf(doc);
    await rememberVersionDoc(doc);
    const url = new URL(`/api/manifest/${display.id}/${version}.json`, req.url);
    if (resolveOnly) {
      return Response.json({ version, url: url.pathname }, { headers: NO_STORE });
    }
    return new Response(null, { status: 302, headers: { Location: url.pathname, ...NO_STORE } });
  } catch (err) {
    // Not an empty playlist: a 503 makes the player keep what it has.
    console.error('Display API error:', err);
    return Response.json({ error: 'Temporarily unavailable' }, { status: 503, headers: NO_STORE });
  }
}
