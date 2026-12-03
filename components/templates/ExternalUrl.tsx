'use client';

import { useEffect, useState } from 'react';
import type { ExternalUrlContent } from '@/lib/db/schema';

/**
 * A web page as a slide: the Prayer Wall, a livestream page, a parish
 * site. Rendered full-canvas in an iframe inside FitCanvas, so the page
 * sees a 1080×1920 (or 1920×1080) viewport whatever the panel reports.
 * Reloaded every `refreshMin` minutes (default 60). While the page cannot
 * be reached the frame is hidden behind quiet navy rather than a browser
 * error page, and it comes back on its own.
 */
export function ExternalUrl({ content, logoUrl }: { content: ExternalUrlContent; logoUrl?: string | null }) {
  const [nonce, setNonce] = useState(0);
  const [reachable, setReachable] = useState(true);
  const url = content.url;
  const refreshMs = Math.max(1, content.refreshMin ?? 60) * 60_000;

  useEffect(() => {
    const t = setInterval(() => setNonce((n) => n + 1), refreshMs);
    return () => clearInterval(t);
  }, [refreshMs]);

  // Reachability: a no-cors fetch resolves (opaquely) when the site answers
  // and throws when the network or the site is away. While the page shows,
  // check every five minutes; while it is hidden, every 30 seconds, and
  // bring it back the moment the site answers.
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    async function check() {
      if (cancelled) return;
      let ok = false;
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 8000);
        await fetch(url, { mode: 'no-cors', cache: 'no-store', signal: ctrl.signal, referrerPolicy: 'no-referrer' });
        clearTimeout(t);
        ok = true;
      } catch {
        ok = false;
      }
      if (cancelled) return;
      setReachable((prev) => {
        if (!prev && ok) setTimeout(() => setNonce((n) => n + 1), 0);
        return ok;
      });
      timer = setTimeout(check, ok ? 5 * 60_000 : 30_000);
    }
    void check();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [url]);

  let src: string | null = null;
  try {
    const u = new URL(url);
    if (u.protocol === 'https:') src = u.href;
  } catch {
    src = null;
  }

  return (
    <div className="absolute inset-0 bg-navy-900" data-external-url={url}>
      {src && reachable ? (
        <iframe
          key={nonce}
          src={src}
          title="External content"
          className="absolute inset-0 w-full h-full border-0"
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups-to-escape-sandbox"
          allow="autoplay; fullscreen"
          referrerPolicy="no-referrer"
          style={{ background: 'transparent' }}
        />
      ) : (
        <div className="absolute inset-0 flex items-center justify-center">
          {logoUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={logoUrl} alt="" style={{ maxWidth: '40%', maxHeight: '30%', opacity: 0.85 }} />
          ) : null}
        </div>
      )}
    </div>
  );
}
