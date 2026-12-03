import { describe, it, expect, vi } from 'vitest';
import type { Tenant } from '@/lib/db/schema';

/**
 * The MCP tool surface with the database mocked: every tool registers with
 * a description a client can act on, reads go to the right rows, writes
 * audit as mcp:<tool>, and nothing publishes unless asked.
 */

const slideRow = {
  id: '11111111-1111-4111-8111-111111111111',
  tenantId: 't1',
  sourceId: 'chat:a',
  title: 'Fest',
  templateType: 'general',
  content: { templateType: 'general', headline: 'Saint Helen Fest', meta: 'Sat', body: '<p>Join us.</p>' },
  contentLandscape: null,
  scheduleType: 'dated',
  startAt: null,
  endAt: new Date('2026-11-08T22:00:00Z'),
  targetDisplays: [],
  active: true,
  priority: false,
  pin: null,
  weight: 1,
  durationOverrideSec: null,
  collectionId: null,
  displayOrder: 0,
  createdAt: new Date(),
  updatedAt: new Date(),
  createdBy: 'mcp',
  updatedBy: 'mcp',
};

const updates: unknown[] = [];
const audit: { action: string }[] = [];
const published: unknown[] = [];

vi.mock('@/lib/db/client', () => ({
  db: {
    query: {
      slides: { findMany: async () => [slideRow, { ...slideRow, id: '22222222-2222-4222-8222-222222222222', sourceId: null, active: false, title: 'Old' }], findFirst: async () => slideRow },
      displays: { findMany: async () => [{ id: 'd1', name: 'Lobby', location: null, orientation: 'portrait', lastHeartbeatAt: new Date(), active: true }] },
      auditLog: { findMany: async () => [] },
      collections: { findFirst: async () => ({ id: 'c1' }) },
    },
    update: () => ({ set: (v: unknown) => ({ where: async () => void updates.push(v) }) }),
  },
}));
vi.mock('@/lib/fleet', () => ({ getPlayerErrorStats: async () => ({ count: 0, lastAt: null, lastMessage: null }) }));
vi.mock('@/lib/live/state', () => ({ getPlayerLiveMany: async (scopes: unknown[]) => scopes.map(() => ({ lastBeat: new Date(), slideId: null, slideSince: null, viewport: null })) }));
vi.mock('@/lib/auth/session', () => ({ logAudit: async (row: { action: string }) => void audit.push(row) }));
vi.mock('@/lib/publish', () => ({
  publishPlaylist: async (...a: unknown[]) => {
    published.push(a);
    return { id: 'snap', slideCount: 1, publishedAt: new Date() };
  },
  getPublishStatus: async () => ({ publishedAt: null, publishedBy: null, reason: null, slideCount: 0, dirty: true, changes: [{ id: 'x', title: 'Fest', kind: 'added' }] }),
}));

vi.mock('@/lib/import/parse-email', () => ({
  parseEmailText: async (_t: string, _d: string, source?: string) => ({
    items: source === 'bulletin'
      ? [
          { heading: 'Breakfast with Santa', subtitle: 'Saturday, December 5', paragraphs: ['Santa is coming.'], cta: '', ctaUrl: '', eventDate: '2026-12-05', kind: 'announcement' },
          { heading: 'Christmas Concert', subtitle: 'Friday, December 4', paragraphs: ['Carols.'], cta: '', ctaUrl: '', eventDate: '2026-12-04', kind: 'announcement' },
          { heading: 'From Our Pastor', subtitle: '', paragraphs: ['Dear friends.'], cta: '', ctaUrl: '', eventDate: '', kind: 'letter' },
        ]
      : [{ heading: 'Fest', subtitle: '', paragraphs: ['Come.'], cta: '', ctaUrl: '', eventDate: '', kind: 'announcement' }],
    usage: {}, model: 'x',
  }),
}));
const retireCalls: unknown[] = [];
vi.mock('@/lib/import/announcements', async () => {
  const actual = await vi.importActual<typeof import('@/lib/import/announcements')>('@/lib/import/announcements');
  return {
    ...actual,
    loadActiveAnnouncements: async () => [slideRow, { ...slideRow, id: '33333333-3333-4333-8333-333333333333', title: 'Breakfast With Santa', content: { templateType: 'general', headline: 'Breakfast With Santa', eventDate: '2026-12-05' } }],
    retirePastAnnouncements: async (_t: string, _a: string, opts: { dryRun?: boolean; auditAction: string }) => {
      retireCalls.push(opts);
      audit.push({ action: opts.auditAction });
      return { retired: [{ id: 'old', title: 'Old', endAt: null, eventDate: '2026-10-01' }], dryRun: !!opts.dryRun, published: false };
    },
  };
});
vi.mock('@/lib/import/create-slides', () => ({
  BULLETIN_COLLECTION_PREFIX: 'Bulletin · ',
  defaultImportCollectionName: (_d?: Date, prefix = 'Email blast · ') => `${prefix}Test`,
  createEmailSlides: async (_t: string, opts: { items: unknown[]; publish?: boolean }, _a: unknown, action: string) => {
    audit.push({ action });
    return { collectionId: 'c', collectionName: 'Email blast · Test', created: opts.items.map((_, i) => ({ id: `s${i}`, title: 't' })), deactivated: 2, published: !!opts.publish };
  },
}));

const parishApplied: unknown[] = [];
vi.mock('@/lib/import/bulletin', () => ({
  readBulletin: async () => ({
    found: true, sourceUrl: 'https://sainthelen.org/b.pdf', bulletinDate: '2026-11-15', pages: 2,
    weekendLabel: 'Weekend of November 14 / 15',
    weekendRows: [{ timeLabel: '5:00PM', intention: 'A' }], weekdayRows: [{ timeLabel: 'Nov 16', intention: 'B' }],
    associationNames: ['C', 'D'], candle: { name: 'E', inMemoryOf: true }, warnings: [],
  }),
  loadBulletinText: async () => ({ pages: ['M A S S I N T E N T I O N S…', 'announcements…'], sourceUrl: 'https://sainthelen.org/b.pdf', bulletinDate: '2026-11-15' }),
  parishSectionFromPages: () => ({
    found: true, weekendLabel: 'Weekend of November 14 / 15',
    weekendRows: [{ timeLabel: '5:00PM', intention: 'A' }], weekdayRows: [{ timeLabel: 'Nov 16', intention: 'B' }],
    associationNames: ['C', 'D'], candle: { name: 'E', inMemoryOf: true }, warnings: [],
  }),
  applyParishUpdate: async (_t: string, update: unknown, _a: string, opts: { auditAction: string; publish?: boolean }) => {
    parishApplied.push(update);
    audit.push({ action: opts.auditAction });
    return { updated: [{ slide: 'intentions', id: 'i', created: false }], skipped: [], published: !!opts.publish };
  },
}));

import { registerFoyerTools } from '../tools';

type Handler = (args: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;
const tools = new Map<string, { config: { description: string; inputSchema: { parse: (v: unknown) => unknown } }; handler: Handler }>();
const fakeServer = {
  registerTool: (name: string, config: never, handler: Handler) => tools.set(name, { config, handler }),
};
const tenant = { id: 't1', name: 'Saint Helen Parish', slug: 'saint-helen' } as Tenant;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
registerFoyerTools(fakeServer as any, { tenant, actor: 'mcp' });

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const t = tools.get(name)!;
  const parsed = t.config.inputSchema.parse(args) as Record<string, unknown>;
  const res = await t.handler(parsed);
  return { res, data: res.isError ? null : JSON.parse(res.content[0].text) };
};

describe('registerFoyerTools', () => {
  it('registers the six tools, each with a plain-English description', () => {
    expect([...tools.keys()].sort()).toEqual([
      'create_bulletin_slides', 'create_email_slides', 'get_screen_status', 'get_slide', 'list_slides', 'publish_screens',
      'read_bulletin', 'read_email', 'retire_past_slides', 'set_slide_active', 'sync_bulletin', 'update_parish_slides', 'upsert_slides',
    ]);
    for (const [, t] of tools) expect(t.config.description.length).toBeGreaterThan(40);
    expect(tools.get('upsert_slides')!.config.description).toMatch(/endAt/);
    expect(tools.get('upsert_slides')!.config.description).toMatch(/headline/i);
  });

  it('list_slides defaults to active and keeps the full body; source filter splits keys', async () => {
    const { data } = await call('list_slides');
    expect(data.count).toBe(1);
    expect(data.slides[0]).toMatchObject({ source: 'chat', sourceId: 'a', headline: 'Saint Helen Fest', body: '<p>Join us.</p>', active: true });
    const all = await call('list_slides', { status: 'all' });
    expect(all.data.count).toBe(2);
    const admin = await call('list_slides', { status: 'all', source: 'admin' });
    expect(admin.data.slides.map((s: { title: string }) => s.title)).toEqual(['Old']);
  });

  it('get_slide returns the content JSON untouched', async () => {
    const { data } = await call('get_slide', { id: slideRow.id });
    expect(data.content).toEqual(slideRow.content);
  });

  it('set_slide_active writes, audits as mcp:set_slide_active and stays staged by default', async () => {
    const { data } = await call('set_slide_active', { id: slideRow.id, active: false });
    expect(data.changed).toBe(true);
    expect(updates.at(-1)).toMatchObject({ active: false, updatedBy: 'mcp' });
    expect(audit.at(-1)?.action).toBe('mcp:set_slide_active');
    expect(published).toHaveLength(0);
    const again = await call('set_slide_active', { id: slideRow.id, active: false, publish: true });
    expect(again.data.published).toBe(true);
    expect(published).toHaveLength(1);
  });

  it('publish_screens publishes and reports what was staged', async () => {
    const { data } = await call('publish_screens');
    expect(data.slideCount).toBe(1);
    expect(data.changesPublished).toHaveLength(1);
    expect(audit.at(-1)?.action).toBe('mcp:publish_screens');
  });

  it('get_screen_status reports counts by source, TVs and the template catalog', async () => {
    const { data } = await call('get_screen_status');
    expect(data.slides.bySource).toEqual({ chat: { active: 1, inactive: 0 }, admin: { active: 0, inactive: 1 } });
    expect(data.displays[0]).toMatchObject({ name: 'Lobby', status: 'online', working: true, playerErrorsLastHour: 0 });
    expect(data.screens.upToDate).toBe(false);
    expect(data.templates.find((t: { templateType: string }) => t.templateType === 'general').fields.headline).toMatch(/50 characters/);
  });

  it('read_email strips HTML and returns the parsed sections', async () => {
    process.env.ANTHROPIC_API_KEY = 'test';
    const { data } = await call('read_email', { source: '<html><body><h2>Fest</h2><p>' + 'Come to the fest on Saturday. '.repeat(5) + '</p></body></html>' });
    expect(data.sections).toBe(1);
    expect(data.items[0].heading).toBe('Fest');
    expect(data.words).toBeGreaterThan(10);
  });

  it('create_email_slides defaults to deactivate + publish and audits as mcp:create_email_slides', async () => {
    const { data } = await call('create_email_slides', { items: [{ heading: 'Fest', paragraphs: ['Come.'] }] });
    expect(data.created).toHaveLength(1);
    expect(data.deactivated).toBe(2);
    expect(data.published).toBe(true);
    expect(audit.at(-1)?.action).toBe('mcp:create_email_slides');
  });

  it('read_bulletin returns the parsed parish section', async () => {
    const { data } = await call('read_bulletin');
    expect(data.weekendLabel).toBe('Weekend of November 14 / 15');
    expect(data.candle.name).toBe('E');
  });

  it('update_parish_slides from the bulletin applies every part, explicit fields win, audits as mcp:update_parish_slides', async () => {
    const { data } = await call('update_parish_slides', { fromBulletin: true, candle: { name: 'Override' } });
    expect(data.applied.weekendRows).toHaveLength(1);
    expect(data.applied.associationNames).toEqual(['C', 'D']);
    expect(data.applied.candle).toEqual({ name: 'Override', inMemoryOf: true });
    expect(data.published).toBe(false);
    expect(audit.at(-1)?.action).toBe('mcp:update_parish_slides');
    const none = await call('update_parish_slides', {});
    expect(none.res.isError).toBe(true);
  });

  it('read_bulletin with announcements marks the ones already on the screens', async () => {
    process.env.ANTHROPIC_API_KEY = 'test';
    const { data } = await call('read_bulletin', { includeAnnouncements: true });
    expect(data.announcements).toHaveLength(3);
    expect(data.announcements[0].alreadyOnScreens.title).toBe('Breakfast With Santa');
    expect(data.announcements[1].alreadyOnScreens).toBeNull();
  });

  it('create_bulletin_slides skips duplicates and creates the rest in a Bulletin collection', async () => {
    const { data } = await call('create_bulletin_slides', {
      items: [{ heading: 'Breakfast with Santa', eventDate: '2026-12-05' }, { heading: 'Christmas Concert', eventDate: '2026-12-04' }],
      publish: false,
    });
    expect(data.skipped).toHaveLength(1);
    expect(data.created).toHaveLength(1);
    expect(audit.at(-1)?.action).toBe('mcp:create_bulletin_slides');
  });

  it('retire_past_slides reports and audits', async () => {
    const { data } = await call('retire_past_slides', { dryRun: true });
    expect(data.retired[0].title).toBe('Old');
    expect(data.dryRun).toBe(true);
  });

  it('sync_bulletin runs parish, retire, then proposes announcements and publishes once', async () => {
    process.env.ANTHROPIC_API_KEY = 'test';
    published.length = 0;
    const { data } = await call('sync_bulletin', {});
    expect(data.parish.applied.weekendLabel).toBe('Weekend of November 14 / 15');
    expect(data.retired).toHaveLength(1);
    expect(data.announcements).toHaveLength(2);
    expect(data.created).toBeNull();
    expect(data.published).toBe(true);
    expect(published).toHaveLength(1);
  });

  it('upsert_slides rejects an invalid payload at the schema', () => {
    const t = tools.get('upsert_slides')!;
    expect(() => t.config.inputSchema.parse({ source: 'chat', slides: [{ sourceId: '1', title: 't', content: {} }] })).toThrow();
  });
});
