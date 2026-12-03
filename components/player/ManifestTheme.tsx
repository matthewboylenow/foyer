'use client';

import { useEffect } from 'react';
import { getFontPair, googleFontsUrlForPair, fontStackForPair } from '@/lib/fonts';
import type { ManifestTheme as Theme } from '@/lib/manifest/build';

function mix(hex: string, target: string, t: number): string {
  const h = hex.replace('#', '');
  const g = target.replace('#', '');
  const c = (i: number, s: string) => parseInt(s.slice(i, i + 2), 16);
  const out = [0, 2, 4].map((i) => Math.round(c(i, h) + (c(i, g) - c(i, h)) * t));
  return `#${out.map((n) => n.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * Applies the tenant theme that came with the manifest to the document,
 * so the display page itself needs no database: the colours and fonts
 * arrive with the playlist and survive in its cache. Mirrors the
 * variables components/TenantTheme.tsx sets for the admin.
 */
export function ManifestTheme({ theme }: { theme: Theme | null }) {
  useEffect(() => {
    if (!theme) return;
    const root = document.documentElement;
    const vars: Record<string, string> = {
      '--color-navy': theme.navy,
      '--color-navy-50': mix(theme.navy, '#ffffff', 0.88),
      '--color-navy-100': mix(theme.navy, '#ffffff', 0.72),
      '--color-navy-500': theme.navy,
      '--color-navy-700': mix(theme.navy, '#000000', 0.22),
      '--color-navy-900': mix(theme.navy, '#000000', 0.55),
      '--color-rust': theme.rust,
      '--color-rust-50': mix(theme.rust, '#ffffff', 0.88),
      '--color-rust-100': mix(theme.rust, '#ffffff', 0.72),
      '--color-rust-500': theme.rust,
      '--color-rust-700': mix(theme.rust, '#000000', 0.22),
      '--color-cream': theme.cream,
      '--color-gold': theme.gold,
      '--color-gold-bright': mix(theme.gold, '#ffffff', 0.25),
    };
    const pair = getFontPair(theme.fontPair);
    const { headingStack, bodyStack } = fontStackForPair(pair);
    vars['--font-serif'] = headingStack;
    vars['--font-sans'] = bodyStack;
    for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v);
    const href = googleFontsUrlForPair(pair);
    let link = document.querySelector<HTMLLinkElement>('link[data-foyer-fonts]');
    if (!link) {
      link = document.createElement('link');
      link.rel = 'stylesheet';
      link.crossOrigin = 'anonymous';
      link.dataset.foyerFonts = '1';
      document.head.appendChild(link);
    }
    if (link.href !== href) link.href = href;
  }, [theme]);
  return null;
}
