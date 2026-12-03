import { describe, it, expect, beforeEach, vi } from 'vitest';
import { MemoryStore } from '@/lib/live/store';
import { setLiveStore } from '@/lib/live';
import { issueCredential } from '../keys';
import { queueDeviceCommand } from '../commands';

const device = {
  id: '33333333-3333-4333-8333-333333333333',
  tenantId: 'tenant-a',
  displayId: '11111111-1111-4111-8111-111111111111',
  name: 'Meaney Hall Pi',
  kind: 'pi',
  keyVersion: 2,
  keyRotatedAt: new Date(),
  config: { rotation: 270 },
};
const neon: string[] = [];
vi.mock('@/lib/db/client', () => ({
  db: {
    query: { devices: { findFirst: async () => { neon.push('devices.findFirst'); return device; } } },
    update: () => ({ set: () => ({ where: async () => { neon.push('update'); } }) }),
    insert: () => ({ values: async (v: unknown) => { neon.push(`insert:${JSON.stringify(v).slice(0, 40)}`); } }),
  },
}));
import { POST as checkin } from '@/app/api/agent/checkin/route';
import { POST as ack } from '@/app/api/agent/ack/route';
import { invalidateDeviceCache } from '../auth';

process.env.AUTH_SECRET = 'test-auth-secret-0000000000000000';
const token = issueCredential('agent', device.id, 2);
const oldToken = issueCredential('agent', device.id, 1);

function post(fn: typeof checkin, path: string, body: unknown, auth?: string) {
  return fn(new Request(`http://x${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) } }));
}

describe('agent v2 routes', () => {
  beforeEach(async () => {
    setLiveStore(new MemoryStore());
    neon.length = 0;
    await invalidateDeviceCache(device.id);
  });

  it('refuses missing, forged and foreign tokens', async () => {
    expect((await post(checkin, '/api/agent/checkin', {})).status).toBe(401);
    expect((await post(checkin, '/api/agent/checkin', {}, token.slice(0, -2) + 'zz')).status).toBe(403);
    expect((await post(checkin, '/api/agent/checkin', {}, issueCredential('player', device.id, 2))).status).toBe(403);
  });

  it('accepts the previous key version during the grace period', async () => {
    expect((await post(checkin, '/api/agent/checkin', { agentVersion: '2.0.0' }, oldToken)).status).toBe(200);
  });

  it('records vitals, hands out a queued command, and acks it through to done with one Neon write', async () => {
    await queueDeviceCommand({ tenantId: device.tenantId, deviceId: device.id }, 'screenshot', 'matt');
    const res = await post(checkin, '/api/agent/checkin', { agentVersion: '2.0.0', cpuTempC: 51, linkType: 'ethernet', junk: 'x' }, token);
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(j.command).toMatchObject({ type: 'screenshot' });
    expect(j.config).toEqual({ rotation: 270 });
    // Neon: device row (cached from now on) and the agent-version update.
    expect(neon).toEqual(['devices.findFirst', 'update']);

    for (const state of ['received', 'running', 'done']) {
      const a = await post(ack, '/api/agent/ack', { id: j.command.id, state, result: state === 'done' ? 'uploaded' : undefined }, token);
      expect(a.status).toBe(200);
      expect((await a.json()).state).toBe(state);
    }
    expect(neon.filter((n) => n.startsWith('insert'))).toHaveLength(1);
    // Repeat ack after done is ignored; unknown id is 404; bad state 400.
    expect((await (await post(ack, '/api/agent/ack', { id: j.command.id, state: 'failed' }, token)).json()).state).toBe('done');
    expect((await post(ack, '/api/agent/ack', { id: '44444444-4444-4444-8444-444444444444', state: 'done' }, token)).status).toBe(404);
    expect((await post(ack, '/api/agent/ack', { id: j.command.id, state: 'nope' }, token)).status).toBe(400);
  });

  it('a second check-in a minute later touches Neon not at all', async () => {
    await post(checkin, '/api/agent/checkin', { agentVersion: '2.0.0' }, token);
    const before = neon.length;
    vi.useFakeTimers({ now: Date.now() + 60_000 });
    try {
      const res = await post(checkin, '/api/agent/checkin', { agentVersion: '2.0.0' }, token);
      expect(res.status).toBe(200);
      expect((await res.json()).command).toBeNull();
      expect(neon.slice(before)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
