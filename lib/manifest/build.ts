import { and, eq, inArray } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { displays, media, overrides, playlistSnapshots, settings, slides as slidesTable } from '@/lib/db/schema';
import type { DisplayDefaultContent, Override } from '@/lib/db/schema';

import type { SlideContent, SlideOrientation, SnapshotSlide } from '@/lib/db/schema';
import type { EligibleSlide } from '@/lib/db/queries';
import { live } from '@/lib/live';
import { QUIET_HEARTBEAT_SEC, parseQuietHours } from '@/lib/monitoring';
import { isWithinSchedule } from '@/lib/publish';
import { canonicalDoc, versionOf, MANIFEST_SCHEMA, type VersionDoc } from './pointer';
import { extOf } from '@/lib/media/hash';
import { targetsInclude } from '@/lib/displays/targets';

/**
 * A manifest is everything one display needs to play: the slides in
 * effect for its version (with media URLs resolved), the slides that will
 * come into effect later (so a device can cache their media ahead of
 * time), the tenant theme, and the quiet-hours policy. It is a pure
 * function of its version document, so the immutable URL
 * /api/manifest/<displayId>/<version>.json always returns the same bytes.
 *
 * Built from Neon once per version (on the first CDN miss), then kept in
 * the live store for a month; the version document is kept alongside so
 * a region that misses both can rebuild it.
 */

export interface ManifestTheme {
  navy: string;
  rust: string;
  cream: string;
  gold: string;
  fontPair: string;
  logoUrl: string | null;
}

export interface Manifest {
  version: string;
  displayId: string;
  orientation: SlideOrientation;
  slides: EligibleSlide[];
  /** Dated slides whose window opens after this version's boundary. */
  upcoming: EligibleSlide[];
  theme: ManifestTheme;
  quietHours: { from: number; to: number; tz: string; heartbeatSec: number } | null;
  /** Every media URL the slides (current and upcoming) reference, with the
   *  content hash and size when known (a Pi stores files by hash). */
  media: { url: string; sha256?: string; bytes?: number; ext?: string }[];
  /** The override in effect for this version, if any (for the dashboard).
   *  `empty` means it resolved to no slides and the default content plays. */
  override: { id: string; name: string; priority: number; endsAt: string | null; empty?: boolean } | null;
  /** What the display shows when no override applies. */
  defaultKind: 'playlist' | 'url';
}

const MANIFEST_TTL_SEC = 30 * 24 * 3600;
const manifestKey = (version: string) => `manifest:${version}`;
const docKey = (version: string) => `vdoc:${version}`;

function pickContent(slide: { content: unknown; contentLandscape: unknown }, orientation: SlideOrientation): SlideContent | null {
  const raw = orientation === 'landscape' ? slide.contentLandscape : slide.content;
  if (!raw || typeof raw !== 'object' || Object.keys(raw as object).length === 0) return null;
  return raw as SlideContent;
}

const MEDIA_KEYS = ['logoMediaId', 'bgImageMediaId', 'bgVideoMediaId', 'phoneMockupMediaId', 'imageMediaId'] as const;
const MEDIA_OUT: Record<(typeof MEDIA_KEYS)[number], string> = {
  logoMediaId: 'logoUrl',
  bgImageMediaId: 'bgImageUrl',
  bgVideoMediaId: 'bgVideoUrl',
  phoneMockupMediaId: 'phoneMockupUrl',
  imageMediaId: 'imageUrl',
};

/** Build the manifest for a version document from Neon. Null when the
 *  snapshot or display no longer exists. */
export async function buildManifestFromNeon(doc: VersionDoc): Promise<Manifest | null> {
  // A document hashed by an older builder must not be rebuilt by this one:
  // the bytes would differ under the same URL. The player keeps its cache
  // and the next heartbeat names a version this builder owns.
  if (doc.schema !== MANIFEST_SCHEMA) return null;
  const [display, snap] = await Promise.all([
    db.query.displays.findFirst({ where: eq(displays.id, doc.displayId) }),
    db.query.playlistSnapshots.findFirst({ where: eq(playlistSnapshots.id, doc.snapshotId) }),
  ]);
  if (!display || !snap || snap.tenantId !== display.tenantId) return null;
  const [tenantSettings, override] = await Promise.all([
    db.query.settings.findFirst({ where: eq(settings.tenantId, display.tenantId) }),
    doc.overrideId
      ? db.query.overrides.findFirst({ where: and(eq(overrides.id, doc.overrideId), eq(overrides.tenantId, display.tenantId), eq(overrides.active, true)) })
      : Promise.resolve(undefined),
  ]);

  // "Now" for schedule purposes is the instant just after the version's
  // boundary: the eligible set is constant between two boundaries, so this
  // yields the same slides for every request of this version.
  const at = new Date((doc.boundary || new Date(snap.publishedAt).getTime()) + 1);
  const orientation = doc.orientation;

  let current: Picked[] = [];
  const upcoming: Picked[] = [];
  // The ids this display answers to: its own and its groups' (from the
  // version document, so the same version always resolves the same slides).
  const displayIds = [display.id, ...(doc.groups ? doc.groups.split(',') : [])];
  if (doc.active) {
    for (const s of snap.slides) {
      if (!s.active) continue;
      if (!targetsInclude(s.targetDisplays as string[], displayIds)) continue;
      const effective = pickContent(s, orientation);
      if (!effective) continue;
      if (isWithinSchedule(s, at)) current.push({ ...s, _effective: effective });
      else if (s.scheduleType === 'dated' && s.startAt && new Date(s.startAt) > at) upcoming.push({ ...s, _effective: effective });
    }
  }
  // Takeover: while any eligible slide is marked priority, only priority slides play.
  const takeover = current.filter((s) => s.priority);
  let playing = takeover.length > 0 ? takeover : current;

  // The override named by the version document (chosen at heartbeat time
  // from the pointer's compact schedules) replaces the playlist; otherwise a
  // display whose default content is a web page shows that page. An
  // override that resolves to nothing (every slide inactive, wrong
  // orientation, foreign ids) falls through to the default rather than a
  // blank screen, and says so.
  const defaultContent = (display.defaultContent ?? null) as DisplayDefaultContent | null;
  let overrideMeta: Manifest['override'] = null;
  let applied = false;
  if (override && doc.active) {
    const chosen = await overrideSlides(override, display.tenantId, orientation, at);
    if (chosen.length > 0) {
      playing = chosen;
      applied = true;
      overrideMeta = { id: override.id, name: override.name, priority: override.priority, endsAt: overrideEndsAt(override), empty: false };
    } else {
      overrideMeta = { id: override.id, name: override.name, priority: override.priority, endsAt: overrideEndsAt(override), empty: true };
    }
  }
  if (!applied && defaultContent?.kind === 'url' && doc.active) {
    playing = [urlSlide(`default:${display.id}`, 'Web page', defaultContent.url, defaultContent.refreshMin, at)];
  }

  const mediaIds = new Set<string>();
  if (tenantSettings?.logoMediaId) mediaIds.add(tenantSettings.logoMediaId);
  for (const s of [...playing, ...upcoming]) {
    const c = s._effective as unknown as Record<string, unknown>;
    for (const k of MEDIA_KEYS) if (typeof c[k] === 'string') mediaIds.add(c[k] as string);
  }
  const mediaRows = mediaIds.size ? await db.query.media.findMany({ where: inArray(media.id, [...mediaIds]) }) : [];
  const mediaMap = new Map(mediaRows.map((m) => [m.id, m.blobUrl]));
  const hashByUrl = new Map(mediaRows.filter((m) => m.sha256).map((m) => [m.blobUrl, { sha256: m.sha256 as string, bytes: m.bytes ?? undefined }]));
  const logoUrl = tenantSettings?.logoMediaId ? (mediaMap.get(tenantSettings.logoMediaId) ?? null) : null;

  const urls = new Set<string>();
  const toEligible = (s: Picked): EligibleSlide => {
    const c = s._effective as unknown as Record<string, unknown>;
    const resolved: Record<string, string> = {};
    if (s.templateType === 'parish_identity') {
      const slideLogoId = typeof c.logoMediaId === 'string' ? c.logoMediaId : null;
      const url = mediaMap.get(slideLogoId ?? tenantSettings?.logoMediaId ?? '');
      if (url) resolved.logoUrl = url;
    }
    for (const k of MEDIA_KEYS) {
      if (k === 'logoMediaId') continue;
      if (typeof c[k] === 'string') {
        const url = mediaMap.get(c[k] as string);
        if (url) resolved[MEDIA_OUT[k]] = url;
      }
    }
    for (const u of Object.values(resolved)) urls.add(u);
    const { content: _c, contentLandscape: _l, _effective, ...rest } = s;
    void _c;
    void _l;
    return {
      ...rest,
      startAt: rest.startAt ? new Date(rest.startAt) : null,
      endAt: rest.endAt ? new Date(rest.endAt) : null,
      createdAt: new Date(rest.createdAt),
      updatedAt: new Date(rest.updatedAt),
      content: _effective,
      resolvedMedia: resolved,
    } as EligibleSlide;
  };

  // From the document, not the environment: the spec is part of the version.
  const quiet = parseQuietHours(doc.quiet);
  return {
    version: versionOf(doc),
    displayId: display.id,
    orientation,
    slides: playing.map(toEligible),
    upcoming: upcoming.map(toEligible),
    theme: {
      navy: tenantSettings?.primaryColor || '#1F346D',
      rust: tenantSettings?.accentColor || '#CD5334',
      cream: tenantSettings?.creamColor || '#FAF9F7',
      gold: tenantSettings?.goldColor || '#D4AF37',
      fontPair: tenantSettings?.fontPair || 'classic-sans',
      logoUrl,
    },
    quietHours: quiet ? { ...quiet, heartbeatSec: QUIET_HEARTBEAT_SEC } : null,
    media: [...urls].sort().map((url) => {
      const h = hashByUrl.get(url);
      return h ? { url, sha256: h.sha256, bytes: h.bytes, ext: extOf(url) } : { url };
    }),
    override: overrideMeta,
    defaultKind: defaultContent?.kind === 'url' ? 'url' : 'playlist',
  };
}

type Picked = SnapshotSlide & { _effective: SlideContent };

/** A synthetic slide carrying one looping video (video_loop template): the
 *  media id goes through the ordinary bgVideoMediaId path, so the manifest
 *  lists the file with its hash and the Pis keep it on disk. */
function videoSlide(id: string, title: string, c: { mediaId: string; muted: boolean; fit: 'cover' | 'contain' }, at: Date): Picked {
  const content: SlideContent = { templateType: 'video_loop', bgVideoMediaId: c.mediaId, bgVideoFit: c.fit, audio: !c.muted };
  const iso = at.toISOString();
  return {
    id, title, templateType: 'video_loop', content, contentLandscape: content,
    scheduleType: 'evergreen', startAt: null, endAt: null, targetDisplays: [], active: true, weight: 1,
    priority: false, pin: null, durationOverrideSec: 3600, collectionId: null, displayOrder: 0, sourceId: null,
    createdAt: iso, updatedAt: iso, createdBy: null, updatedBy: null, tenantId: '',
    _effective: content,
  } as unknown as Picked;
}

/** A synthetic slide carrying a web page (external_url template). */
function urlSlide(id: string, title: string, url: string, refreshMin: number | undefined, at: Date): Picked {
  const content: SlideContent = { templateType: 'external_url', url, refreshMin };
  const iso = at.toISOString();
  return {
    id, tenantId: '', templateType: 'external_url', title, content, contentLandscape: content,
    scheduleType: 'evergreen', startAt: null, endAt: null, targetDisplays: [], active: true, weight: 1,
    durationOverrideSec: 3600, priority: false, pin: null, displayOrder: 0, collectionId: null,
    createdAt: iso, updatedAt: iso, createdBy: null, updatedBy: null, sourceId: null,
    _effective: content,
  } as unknown as Picked;
}

/** The slides an override puts on screen: its chosen slides (in the order
 *  chosen), every active slide of its collection, or one web page. Slide
 *  overrides read the live slide rows, not the snapshot: an override is
 *  immediate by design and its slides may be newer than the last publish. */
async function overrideSlides(o: Override, tenantId: string, orientation: SlideOrientation, at: Date): Promise<Picked[]> {
  const c = o.content;
  if (c.kind === 'url') return [urlSlide(`override:${o.id}`, o.name, c.url, c.refreshMin, at)];
  if (c.kind === 'video') {
    // Only this tenant's video; a missing or foreign row resolves to nothing
    // (the default content plays and the dashboard says "empty").
    const m = await db.query.media.findFirst({ where: and(eq(media.id, c.mediaId), eq(media.tenantId, tenantId)), columns: { id: true, type: true } });
    if (!m || m.type !== 'video') return [];
    return [videoSlide(`override:${o.id}`, o.name, c, at)];
  }
  const rows = c.kind === 'slides'
    ? (c.slideIds.length ? await db.query.slides.findMany({ where: and(eq(slidesTable.tenantId, tenantId), inArray(slidesTable.id, c.slideIds)) }) : [])
    : await db.query.slides.findMany({ where: and(eq(slidesTable.tenantId, tenantId), eq(slidesTable.collectionId, c.collectionId)), orderBy: (t, { asc }) => [asc(t.displayOrder), asc(t.createdAt), asc(t.id)] });
  const order = c.kind === 'slides' ? new Map(c.slideIds.map((id, i) => [id, i])) : null;
  const out: Picked[] = [];
  for (const s of rows) {
    if (!s.active) continue;
    const effective = pickContent(s, orientation);
    if (!effective) continue;
    const snapLike = {
      ...s,
      startAt: s.startAt ? new Date(s.startAt).toISOString() : null,
      endAt: s.endAt ? new Date(s.endAt).toISOString() : null,
      createdAt: new Date(s.createdAt).toISOString(),
      updatedAt: new Date(s.updatedAt).toISOString(),
    } as unknown as SnapshotSlide;
    out.push({ ...snapLike, _effective: effective });
  }
  if (order) out.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  return out;
}

/** When the override stops applying after `at` (null = until ended by hand). */
function overrideEndsAt(o: Override): string | null {
  if (o.endedAt) return new Date(o.endedAt).toISOString();
  if (!o.recurrence) return o.endAt ? new Date(o.endAt).toISOString() : null;
  // Recurring: the end of the occurrence that contains `at` is a boundary
  // the player reaches on its own; the dashboard just shows "recurring".
  return o.endAt ? new Date(o.endAt).toISOString() : null;
}

/** Remember the version document so a manifest can be rebuilt anywhere. */
export async function rememberVersionDoc(doc: VersionDoc): Promise<void> {
  await live().set(docKey(versionOf(doc)), canonicalDoc(doc), MANIFEST_TTL_SEC);
}

/** The manifest text for a version: live store first, then a rebuild from
 *  the remembered document. Null when nothing knows this version. */
export async function getManifestText(version: string): Promise<string | null> {
  const hit = await live().get(manifestKey(version));
  if (hit) return hit;
  const docRaw = await live().get(docKey(version));
  if (!docRaw) return null;
  let doc: VersionDoc;
  try {
    doc = JSON.parse(docRaw) as VersionDoc;
  } catch {
    return null;
  }
  if (versionOf(doc) !== version) return null;
  const built = await buildManifestFromNeon(doc);
  if (!built) return null;
  const text = JSON.stringify(built);
  await live().set(manifestKey(version), text, MANIFEST_TTL_SEC);
  return text;
}

export function isVersionString(v: string): boolean {
  return /^[0-9a-f]{16}$/.test(v);
}
