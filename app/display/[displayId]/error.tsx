'use client';

import { useEffect } from 'react';
import { reportError } from '@/lib/reportError';
import { reloadPlayer } from '@/lib/player-reload';

/**
 * Next's error boundary for the display route. Anything the
 * PlayerBoundary cannot catch (a server component failing, a chunk that
 * will not load) lands here instead of the framework's "Application
 * error" page: quiet navy, one report, reload after a pause.
 */
export default function DisplayError({ error }: { error: Error & { digest?: string } }) {
  useEffect(() => {
    reportError({ source: 'player', message: `Display route error: ${error.message}`, stack: error.stack, context: { digest: error.digest ?? null } });
    const t = setTimeout(() => reloadPlayer(), 45_000);
    return () => clearTimeout(t);
  }, [error]);
  return <div className="fixed inset-0 bg-navy-900" />;
}
