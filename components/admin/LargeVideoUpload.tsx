'use client';

import { useRef, useState } from 'react';
import { upload } from '@vercel/blob/client';
import { Film, Upload } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useTenantSlug } from '@/lib/tenant-client';
import { hashFile, readVideoMetadata } from '@/lib/media/hash-file';
import { UploadProgress } from './UploadProgress';

export interface UploadedVideo {
  id: string;
  blobUrl: string;
  filename: string;
  bytes: number;
  sha256: string;
  durationSec: number | null;
}

/**
 * A full-length MP4 for a video override: hashed in the browser (that
 * hash is what every Pi verifies against), uploaded straight to Blob in
 * parts with a progress bar, then registered with its checksum, size and
 * length. Nothing passes through a serverless function.
 */
export function LargeVideoUpload({ onUploaded, maxGB = 4 }: { onUploaded: (v: UploadedVideo) => void; maxGB?: number }) {
  const [phase, setPhase] = useState<null | { label: string; percent: number }>(null);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const tenantSlug = useTenantSlug();

  async function handleFile(file: File) {
    setError(null);
    if (!/\.(mp4|m4v|mov)$/i.test(file.name) && !/^video\/(mp4|quicktime)$/.test(file.type)) {
      setError('Choose an MP4 (H.264) file.');
      return;
    }
    if (file.size > maxGB * 1024 * 1024 * 1024) {
      setError(`That file is larger than ${maxGB} GB.`);
      return;
    }
    try {
      setPhase({ label: 'Reading the file…', percent: 0 });
      const meta = await readVideoMetadata(file);
      setPhase({ label: 'Checksumming (this is what the screens verify)…', percent: 0 });
      const sha256 = await hashFile(file, (f) => setPhase({ label: 'Checksumming (this is what the screens verify)…', percent: f * 100 }));
      setPhase({ label: 'Uploading…', percent: 0 });
      const pathname = `${tenantSlug ?? 'tenant'}/${file.name}`;
      const result = await upload(pathname, file, {
        access: 'public',
        multipart: true,
        handleUploadUrl: '/api/upload/client',
        clientPayload: JSON.stringify({ type: 'video-large' }),
        contentType: file.type || 'video/mp4',
        onUploadProgress: ({ percentage }) => setPhase({ label: 'Uploading…', percent: percentage }),
      });
      setPhase({ label: 'Registering…', percent: 100 });
      const res = await fetch('/api/media', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ blobUrl: result.url, filename: file.name, bytes: file.size, type: 'video', sha256, durationSec: meta.durationSec, width: meta.width, height: meta.height }),
      });
      const row = (await res.json().catch(() => ({}))) as { id?: string; blobUrl?: string; error?: string };
      if (!res.ok || !row.id || !row.blobUrl) throw new Error(row.error || 'Could not register the video');
      onUploaded({ id: row.id, blobUrl: row.blobUrl, filename: file.name, bytes: file.size, sha256, durationSec: meta.durationSec });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setPhase(null);
      if (inputRef.current) inputRef.current.value = '';
    }
  }

  return (
    <div className="space-y-2">
      {phase ? (
        <UploadProgress percent={phase.percent} label={phase.label} />
      ) : (
        <Button type="button" variant="outline" onClick={() => inputRef.current?.click()}>
          <Upload className="w-4 h-4 mr-2" /> Choose an MP4…
        </Button>
      )}
      <input ref={inputRef} type="file" accept="video/mp4,video/quicktime,.mp4,.m4v,.mov" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) void handleFile(f); }} />
      {error && <p className="text-sm text-rust">{error}</p>}
      <p className="text-xs text-navy/50 flex items-center gap-1"><Film className="w-3.5 h-3.5" /> Up to {maxGB} GB. Each Raspberry Pi downloads it once, verifies it and plays it from its own disk, so it keeps playing through an internet outage.</p>
    </div>
  );
}
