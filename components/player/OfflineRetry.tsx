'use client';

import { useEffect } from 'react';
import { reloadPlayer } from '@/lib/player-reload';

/** Retry the real page every 30 seconds until the network is back. */
export function OfflineRetry() {
  useEffect(() => {
    const t = setInterval(() => {
      if (navigator.onLine !== false) reloadPlayer();
    }, 30_000);
    const onOnline = () => reloadPlayer();
    window.addEventListener('online', onOnline);
    return () => {
      clearInterval(t);
      window.removeEventListener('online', onOnline);
    };
  }, []);
  return null;
}
