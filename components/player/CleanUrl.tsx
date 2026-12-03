'use client';

import { useEffect } from 'react';
import { rememberKioskUrl } from '@/lib/player-reload';

/** Remember the address the kiosk loaded, then replace the address bar
 *  with `to` (no navigation). Reloads go back to the remembered one. */
export function CleanUrl({ to }: { to: string }) {
  useEffect(() => {
    try {
      rememberKioskUrl(window.location.href);
      window.history.replaceState(window.history.state, '', to);
    } catch {
      /* ignore */
    }
  }, [to]);
  return null;
}
