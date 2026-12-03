import { Player } from '@/components/player/Player';
import { PlayerBoundary } from '@/components/player/PlayerBoundary';
import { StaticTheme } from '@/components/player/StaticTheme';
import { ServiceWorkerRegistration } from '@/components/player/ServiceWorkerRegistration';

export const dynamic = 'force-dynamic';

export default async function DisplayPage({
  params,
}: {
  params: Promise<{ displayId: string }>;
}) {
  const { displayId } = await params;
  return (
    <StaticTheme>
      <ServiceWorkerRegistration />
      <PlayerBoundary displayId={displayId}>
        <Player displayId={displayId} />
      </PlayerBoundary>
    </StaticTheme>
  );
}
