import { Player } from '@/components/player/Player';
import { PlayerBoundary } from '@/components/player/PlayerBoundary';
import { StaticTheme } from '@/components/player/StaticTheme';
import { ServiceWorkerRegistration } from '@/components/player/ServiceWorkerRegistration';
import { CleanUrl } from '@/components/player/CleanUrl';

export const dynamic = 'force-dynamic';

/**
 * /display/<displayId>/k/<playerKey>
 *
 * The kiosk URL for an enrolled device. The key is low privilege (it can
 * only make this device look alive and report its errors) and is the most
 * a TV's browser can hold. The page strips it from the address bar at
 * once so it never shows in a screenshot of the screen.
 */
export default async function KeyedDisplayPage({
  params,
}: {
  params: Promise<{ displayId: string; key: string }>;
}) {
  const { displayId, key } = await params;
  return (
    <StaticTheme>
      <CleanUrl to={`/display/${displayId}`} />
      <ServiceWorkerRegistration />
      <PlayerBoundary displayId={displayId}>
        <Player displayId={displayId} playerKey={key} />
      </PlayerBoundary>
    </StaticTheme>
  );
}
