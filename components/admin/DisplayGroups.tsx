'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Layers, Pencil, Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { toast } from '@/lib/toast';
import type { TargetGroup } from './TargetPicker';

/**
 * Display groups on the Displays page: name a set of screens once and
 * target it from slides and overrides. Membership changes apply within a
 * heartbeat (the pointer is refreshed), no publish needed.
 */
export function DisplayGroups({ groups: initial, displays }: { groups: TargetGroup[]; displays: { id: string; name: string }[] }) {
  const router = useRouter();
  const [groups, setGroups] = useState(initial);
  const [editing, setEditing] = useState<{ id?: string; name: string; displayIds: string[] } | null>(null);
  const [busy, setBusy] = useState(false);

  async function save() {
    if (!editing) return;
    setBusy(true);
    try {
      const res = await fetch(editing.id ? `/api/display-groups/${editing.id}` : '/api/display-groups', {
        method: editing.id ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: editing.name, displayIds: editing.displayIds }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not save the group');
      setGroups((prev) => (editing.id ? prev.map((g) => (g.id === editing.id ? data : g)) : [...prev, data]).sort((a, b) => a.name.localeCompare(b.name)));
      setEditing(null);
      toast.success(editing.id ? 'Group updated; screens pick it up within a minute' : 'Group created');
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save the group');
    } finally {
      setBusy(false);
    }
  }

  async function remove(g: TargetGroup) {
    if (!confirm(`Delete the group "${g.name}"? Slides and overrides aimed at it keep their other screens; one aimed only at this group will show nowhere until you re-aim it.`)) return;
    const res = await fetch(`/api/display-groups/${g.id}`, { method: 'DELETE' });
    if (!res.ok) return toast.error('Could not delete the group');
    setGroups((prev) => prev.filter((x) => x.id !== g.id));
    toast.success('Group deleted');
    router.refresh();
  }

  const nameOf = new Map(displays.map((d) => [d.id, d.name]));

  return (
    <section className="rounded-xl border border-border bg-white/60 p-4 space-y-3">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Layers className="w-4 h-4 text-navy/60" />
          <h2 className="font-serif text-lg font-semibold text-navy">Groups</h2>
          <span className="text-xs text-navy/50">Aim slides and overrides at several screens at once.</span>
        </div>
        {!editing && (
          <Button size="sm" variant="ghost" onClick={() => setEditing({ name: '', displayIds: [] })} disabled={displays.length === 0}>
            <Plus className="w-3.5 h-3.5 mr-1" /> New group
          </Button>
        )}
      </div>
      {groups.length === 0 && !editing && <p className="text-sm text-navy/50">No groups yet. A group like &ldquo;Lobby TVs&rdquo; saves checking the same screens on every slide.</p>}
      {groups.length > 0 && (
        <ul className="divide-y divide-border">
          {groups.map((g) => (
            <li key={g.id} className="flex items-center justify-between gap-3 py-2">
              <div className="min-w-0">
                <span className="font-medium text-sm text-navy">{g.name}</span>
                <span className="text-xs text-navy/55 ml-2">
                  {g.displayIds.length === 0 ? 'no screens' : g.displayIds.map((id) => nameOf.get(id) ?? '?').join(', ')}
                </span>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <Button size="sm" variant="ghost" onClick={() => setEditing({ id: g.id, name: g.name, displayIds: [...g.displayIds] })} title="Edit">
                  <Pencil className="w-3.5 h-3.5" />
                </Button>
                <Button size="sm" variant="ghost" onClick={() => remove(g)} title="Delete">
                  <Trash2 className="w-3.5 h-3.5" />
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {editing && (
        <div className="rounded-lg border border-border bg-cream/40 p-3 space-y-3">
          <Input value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} placeholder="Group name, like Lobby TVs" maxLength={60} autoFocus />
          <div className="flex flex-wrap gap-3 text-sm">
            {displays.map((d) => (
              <label key={d.id} className="flex items-center gap-1">
                <input
                  type="checkbox"
                  className="accent-rust w-4 h-4"
                  checked={editing.displayIds.includes(d.id)}
                  onChange={(e) => setEditing({ ...editing, displayIds: e.target.checked ? [...editing.displayIds, d.id] : editing.displayIds.filter((x) => x !== d.id) })}
                />
                {d.name}
              </label>
            ))}
          </div>
          <div className="flex gap-2">
            <Button size="sm" onClick={save} disabled={busy || !editing.name.trim()}>{editing.id ? 'Save' : 'Create'}</Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(null)} disabled={busy}>Cancel</Button>
          </div>
        </div>
      )}
    </section>
  );
}
