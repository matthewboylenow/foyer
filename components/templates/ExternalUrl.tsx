'use client';

import { useEffect, useRef, useState } from 'react';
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
  const checking = useRef(false);

  useEffect(() => {
    const t = setInterval(() => setNonce((n) => n + 1), refreshMs);
    return () => clearInterval(t);
  }, [refreshMs]);

  // Reachability: a no-cors fetch succeeds (opaquely) when the site
  // answers at all and throws when the network or the site is away.
  useEffect(() => {
    let cancelled = false;
    async function check() {
      if (checking.current) return;
      checking.current = true;
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 8000);
        await fetch(url, { mode: 'no-cors', cache: 'no-store', signal: ctrl.signal });
        clearTimeout(t);
        if (!cancelled) setReachable((r) => (r ? r : (setNonce((n) => n + 1), true)));
      } catch {
        if (!cancelled) setReachable(false);
      } finally {
        checking.current = false;
      }
    }
    void check();
    const t = setInterval(check, 30_000);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [url]);

  let src: string | null = null;
  try {
    const u = new URL(url);
    if (u.protocol === 'https:' || u.protocol === 'http:') src = u.href;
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
          referrerPolicy="no-referrer-when-downgrade"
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
