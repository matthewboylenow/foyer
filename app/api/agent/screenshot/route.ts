import { authenticateAgent, authFailureResponse } from '@/lib/devices/auth';
import { storeScreenshot } from '@/lib/devices/screenshot';

/**
 * POST /api/agent/screenshot   Authorization: Bearer <agent token>
 * Raw image body (image/jpeg or image/png), at most 3 MB. Stored at a
 * fixed Blob path per display (overwritten each time).
 */
export async function POST(req: Request) {
  const auth = await authenticateAgent(req);
  if ('error' in auth) return authFailureResponse(auth.error);
  return storeScreenshot(req, { tenantId: auth.device.tenantId, displayId: auth.device.displayId, deviceId: auth.device.id });
}
