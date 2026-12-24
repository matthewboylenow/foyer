'use client';

import { useEffect, useRef, useState } from 'react';
import { motion, AnimatePresence, useIsPresent } from 'motion/react';

const ENTER_EASING: [number, number, number, number] = [0.16, 1, 0.3, 1];

interface SlideFrameProps {
  children: React.ReactNode;
  slideId: string;
  holdMs: number;
  enterMs?: number;
  exitMs?: number;
  onDone: () => void;
  /** The slide's own id (slideId above is the per-rotation key). */
  contentId?: string;
  /** An <img> inside a slide failed to load (capture phase; these events do
   *  not bubble). Reports the id of the layer it happened in, which during a
   *  cross-dissolve may be the outgoing slide. */
  onResourceError?: (url: string, slideId: string | null) => void;
}

export function SlideFrame({
  children,
  slideId,
  holdMs,
  enterMs = 1200,
  exitMs = 500,
  onDone,
  onResourceError,
  contentId,
}: SlideFrameProps) {
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  const onResourceErrorRef = useRef(onResourceError);
  onResourceErrorRef.current = onResourceError;
  const frameRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = frameRef.current;
    if (!el) return;
    const handler = (e: Event) => {
      const t = e.target as HTMLElement | null;
      if (t && t.tagName === 'IMG') {
        const layer = t.closest<HTMLElement>('[data-slide-id]');
        onResourceErrorRef.current?.((t as HTMLImageElement).currentSrc || (t as HTMLImageElement).src, layer?.dataset.slideId ?? null);
      }
    };
    el.addEventListener('error', handler, true);
    return () => el.removeEventListener('error', handler, true);
  }, []);

  // Re-armed after every turn, even when the same slide stays on (a pool of
  // one), so the player keeps reaching its loop boundary and adopting
  // queued changes.
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    const totalMs = enterMs + holdMs;
    const timer = setTimeout(() => {
      onDoneRef.current();
      setTurn((n) => n + 1);
    }, totalMs);
    return () => clearTimeout(timer);
  }, [slideId, enterMs, holdMs, turn]);

  return (
    <div ref={frameRef} className="absolute inset-0">
      <AnimatePresence mode="sync">
        <SlideLayer key={slideId} contentId={contentId} enterMs={enterMs} exitMs={exitMs}>
          {children}
        </SlideLayer>
      </AnimatePresence>
    </div>
  );
}

// Inner layer so `useIsPresent()` reports this slide's presence (not the
// SlideFrame's). When it returns false, AnimatePresence is running its exit
// animation; we set data-exiting so globals.css can pause ambient motion
// (ken-burns/glow-pulse/drift) on the outgoing copy.
function SlideLayer({
  children,
  contentId,
  enterMs,
  exitMs,
}: {
  children: React.ReactNode;
  contentId?: string;
  enterMs: number;
  exitMs: number;
}) {
  const isPresent = useIsPresent();

  return (
    <motion.div
      className="absolute inset-0"
      data-exiting={!isPresent ? 'true' : undefined}
      data-slide-id={contentId}
      style={{ willChange: 'opacity, transform' }}
      initial={{ opacity: 0, scale: 1.03 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{
        opacity: 0,
        transition: { duration: exitMs / 1000, ease: 'linear' },
      }}
      transition={{ duration: enterMs / 1000, ease: ENTER_EASING }}
    >
      {children}
    </motion.div>
  );
}
