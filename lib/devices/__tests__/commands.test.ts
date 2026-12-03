import { describe, it, expect, beforeEach } from 'vitest';
import { MemoryStore } from '@/lib/live/store';
import { setLiveStore } from '@/lib/live';
import { queueDeviceCommand, nextDeviceCommand, ackDeviceCommand, listDeviceCommands } from '../commands';

let t = 1_700_000_000_000;
const clock = () => t;
const scope = { tenantId: 'tenant-a', deviceId: '11111111-1111-4111-8111-111111111111' };

describe('device command state machine', () => {
  beforeEach(() => {
    t = 1_700_000_000_000;
    setLiveStore(new MemoryStore(clock));
  });

  it('queues, delivers once, and walks the ack states', async () => {
    const c = await queueDeviceCommand(scope, 'reboot', 'matt', {}, new Date(t));
    expect(c.state).toBe('queued');
    const n = await nextDeviceCommand(scope, new Date(t));
    expect(n?.id).toBe(c.id);
    expect(n?.state).toBe('delivered');
    expect(await ackDeviceCommand(scope, c.id, 'received', undefined, new Date(t))).toMatchObject({ state: 'received' });
    expect(await ackDeviceCommand(scope, c.id, 'running', undefined, new Date(t))).toMatchObject({ state: 'running' });
    expect(await ackDeviceCommand(scope, c.id, 'done', 'rebooted', new Date(t))).toMatchObject({ state: 'done', result: 'rebooted' });
    // Terminal: repeats and regressions are ignored.
    expect(await ackDeviceCommand(scope, c.id, 'failed', 'late', new Date(t))).toMatchObject({ state: 'done' });
    expect(await nextDeviceCommand(scope, new Date(t))).toBeNull();
  });

  it('redelivers an unacknowledged command up to three times, then stops', async () => {
    const c = await queueDeviceCommand(scope, 'screenshot', null, {}, new Date(t));
    for (let i = 0; i < 3; i++) expect((await nextDeviceCommand(scope, new Date(t)))?.id).toBe(c.id);
    expect(await nextDeviceCommand(scope, new Date(t))).toBeNull();
  });

  it('expires a command nobody picked up', async () => {
    await queueDeviceCommand(scope, 'reload', null, {}, new Date(t));
    t += 11 * 60_000;
    expect(await nextDeviceCommand(scope, new Date(t))).toBeNull();
    expect((await listDeviceCommands(scope, new Date(t)))[0]?.state).toBe('expired');
  });

  it('a newer command of the same type supersedes a queued one, other types queue in order', async () => {
    const a = await queueDeviceCommand(scope, 'reboot', null, {}, new Date(t));
    await queueDeviceCommand(scope, 'screenshot', null, {}, new Date(t + 1));
    const b = await queueDeviceCommand(scope, 'reboot', null, {}, new Date(t + 2));
    const list = await listDeviceCommands(scope, new Date(t + 3));
    expect(list.find((c) => c.id === a.id)?.state).toBe('superseded');
    const s = await nextDeviceCommand(scope, new Date(t + 3));
    expect(s?.type).toBe('screenshot');
    // Until the agent acknowledges it, the screenshot is what gets redelivered.
    expect((await nextDeviceCommand(scope, new Date(t + 4)))?.id).toBe(s!.id);
    await ackDeviceCommand(scope, s!.id, 'received', undefined, new Date(t + 5));
    expect((await nextDeviceCommand(scope, new Date(t + 6)))?.id).toBe(b.id);
  });

  it('refuses an ack for an undelivered command, from another device, and times out a stalled run', async () => {
    const c = await queueDeviceCommand(scope, 'update', null, {}, new Date(t));
    expect((await ackDeviceCommand(scope, c.id, 'done', undefined, new Date(t)))?.state).toBe('queued');
    await nextDeviceCommand(scope, new Date(t));
    expect(await ackDeviceCommand({ ...scope, deviceId: '22222222-2222-4222-8222-222222222222' }, c.id, 'done', 'spoof', new Date(t))).toBeNull();
    await ackDeviceCommand(scope, c.id, 'running', undefined, new Date(t));
    t += 31 * 60_000;
    expect((await listDeviceCommands(scope, new Date(t)))[0]).toMatchObject({ state: 'failed', result: expect.stringContaining('30 minutes') });
  });

  it('concurrent queueing keeps every command', async () => {
    await Promise.all([
      queueDeviceCommand(scope, 'reboot', 'a', {}, new Date(t)),
      queueDeviceCommand(scope, 'screenshot', 'b', {}, new Date(t)),
      queueDeviceCommand(scope, 'update', 'c', {}, new Date(t)),
    ]);
    expect((await listDeviceCommands(scope, new Date(t))).map((c) => c.type).sort()).toEqual(['reboot', 'screenshot', 'update']);
  });

  it('rotate carries its args; ack of an unknown id is null', async () => {
    const c = await queueDeviceCommand(scope, 'rotate', 'matt', { degrees: '270' }, new Date(t));
    expect((await nextDeviceCommand(scope, new Date(t)))?.args).toEqual({ degrees: '270' });
    expect(await ackDeviceCommand(scope, '22222222-2222-4222-8222-222222222222', 'done', undefined, new Date(t))).toBeNull();
    expect(c.expiresAt > c.issuedAt).toBe(true);
  });

  it('is scoped by tenant and device', async () => {
    await queueDeviceCommand(scope, 'reboot', null, {}, new Date(t));
    expect(await nextDeviceCommand({ tenantId: 'tenant-b', deviceId: scope.deviceId }, new Date(t))).toBeNull();
    expect(await nextDeviceCommand({ ...scope, deviceId: '22222222-2222-4222-8222-222222222222' }, new Date(t))).toBeNull();
  });
});
