'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { AlertTriangle, Clock, Plus, Square, Trash2, Pencil } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { TargetPicker, describeTargets, type TargetGroup } from './TargetPicker';
import { LargeVideoUpload, type UploadedVideo } from './LargeVideoUpload';
import { OverrideScreens, useScreenStatuses } from './OverrideScreens';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import type { OverrideContent, OverrideRecurrence } from '@/lib/db/schema';
import { overrideInEffect } from '@/lib/overrides/schedule';

export interface VideoChoice {
  id: string;
  blobUrl: string;
  filename: string;
  bytes: number | null;
  durationSec: number | null;
  sha256: string | null;
}

export interface OverrideRow {
  id: string;
  name: string;
  kind: 'slides' | 'collection' | 'url' | 'video';
  content: OverrideContent;
  targetDisplays: string[];
  priority: number;
  startAt: string | null;
  endAt: string | null;
  recurrence: OverrideRecurrence | null;
  active: boolean;
  endedAt: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

interface Props {
  initial: OverrideRow[];
  displays: { id: string; name: string }[];
  groups?: TargetGroup[];
  slides: { id: string; title: string; templateType: string; active: boolean }[];
  collections: { id: string; name: string }[];
  /** Uploaded videos a video override can show. */
  videos?: VideoChoice[];
  zone: string;
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function fmt(iso: string | null, zone: string): string {
  if (!iso) return '';
  return new Date(iso).toLocaleString('en-US', { timeZone: zone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** Local datetime-input value ↔ ISO, in the browser's zone (the admin's). */
function toLocalInput(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function fromLocalInput(v: string): string | null {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

type Draft = {
  id?: string;
  name: string;
  kind: 'slides' | 'collection' | 'url' | 'video';
  slideIds: string[];
  mediaId: string;
  muted: boolean;
  fit: 'cover' | 'contain';
  collectionId: string;
  url: string;
  refreshMin: number;
  targetDisplays: string[];
  priority: number;
  startAt: string;
  endAt: string;
  recurring: boolean;
  days: number[];
  start: string;
  end: string;
  active: boolean;
  revive?: boolean;
};

const blank: Draft = { name: '', kind: 'slides', slideIds: [], mediaId: '', muted: true, fit: 'contain', collectionId: '', url: '', refreshMin: 60, targetDisplays: [], priority: 50, startAt: '', endAt: '', recurring: false, days: [], start: '18:00', end: '20:00', active: true };

function toDraft(o: OverrideRow): Draft {
  return {
    id: o.id, name: o.name, kind: o.kind,
    slideIds: o.content.kind === 'slides' ? o.content.slideIds : [],
    collectionId: o.content.kind === 'collection' ? o.content.collectionId : '',
    url: o.content.kind === 'url' ? o.content.url : '',
    refreshMin: o.content.kind === 'url' ? (o.content.refreshMin ?? 60) : 60,
    mediaId: o.content.kind === 'video' ? o.content.mediaId : '',
    muted: o.content.kind === 'video' ? o.content.muted : true,
    fit: o.content.kind === 'video' ? o.content.fit : 'contain',
    targetDisplays: o.targetDisplays ?? [], priority: o.priority,
    startAt: toLocalInput(o.startAt), endAt: toLocalInput(o.endAt),
    recurring: !!o.recurrence, days: o.recurrence?.days ?? [], start: o.recurrence?.start ?? '18:00', end: o.recurrence?.end ?? '20:00',
    active: o.active,
    revive: false,
  };
}

function status(o: OverrideRow, now: number, zone: string): { label: string; tone: 'live' | 'soon' | 'past' | 'off' } {
  if (!o.active) return { label: 'Off', tone: 'off' };
  if (o.endedAt && new Date(o.endedAt).getTime() <= now) return { label: 'Ended', tone: 'past' };
  if (o.endAt && new Date(o.endAt).getTime() <= now) return { label: 'Over', tone: 'past' };
  if (o.startAt && new Date(o.startAt).getTime() > now) return { label: 'Scheduled', tone: 'soon' };
  const like = { ...o, startAt: o.startAt ? new Date(o.startAt) : null, endAt: o.endAt ? new Date(o.endAt) : null, endedAt: o.endedAt ? new Date(o.endedAt) : null, createdAt: new Date(o.createdAt) };
  if (o.recurrence) return overrideInEffect(like, zone, new Date(now)) ? { label: 'Live now (recurring)', tone: 'live' } : { label: 'Recurring · not this hour', tone: 'soon' };
  return { label: 'Live now', tone: 'live' };
}

export function OverridesManager({ initial, displays, groups = [], slides, collections, videos: initialVideos = [], zone }: Props) {
  const router = useRouter();
  const [rows, setRows] = useState(initial);
  const [videos, setVideos] = useState<VideoChoice[]>(initialVideos);
  // Live per-screen state for anything on or coming up (the Displays
  // status, from the live store; polled only while this page is open).
  const watching = initial.some((o) => o.active && !o.endedAt && (!o.endAt || Date.parse(o.endAt) > Date.now()));
  const statuses = useScreenStatuses(watching);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [emergency, setEmergency] = useState<{ headline: string; body: string; durationMin: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const now = Date.now();

  async function refresh() {
    const res = await fetch('/api/overrides', { cache: 'no-store' });
    if (res.ok) setRows((await res.json()) as OverrideRow[]);
    router.refresh();
  }

  async function save() {
    if (!draft) return;
    setBusy(true);
    try {
      const body = {
        revive: draft.revive === true,
        name: draft.name, kind: draft.kind, slideIds: draft.slideIds, collectionId: draft.collectionId || undefined, url: draft.url, refreshMin: draft.refreshMin,
        mediaId: draft.mediaId || undefined, muted: draft.muted, fit: draft.fit,
        targetDisplays: draft.targetDisplays, priority: draft.priority,
        startAt: fromLocalInput(draft.startAt), endAt: fromLocalInput(draft.endAt),
        recurrence: draft.recurring ? { days: draft.days, start: draft.start, end: draft.end } : null,
        active: draft.active,
      };
      const res = await fetch(draft.id ? `/api/overrides/${draft.id}` : '/api/overrides', { method: draft.id ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        toast.error(data.error ?? 'Could not save');
        return;
      }
      toast.success(draft.id ? 'Override saved — screens update within a minute (ten overnight)' : 'Override created — screens update within a minute (ten overnight)');
      setDraft(null);
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  async function endNow(o: OverrideRow) {
    if (!confirm(`End "${o.name}" now? The usual content comes back within a minute.`)) return;
    const res = await fetch(`/api/overrides/${o.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ end: true }) });
    if (res.ok) {
      toast.success('Ended');
      await refresh();
    } else toast.error('Could not end it');
  }

  async function remove(o: OverrideRow) {
    if (!confirm(`Delete "${o.name}"?`)) return;
    const res = await fetch(`/api/overrides/${o.id}`, { method: 'DELETE' });
    if (res.status === 204) {
      toast.success('Deleted');
      await refresh();
    } else toast.error('Could not delete');
  }

  async function sendEmergency() {
    if (!emergency) return;
    setBusy(true);
    try {
      const res = await fetch('/api/overrides/emergency', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ headline: emergency.headline, body: emergency.body, durationMin: emergency.durationMin ? Number(emergency.durationMin) : undefined }) });
      const data = (await res.json().catch(() => ({}))) as { error?: string; live?: boolean };
      if (!res.ok) {
        toast.error(data.error ?? 'Could not post it');
        return;
      }
      if (data.live === false) toast.warning('Saved, but the screens have never been published to: press Publish on the Slides page first');
      else toast.success('On every screen within a minute (ten overnight)');
      setEmergency(null);
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  const live = rows.filter((o) => status(o, now, zone).tone === 'live');
  const upcoming = rows.filter((o) => status(o, now, zone).tone === 'soon');
  const rest = rows.filter((o) => !live.includes(o) && !upcoming.includes(o));

  return (
    <div className="space-y-6">
      <div className="flex gap-2 flex-wrap">
        <Button onClick={() => setDraft({ ...blank })} className="bg-navy text-cream hover:bg-navy-700">
          <Plus className="w-4 h-4 mr-1" /> New override
        </Button>
        <Button variant="outline" onClick={() => setEmergency({ headline: '', body: '', durationMin: '' })} className="border-rust text-rust hover:bg-rust/10">
          <AlertTriangle className="w-4 h-4 mr-1" /> Emergency notice
        </Button>
      </div>

      {emergency && (
        <div className="rounded-xl border border-rust/40 bg-rust/5 p-4 space-y-3">
          <p className="font-medium text-navy">Emergency notice: on every screen now, above everything else.</p>
          <div className="space-y-1">
            <Label>Headline</Label>
            <Input value={emergency.headline} onChange={(e) => setEmergency({ ...emergency, headline: e.target.value })} placeholder="Mass is cancelled this evening" autoFocus />
          </div>
          <div className="space-y-1">
            <Label>Details (optional)</Label>
            <Textarea value={emergency.body} onChange={(e) => setEmergency({ ...emergency, body: e.target.value })} rows={3} placeholder="Because of the weather. Please stay safe; Mass will be livestreamed at 7." />
          </div>
          <div className="space-y-1">
            <Label>Take it down after</Label>
            <select className="h-9 rounded-md border border-input bg-background px-3 text-sm" value={emergency.durationMin} onChange={(e) => setEmergency({ ...emergency, durationMin: e.target.value })}>
              <option value="">When I end it</option>
              <option value="60">1 hour</option>
              <option value="180">3 hours</option>
              <option value="720">12 hours</option>
              <option value="1440">24 hours</option>
            </select>
          </div>
          <div className="flex gap-2">
            <Button onClick={sendEmergency} disabled={busy || !emergency.headline.trim()} className="bg-rust text-cream hover:bg-rust-700">Put it on the screens</Button>
            <Button variant="ghost" onClick={() => setEmergency(null)}>Cancel</Button>
          </div>
        </div>
      )}

      {draft && (
        <div className="rounded-xl border border-navy/15 bg-white p-4 space-y-4">
          <p className="font-medium text-navy">{draft.id ? 'Edit override' : 'New override'}</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label>Name</Label>
              <Input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="Parish mission evenings" />
            </div>
            <div className="space-y-1">
              <Label>Priority</Label>
              <select className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm" value={draft.priority} onChange={(e) => setDraft({ ...draft, priority: Number(e.target.value) })}>
                <option value={100}>100 · Emergency (beats everything)</option>
                <option value={75}>75 · Important event</option>
                <option value={50}>50 · Normal</option>
                <option value={25}>25 · Background (loses to anything else)</option>
              </select>
            </div>
          </div>
          <div className="space-y-1">
            <Label>What to show</Label>
            <div className="flex gap-3 text-sm">
              {(['slides', 'collection', 'url', 'video'] as const).map((k) => (
                <label key={k} className="flex items-center gap-1">
                  <input type="radio" checked={draft.kind === k} onChange={() => setDraft({ ...draft, kind: k })} />
                  {k === 'slides' ? 'Chosen slides' : k === 'collection' ? 'A collection' : k === 'url' ? 'A web page' : 'A video, full screen'}
                </label>
              ))}
            </div>
          </div>
          {draft.kind === 'slides' && (
            <div className="max-h-56 overflow-auto rounded-md border border-navy/10 p-2 grid grid-cols-1 sm:grid-cols-2 gap-1 text-sm">
              {slides.map((s) => (
                <label key={s.id} className={`flex items-center gap-2 ${s.active ? '' : 'text-navy/40'}`}>
                  <input type="checkbox" checked={draft.slideIds.includes(s.id)} onChange={(e) => setDraft({ ...draft, slideIds: e.target.checked ? [...draft.slideIds, s.id] : draft.slideIds.filter((x) => x !== s.id) })} />
                  <span className="truncate">{s.title || 'Untitled'}</span>
                  {!s.active && <span className="text-[10px] uppercase">inactive</span>}
                </label>
              ))}
            </div>
          )}
          {draft.kind === 'collection' && (
            <select className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm" value={draft.collectionId} onChange={(e) => setDraft({ ...draft, collectionId: e.target.value })}>
              <option value="">Choose a collection…</option>
              {collections.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          )}
          {draft.kind === 'video' && (
            <div className="space-y-3 rounded-md border border-navy/10 p-3">
              {videos.length > 0 && (
                <div className="space-y-1">
                  <Label>Video</Label>
                  <select className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm" value={draft.mediaId} onChange={(e) => setDraft({ ...draft, mediaId: e.target.value })}>
                    <option value="">Choose an uploaded video…</option>
                    {videos.map((v) => (
                      <option key={v.id} value={v.id} disabled={!v.sha256}>
                        {v.filename}{v.bytes ? ` · ${Math.round(v.bytes / 1048576)} MB` : ''}{v.durationSec ? ` · ${Math.floor(v.durationSec / 60)}:${String(Math.round(v.durationSec % 60)).padStart(2, '0')}` : ''}{v.sha256 ? '' : ' · no checksum yet'}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <div className="space-y-1">
                <Label>{videos.length > 0 ? 'Or upload a new one' : 'Upload the video'}</Label>
                <LargeVideoUpload onUploaded={(v: UploadedVideo) => { setVideos((prev) => [{ id: v.id, blobUrl: v.blobUrl, filename: v.filename, bytes: v.bytes, durationSec: v.durationSec, sha256: v.sha256 }, ...prev]); setDraft((d) => (d ? { ...d, mediaId: v.id } : d)); toast.success('Video uploaded and checksummed'); }} />
              </div>
              <div className="flex flex-wrap gap-4 text-sm">
                <label className="flex items-center gap-2"><Switch checked={!draft.muted} onCheckedChange={(v) => setDraft({ ...draft, muted: !v })} /> Play its sound</label>
                <label className="flex items-center gap-1">
                  <input type="radio" checked={draft.fit === 'contain'} onChange={() => setDraft({ ...draft, fit: 'contain' })} /> Show the whole picture
                </label>
                <label className="flex items-center gap-1">
                  <input type="radio" checked={draft.fit === 'cover'} onChange={() => setDraft({ ...draft, fit: 'cover' })} /> Fill the screen (may crop)
                </label>
              </div>
              <p className="text-xs text-navy/55">It loops full screen for the whole window and beats the usual playlist and any default web page. Each screen switches to it as soon as it has the whole file; the screens list below shows each one&rsquo;s progress.</p>
            </div>
          )}
          {draft.kind === 'url' && (
            <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-3">
              <div className="space-y-1">
                <Label>Web page address</Label>
                <Input value={draft.url} onChange={(e) => setDraft({ ...draft, url: e.target.value })} placeholder="https://" inputMode="url" />
              </div>
              <div className="space-y-1">
                <Label>Reload every</Label>
                <select className="h-9 rounded-md border border-input bg-background px-3 text-sm" value={draft.refreshMin} onChange={(e) => setDraft({ ...draft, refreshMin: Number(e.target.value) })}>
                  <option value={5}>5 min</option><option value={15}>15 min</option><option value={60}>hour</option><option value={360}>6 h</option><option value={1440}>day</option>
                </select>
              </div>
            </div>
          )}
          <div className="space-y-1">
            <Label>Screens</Label>
            <TargetPicker compact displays={displays} groups={groups} value={draft.targetDisplays} onChange={(targetDisplays) => setDraft({ ...draft, targetDisplays })} />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label>From (leave empty for right away; your clock&rsquo;s time zone)</Label>
              <Input type="datetime-local" value={draft.startAt} onChange={(e) => setDraft({ ...draft, startAt: e.target.value })} />
            </div>
            <div className="space-y-1">
              <Label>Until (leave empty for &ldquo;until I end it&rdquo;; your clock&rsquo;s time zone)</Label>
              <Input type="datetime-local" value={draft.endAt} onChange={(e) => setDraft({ ...draft, endAt: e.target.value })} />
            </div>
          </div>
          <div className="space-y-2">
            <label className="flex items-center gap-2 text-sm"><Switch checked={draft.recurring} onCheckedChange={(v) => setDraft({ ...draft, recurring: v })} /> Only on certain days and hours (parish time, {zone})</label>
            {draft.recurring && (
              <div className="flex flex-wrap items-center gap-3 text-sm">
                {DAYS.map((d, i) => (
                  <label key={d} className="flex items-center gap-1">
                    <input type="checkbox" checked={draft.days.includes(i)} onChange={(e) => setDraft({ ...draft, days: e.target.checked ? [...draft.days, i].sort() : draft.days.filter((x) => x !== i) })} /> {d}
                  </label>
                ))}
                <span>from</span>
                <Input type="time" className="w-32" value={draft.start} onChange={(e) => setDraft({ ...draft, start: e.target.value })} />
                <span>to</span>
                <Input type="time" className="w-32" value={draft.end} onChange={(e) => setDraft({ ...draft, end: e.target.value })} />
              </div>
            )}
          </div>
          <label className="flex items-center gap-2 text-sm"><Switch checked={draft.active} onCheckedChange={(v) => setDraft({ ...draft, active: v })} /> Active</label>
          {draft.id && rows.find((r) => r.id === draft.id)?.endedAt && (
            <label className="flex items-center gap-2 text-sm"><Switch checked={!!draft.revive} onCheckedChange={(v) => setDraft({ ...draft, revive: v })} /> Put it back on (it was ended by hand)</label>
          )}
          <div className="flex gap-2">
            <Button onClick={save} disabled={busy || !draft.name.trim()} className="bg-navy text-cream hover:bg-navy-700">{draft.id ? 'Save' : 'Create'}</Button>
            <Button variant="ghost" onClick={() => setDraft(null)}>Cancel</Button>
          </div>
        </div>
      )}

      {[['Live now', live], ['Scheduled', upcoming], ['Past and off', rest]].map(([title, list]) => (
        <section key={title as string}>
          <h2 className="text-xs uppercase tracking-widest text-navy/50 mb-2">{title as string}</h2>
          {(list as OverrideRow[]).length === 0 ? (
            <p className="text-sm text-navy/40">Nothing here.</p>
          ) : (
            <ul className="space-y-2">
              {(list as OverrideRow[]).map((o) => {
                const st = status(o, now, zone);
                return (
                  <li key={o.id} className="rounded-xl border border-navy/10 bg-white p-3 flex items-start justify-between gap-3 flex-wrap">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className={`text-[10px] uppercase tracking-widest font-semibold px-1.5 py-0.5 rounded ${st.tone === 'live' ? 'bg-emerald-100 text-emerald-800' : st.tone === 'soon' ? 'bg-amber-100 text-amber-800' : 'bg-navy/8 text-navy/60'}`}>{st.label}</span>
                        <span className="font-medium text-navy">{o.name}</span>
                        <span className="text-xs text-navy/50">priority {o.priority}</span>
                      </div>
                      <p className="text-xs text-navy/60 mt-1">
                        {o.kind === 'video' ? `Video ${videos.find((v) => v.id === (o.content.kind === 'video' ? o.content.mediaId : ''))?.filename ?? ''}${o.content.kind === 'video' ? (o.content.muted ? ', silent' : ', with sound') : ''}` : o.kind === 'url' ? `Web page ${o.content.kind === 'url' ? o.content.url : ''}` : o.kind === 'collection' ? `Collection ${collections.find((c) => c.id === (o.content.kind === 'collection' ? o.content.collectionId : ''))?.name ?? ''}` : `${o.content.kind === 'slides' ? o.content.slideIds.length : 0} slide(s)`}
                        {' · '}
                        {describeTargets(o.targetDisplays, displays, groups)}
                        {o.recurrence ? ` · ${o.recurrence.days.map((d) => DAYS[d]).join(' ')} ${o.recurrence.start}–${o.recurrence.end}` : ''}
                        {o.startAt || o.endAt ? ` · ${o.startAt ? fmt(o.startAt, zone) : 'now'} → ${o.endAt ? fmt(o.endAt, zone) : 'until ended'}` : ' · until ended'}
                        {o.endedAt ? ` · ended ${fmt(o.endedAt, zone)}` : ''}
                      </p>
                      {(st.tone === 'live' || st.tone === 'soon') && (
                        <OverrideScreens
                          override={{ id: o.id, active: o.active, startAt: o.startAt, endAt: o.endAt, endedAt: o.endedAt, mediaUrl: o.content.kind === 'video' ? (videos.find((v) => v.id === (o.content as { mediaId: string }).mediaId)?.blobUrl ?? null) : null }}
                          targetDisplays={o.targetDisplays}
                          displays={displays}
                          groups={groups}
                          statuses={statuses}
                        />
                      )}
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {st.tone === 'live' && (
                        <Button variant="outline" size="sm" onClick={() => endNow(o)} title="Bring the usual content back now"><Square className="w-3.5 h-3.5 mr-1" /> End now</Button>
                      )}
                      <Button variant="ghost" size="sm" onClick={() => setDraft(toDraft(o))}><Pencil className="w-3.5 h-3.5" /></Button>
                      <Button variant="ghost" size="sm" onClick={() => remove(o)}><Trash2 className="w-3.5 h-3.5" /></Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      ))}
      <p className="text-xs text-navy/40 flex items-center gap-1"><Clock className="w-3 h-3" /> Times shown in {zone}. Two overrides at the same priority cannot overlap on the same screens; give one a higher priority instead.</p>
    </div>
  );
}
