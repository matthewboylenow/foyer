import { OfflineRetry } from '@/components/player/OfflineRetry';

export const dynamic = 'force-static';

/**
 * What the service worker shows when a display page has never been
 * cached and the network is away (first boot without a connection). No
 * browser error page, no parish name (tenants differ): a quiet navy
 * screen that retries on its own.
 */
export default function OfflinePage() {
  return (
    <div className="foyer-display fixed inset-0 bg-navy-900 flex items-end justify-center p-8 cursor-none">
      {/* Works even when no script can load: the page reloads itself. */}
      <meta httpEquiv="refresh" content="30" />
      <OfflineRetry />
      <p className="text-cream/40 text-sm font-sans">Waiting for the network…</p>
    </div>
  );
}
