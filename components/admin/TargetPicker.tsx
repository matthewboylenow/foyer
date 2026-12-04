'use client';

/**
 * Which screens: a shared picker for slide and override targets. Groups
 * first, then single screens; nothing checked means every screen. Values
 * are display and group ids mixed in one list (see lib/displays/targets).
 */
export interface TargetGroup {
  id: string;
  name: string;
  displayIds: string[];
}
export interface TargetDisplay {
  id: string;
  name: string;
}

export function TargetPicker({
  displays,
  groups = [],
  value,
  onChange,
  compact = false,
}: {
  displays: TargetDisplay[];
  groups?: TargetGroup[];
  value: string[];
  onChange: (next: string[]) => void;
  /** One wrapping row (forms) instead of a list (editor sidebar). */
  compact?: boolean;
}) {
  const toggle = (id: string) => onChange(value.includes(id) ? value.filter((x) => x !== id) : [...value, id]);
  const covered = new Set(groups.filter((g) => value.includes(g.id)).flatMap((g) => g.displayIds));
  const row = compact ? 'flex flex-wrap gap-3 text-sm' : 'space-y-2';
  const item = compact ? 'flex items-center gap-1' : 'flex items-center gap-2 cursor-pointer';
  return (
    <div className="space-y-2">
      <label className={item}>
        <input type="checkbox" className="accent-rust w-4 h-4" checked={value.length === 0} onChange={() => onChange([])} />
        <span className="text-sm">Every screen</span>
      </label>
      {groups.length > 0 && (
        <div className={row}>
          {groups.map((g) => (
            <label key={g.id} className={item} title={`${g.displayIds.length} screen${g.displayIds.length === 1 ? '' : 's'}`}>
              <input type="checkbox" className="accent-rust w-4 h-4" checked={value.includes(g.id)} onChange={() => toggle(g.id)} />
              <span className="text-sm font-medium">{g.name}</span>
              <span className="text-[10px] uppercase tracking-widest text-navy/50">group</span>
            </label>
          ))}
        </div>
      )}
      <div className={row}>
        {displays.map((d) => (
          <label key={d.id} className={`${item} ${covered.has(d.id) && !value.includes(d.id) ? 'opacity-60' : ''}`} title={covered.has(d.id) ? 'Already covered by a checked group' : undefined}>
            <input type="checkbox" className="accent-rust w-4 h-4" checked={value.includes(d.id) || covered.has(d.id)} disabled={covered.has(d.id) && !value.includes(d.id)} onChange={() => toggle(d.id)} />
            <span className="text-sm">{d.name}</span>
          </label>
        ))}
      </div>
    </div>
  );
}

/** "Lobby TVs, Narthex" for a target list; "every screen" when empty. */
export function describeTargets(targets: string[] | null | undefined, displays: TargetDisplay[], groups: TargetGroup[] = []): string {
  const t = targets ?? [];
  if (t.length === 0) return 'every screen';
  const names = new Map<string, string>([...groups.map((g) => [g.id, g.name] as const), ...displays.map((d) => [d.id, d.name] as const)]);
  return t.map((id) => names.get(id) ?? 'a removed screen').join(', ');
}
