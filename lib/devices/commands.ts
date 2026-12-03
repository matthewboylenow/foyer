import { randomUUID } from 'node:crypto';
import { live } from '@/lib/live';
import type { AgentCommand } from '@/lib/db/schema';

/**
 * Device commands as a state machine in the live store.
 *
 *   queued → delivered → received → running → done | failed
 *                                            ↘ expired | superseded
 *
 * A command is a hash `cmd:<id>`; the device's queue is a Redis list of
 * ids under `t:<tenant>:dev:<device>:cmds` (newest last, appended
 * atomically). Delivery
 * hands out the oldest command that is still `queued` and not past its
 * expiry; a newer command of the same type supersedes an older queued
 * one. The agent acks each transition (lib/devices/agent routes) and
 * journals before acting, so a reboot that cuts the connection is
 * reconciled on the next boot. Terminal hashes are kept for a day so the
 * dashboard can show the timeline.
 */

export type CommandState = 'queued' | 'delivered' | 'received' | 'running' | 'done' | 'failed' | 'expired' | 'superseded';

export interface DeviceCommand {
  id: string;
  /** The device this command belongs to; acks from any other device are refused. */
  deviceId: string;
  type: AgentCommand;
  args: Record<string, string>;
  by: string | null;
  issuedAt: string;
  expiresAt: string;
  state: CommandState;
  deliveredAt?: string;
  receivedAt?: string;
  finishedAt?: string;
  result?: string;
  attempts: number;
}

export interface DeviceScope {
  tenantId: string;
  deviceId: string;
}

const TERMINAL: CommandState[] = ['done', 'failed', 'expired', 'superseded'];
const KEEP_SEC = 24 * 3600;
const QUEUE_MAX = 20;
/** A command still "running" this long after its last ack is marked failed. */
const RUNNING_TIMEOUT_SEC = 30 * 60;

/** How long a command may wait to be picked up before it lapses. */
export const COMMAND_TTL_SEC: Record<AgentCommand, number> = {
  reload: 10 * 60,
  reboot: 10 * 60,
  screenshot: 10 * 60,
  update: 60 * 60,
  rotate: 60 * 60,
  enroll: 15 * 60,
};

const key = {
  queue: (s: DeviceScope) => `t:${s.tenantId}:dev:${s.deviceId}:cmds`,
  cmd: (s: DeviceScope, id: string) => `t:${s.tenantId}:cmd:${id}`,
};

async function readQueue(s: DeviceScope): Promise<string[]> {
  return live().listAll(key.queue(s));
}

function parse(h: Record<string, string> | null): DeviceCommand | null {
  if (!h || !h.id) return null;
  let args: Record<string, string> = {};
  try {
    args = h.args ? (JSON.parse(h.args) as Record<string, string>) : {};
  } catch {
    args = {};
  }
  return {
    id: h.id,
    deviceId: h.deviceId ?? '',
    type: h.type as AgentCommand,
    args,
    by: h.by || null,
    issuedAt: h.issuedAt,
    expiresAt: h.expiresAt,
    state: (h.state as CommandState) ?? 'queued',
    deliveredAt: h.deliveredAt || undefined,
    receivedAt: h.receivedAt || undefined,
    finishedAt: h.finishedAt || undefined,
    result: h.result || undefined,
    attempts: Number(h.attempts ?? 0),
  };
}

async function readMany(s: DeviceScope, ids: string[]): Promise<DeviceCommand[]> {
  if (ids.length === 0) return [];
  const rows = await live().hgetallMany(ids.map((id) => key.cmd(s, id)));
  return rows.map(parse).filter((c): c is DeviceCommand => c !== null);
}

async function patch(s: DeviceScope, id: string, fields: Record<string, string>): Promise<void> {
  await live().hset(key.cmd(s, id), fields, KEEP_SEC);
}

/** Lapse anything past its expiry, and anything left running too long;
 *  returns the live list. */
async function settle(s: DeviceScope, cmds: DeviceCommand[], now: Date): Promise<DeviceCommand[]> {
  for (const c of cmds) {
    if (TERMINAL.includes(c.state)) continue;
    if (['queued', 'delivered'].includes(c.state) && new Date(c.expiresAt) <= now) {
      c.state = 'expired';
      c.finishedAt = now.toISOString();
      await patch(s, c.id, { state: 'expired', finishedAt: c.finishedAt });
    } else if (['received', 'running'].includes(c.state)) {
      const since = new Date(c.receivedAt ?? c.deliveredAt ?? c.issuedAt).getTime();
      if (now.getTime() - since > RUNNING_TIMEOUT_SEC * 1000) {
        c.state = 'failed';
        c.finishedAt = now.toISOString();
        c.result = 'no result from the device within 30 minutes';
        await patch(s, c.id, { state: 'failed', finishedAt: c.finishedAt, result: c.result });
      }
    }
  }
  return cmds;
}

export async function queueDeviceCommand(
  s: DeviceScope,
  type: AgentCommand,
  by: string | null,
  args: Record<string, string> = {},
  now = new Date(),
): Promise<DeviceCommand> {
  const ids = await readQueue(s);
  const existing = await settle(s, await readMany(s, ids), now);
  // A newer command of the same type replaces an older one still waiting.
  for (const c of existing) {
    if (c.type === type && c.state === 'queued') {
      c.state = 'superseded';
      await patch(s, c.id, { state: 'superseded', finishedAt: now.toISOString() });
    }
  }
  const cmd: DeviceCommand = {
    id: randomUUID(),
    deviceId: s.deviceId,
    type,
    args,
    by,
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + COMMAND_TTL_SEC[type] * 1000).toISOString(),
    state: 'queued',
    attempts: 0,
  };
  await patch(s, cmd.id, {
    id: cmd.id,
    deviceId: s.deviceId,
    type,
    args: JSON.stringify(args),
    by: by ?? '',
    issuedAt: cmd.issuedAt,
    expiresAt: cmd.expiresAt,
    state: 'queued',
    attempts: '0',
  });
  await live().listAppend(key.queue(s), cmd.id, QUEUE_MAX, KEEP_SEC);
  return cmd;
}

/**
 * The next command for the agent: the oldest one still queued (or
 * delivered but never acknowledged, retried up to three times) and not
 * expired. Marks it delivered.
 */
export async function nextDeviceCommand(s: DeviceScope, now = new Date()): Promise<DeviceCommand | null> {
  const ids = await readQueue(s);
  if (ids.length === 0) return null;
  const cmds = await settle(s, await readMany(s, ids), now);
  const next = cmds.find((c) => c.state === 'queued' || (c.state === 'delivered' && c.attempts < 3));
  if (!next) return null;
  next.state = 'delivered';
  next.deliveredAt = now.toISOString();
  next.attempts += 1;
  await patch(s, next.id, { state: 'delivered', deliveredAt: next.deliveredAt, attempts: String(next.attempts) });
  return next;
}

export type AckState = 'received' | 'running' | 'done' | 'failed';

/** Records an agent acknowledgement. Idempotent: a repeat of a terminal
 *  state is ignored; a state cannot move backwards. */
export async function ackDeviceCommand(
  s: DeviceScope,
  id: string,
  state: AckState,
  result: string | undefined,
  now = new Date(),
): Promise<DeviceCommand | null> {
  const cur = parse(await live().hgetall(key.cmd(s, id)));
  if (!cur) return null;
  // Only the device the command was issued to may acknowledge it.
  if (cur.deviceId && cur.deviceId !== s.deviceId) return null;
  const order: CommandState[] = ['queued', 'delivered', 'received', 'running', 'done', 'failed'];
  if (TERMINAL.includes(cur.state)) return cur;
  // A command the server never delivered cannot be acknowledged.
  if (cur.state === 'queued') return cur;
  if (order.indexOf(state) < order.indexOf(cur.state)) return cur;
  const fields: Record<string, string> = { state };
  if (state === 'received') fields.receivedAt = now.toISOString();
  if (state === 'done' || state === 'failed') fields.finishedAt = now.toISOString();
  if (result) fields.result = result.slice(0, 500);
  await patch(s, id, fields);
  return { ...cur, ...fields, state } as DeviceCommand;
}

/** Recent commands for the dashboard, newest first. */
export async function listDeviceCommands(s: DeviceScope, now = new Date()): Promise<DeviceCommand[]> {
  const ids = await readQueue(s);
  const cmds = await settle(s, await readMany(s, ids), now);
  return cmds.reverse();
}

export function isTerminal(state: CommandState): boolean {
  return TERMINAL.includes(state);
}
