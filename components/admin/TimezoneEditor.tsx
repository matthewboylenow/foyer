'use client';

import { useState } from 'react';
import { toast } from '@/lib/toast';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';

/** The tenant's IANA time zone: recurring overrides and dates are read in it. */
export function TimezoneEditor({ initial }: { initial: string }) {
  const [zone, setZone] = useState(initial);
  const [saving, setSaving] = useState(false);
  const browserZone = typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : '';
  let preview = '';
  try {
    preview = new Date().toLocaleString('en-US', { timeZone: zone, weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  } catch {
    preview = 'not a known time zone';
  }
  async function save() {
    setSaving(true);
    try {
      const res = await fetch('/api/settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ timezone: zone.trim() }) });
      if (!res.ok) throw new Error();
      toast.success('Time zone saved');
    } catch {
      toast.error('Not a known time zone');
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="space-y-3">
      <div className="space-y-1">
        <Label className="text-sm">Time zone</Label>
        <Input value={zone} onChange={(e) => setZone(e.target.value)} placeholder="America/New_York" list="tz-suggestions" />
        <datalist id="tz-suggestions">
          {[browserZone, 'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'America/Phoenix', 'America/Anchorage', 'Pacific/Honolulu', 'UTC'].filter((z, i, a) => z && a.indexOf(z) === i).map((z) => <option key={z} value={z} />)}
        </datalist>
        <p className="text-xs text-navy/50">Right now there it is {preview}.{browserZone && browserZone !== zone ? ` Your browser is in ${browserZone}.` : ''}</p>
      </div>
      <Button onClick={save} disabled={saving || !zone.trim()} size="sm">Save</Button>
    </div>
  );
}
