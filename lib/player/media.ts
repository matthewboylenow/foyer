import type { EligibleSlide } from '@/lib/db/queries';

/**
 * Every media URL a playlist needs on screen: the manifest's own list when
 * it has one (lib/manifest/build.ts), otherwise collected from the slides'
 * resolved media (older cached playlists, test fixtures). Sorted and
 * unique so callers can compare lists.
 */
export function mediaUrlsOf(data: { media?: { url: string }[] | null; slides?: Pick<EligibleSlide, 'resolvedMedia'>[] | null }): string[] {
  const urls = new Set<string>();
  if (Array.isArray(data.media)) {
    for (const m of data.media) if (m && typeof m.url === 'string') urls.add(m.url);
  } else {
    for (const s of data.slides ?? []) {
      for (const u of Object.values(s.resolvedMedia ?? {})) if (typeof u === 'string' && u) urls.add(u);
    }
  }
  return [...urls].sort();
}
