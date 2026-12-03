/**
 * The display page's theme wrapper: brand defaults only, no database.
 * The tenant's real theme arrives with the manifest and is applied by
 * components/player/ManifestTheme.tsx, so the page renders identically
 * whether or not Neon is reachable and can be cached by a service worker.
 * Variable names match components/TenantTheme.tsx (the admin wrapper).
 */
export function StaticTheme({ children }: { children: React.ReactNode }) {
  return <div className="contents">{children}</div>;
}
