'use client';

import { useEffect } from 'react';
import { reloadPlayer } from '@/lib/player-reload';

/**
 * Root-layout error boundary. A display page gets a quiet navy screen that
 * reloads itself (never Next's "Application error" page); the admin gets
 * a plain message and a reload button.
 */
export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const isDisplay = typeof window !== 'undefined' && window.location.pathname.startsWith('/display/');
  useEffect(() => {
    if (!isDisplay) return;
    const t = setTimeout(() => reloadPlayer(), 45_000);
    return () => clearTimeout(t);
  }, [isDisplay]);
  return (
    <html lang="en">
      <body style={{ margin: 0, background: '#101c3a', color: '#FAF9F7', fontFamily: 'system-ui, sans-serif', minHeight: '100vh', display: 'grid', placeItems: 'center', cursor: isDisplay ? 'none' : 'auto' }}>
        {isDisplay ? null : (
          <div style={{ textAlign: 'center', padding: 24 }}>
            <p>Something went wrong{error.digest ? ` (${error.digest})` : ''}.</p>
            <button onClick={reset} style={{ padding: '8px 16px', borderRadius: 8, border: '1px solid #FAF9F7', background: 'transparent', color: 'inherit', cursor: 'pointer' }}>
              Try again
            </button>
          </div>
        )}
      </body>
    </html>
  );
}
