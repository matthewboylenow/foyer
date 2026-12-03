'use client';

import { useEffect } from 'react';
import { registerPlayerServiceWorker } from '@/lib/player/sw-client';

/** Registers the player's service worker once the page is up. */
export function ServiceWorkerRegistration() {
  useEffect(() => {
    void registerPlayerServiceWorker();
  }, []);
  return null;
}
