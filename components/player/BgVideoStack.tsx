'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { BlurFill } from './BlurFill';

interface BgVideoStackProps {
  urls: string[];
  activeUrl: string | null;
  /** How the active video sits in the frame; from the slide's content. */
  fit?: 'cover' | 'contain';
  /** Play the active video's sound (a video override that asked for it). */
  audio?: boolean;
  /** The active video's clock stopped and a reload of the element did not help. */
  onStuck?: (url: string) => void;
}

/**
 * Renders every unique bg-video URL in the slide pool as a stable, persistent
 * <video> element behind the slide layer. Only the active URL is opaque + playing;
 * the others are paused and hidden. Because the elements never unmount, Tizen /
 * Chromium can keep the bytes resident — the prior approach remounted the
 * <video> on every slide rotation, which forced fresh Range requests
 * each cycle and dominated transfer usage.
 *
 * With fit "contain" the whole video shows, and a blurred copy of its own
 * frames fills the rest of the screen (see BlurFill) so nothing reads as
 * a small band in the middle.
 */
export function BgVideoStack({ urls, activeUrl, fit = 'cover', audio = false, onStuck }: BgVideoStackProps) {
  const [els, setEls] = useState<Record<string, HTMLVideoElement | null>>({});
  const register = useCallback((url: string, el: HTMLVideoElement | null) => {
    setEls((prev) => (prev[url] === el ? prev : { ...prev, [url]: el }));
  }, []);

  return (
    <div className="absolute inset-0 overflow-hidden pointer-events-none">
      {fit === 'contain' && activeUrl && <BlurFill video={els[activeUrl] ?? null} />}
      {urls.map((url) => (
        <BgVideoEl key={url} url={url} active={url === activeUrl} fit={fit} audio={audio && url === activeUrl} onElement={register} onStuck={onStuck} />
      ))}
    </div>
  );
}

function BgVideoEl({
  url,
  active,
  fit,
  audio,
  onElement,
  onStuck,
}: {
  url: string;
  active: boolean;
  fit: 'cover' | 'contain';
  audio: boolean;
  onElement: (url: string, el: HTMLVideoElement | null) => void;
  onStuck?: (url: string) => void;
}) {
  const ref = useRef<HTMLVideoElement | null>(null);
  const onStuckRef = useRef(onStuck);
  onStuckRef.current = onStuck;

  // Stall check: while active and supposedly playing, currentTime must move
  // between ten-second checks. Two still checks → reload the element and
  // play again; two more → tell the player (which reloads the page).
  useEffect(() => {
    if (!active) return;
    let last = -1;
    let still = 0;
    const t = setInterval(() => {
      const el = ref.current;
      if (!el || el.paused || el.ended || el.readyState < 2) return;
      if (el.currentTime === last) {
        still += 1;
        if (still === 2) {
          el.load();
          void el.play().catch(() => {});
        } else if (still >= 4) {
          still = 0;
          onStuckRef.current?.(url);
        }
      } else {
        still = 0;
      }
      last = el.currentTime;
    }, 10_000);
    return () => clearInterval(t);
  }, [active, url]);

  // Hand the element up once per mount. (An inline callback ref here
  // re-ran on every render, detaching and reattaching, and each pass set
  // state in the parent: an infinite update loop, React error #185.)
  useEffect(() => {
    onElement(url, ref.current);
    return () => onElement(url, null);
  }, [url, onElement]);

  // The muted attribute alone does not change a playing element; set the
  // property too.
  useEffect(() => {
    const el = ref.current;
    if (el) el.muted = !audio;
  }, [audio]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (active) {
      void el.play().catch(() => {
        // Autoplay with sound is refused outside the kiosk: play silently
        // rather than show a black screen. (A silent refusal retries next cycle.)
        if (!el.muted) {
          el.muted = true;
          void el.play().catch(() => {});
        }
      });
    } else {
      el.pause();
    }
  }, [active]);

  return (
    <video
      ref={ref}
      src={url}
      muted={!audio}
      loop
      playsInline
      preload="auto"
      style={{
        position: 'absolute',
        inset: 0,
        width: '100%',
        height: '100%',
        objectFit: fit,
        opacity: active ? 1 : 0,
        transition: 'opacity 600ms ease-out',
      }}
    />
  );
}
