'use client';

import { useEffect } from 'react';

/** Replace the address bar with `to` (no navigation). */
export function CleanUrl({ to }: { to: string }) {
  useEffect(() => {
    try {
      window.history.replaceState(window.history.state, '', to);
    } catch {
      /* ignore */
    }
  }, [to]);
  return null;
}
