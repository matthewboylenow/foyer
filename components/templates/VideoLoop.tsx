/**
 * A video override: the whole show is the background video, which the
 * player's BgVideoStack renders behind every slide (looping, with the
 * fit and audio the override asked for). This template draws nothing over
 * it. It exists so a video override is an ordinary slide to the player,
 * the manifest and the Pi's media sync.
 */
export function VideoLoop() {
  return <div className="absolute inset-0" aria-hidden />;
}
