/**
 * PR93 PL09 Windows asset link: host primitive (link/unlink) and opt-in GET /context exposure.
 * Offline and synthetic: in-memory ticket with a Mongo-like CAS evaluator, mocked RBAC and Inventory. No DB or network.
 */
const mockState: { ticket: any; writes: number } = { ticket: null, writes: 0 };
const mockRoles: Record<string, string> = { '7001': 'agent', '7002': 'agent', '7009': 'admin' };

function mockPath(doc: any, path: string) { return path.split('.').reduce((v, k) => (v == null ? undefined : v[k]), doc); }
function mockExpr(doc: any, e: any): any {
  if (typeof e === 'string' && e.startsWith('$')) return mockPath(doc, e.slice(1));
  if (!e || typeof e !== 'object') return e;
  if (e.$and) return e.$and.every((x: any) => mockExpr(doc, x));
  if (e.$eq) return mockExpr(doc, e.$eq[0]) === mockExpr(doc, e.$eq[1]);
  if (e.$ifNull) { const v = mockExpr(doc, e.$ifNull[0]); return v == null ? e.$ifNull[1] : v; }
  throw new Error('unsupported expr');
}
function mockMatch(doc: any, filter: Record<string, any>) {
  return Object.entries(filter).every(([k, want]) => {
    if (k === '$expr') return mockExpr(doc, want);
    const v = mockPath(doc, k);
    // structuredClone may produce Dates of another realm: compare by tag and time.
    const isDate = (x: unknown) => Object.prototype.toString.call(x) === '[object Date]';
    if (isDate(want)) return isDate(v) && +v === +want;
    if (want && typeof want === 'object' && '$ne' in want) return v !== want.$ne;
    return (v ?? null) === want;
  });
}

jest.mock('../src/db', () => ({
  getTicketById: jest.fn(async () => (mockState.ticket ? structuredClone(mockState.ticket) : null)),
  getTicketTimelinePage: jest.fn(async () => []), getTicketResolution: jest.fn(async () => null),
  Supportee: { findOneAndUpdate: jest.fn(async (filter: any, update: any) => {
    const t = mockState.ticket;
    if (!t || !mockMatch(t, filter)) return null;
    Object.assign(t, update.$set);
    for (const [k, v] of Object.entries(update.$push || {})) (t[k] ||= []).push(v);
    t.updated_at = new Date(t.updated_at.getTime() + 1); mockState.writes++;
    return structuredClone(t);
  }) },
}));
jest.mock('../src/team', () => ({
  getStaffRole: (id: string) => mockRoles[id] ?? null,
  canPerformAction: (id: string) => !!mockRoles[id],
  canManageTicket: (id: string, owner: string | null) => mockRoles[id] === 'admin' || (mockRoles[id] === 'agent' && owner === id),
}));
jest.mock('../src/ticket-visibility', () => ({ canViewTicket: (id: string) => !!mockRoles[id], freshTicket: jest.fn() }));
jest.mock('../src/board-api', () => ({
  boardRequest: jest.fn(), colleagues: () => [],
  ticketVersion: (t: any) => [+new Date(t.updated_at), t.routing?.version ?? '-', t.status, t.assigned_to || ''].join('.'),
}));
jest.mock('../src/ai-engineer-store', () => ({
  EngineerStore: jest.fn(() => ({ read: async () => ({ ai_engineer: null }) })),
  captureTicketContext: jest.fn(), engineerRequestArchived: jest.fn(), readEngineerRevision: jest.fn(),
}));
jest.mock('../src/ai-engineer-bridge', () => ({ engineerPolicy: () => ({ enabled: false, scope: 'x', staff: [] }) }));
jest.mock('../src/ticket-ui', () => ({ refreshStaffCard: jest.fn() }));
jest.mock('../src/middleware', () => ({ reply: jest.fn(), sendMessage: jest.fn() }));

import { AinokTicketOperation, createAinokTicketRouter } from '../src/ainok-ticket-gateway';
import { INVENTORY_VERIFIER_INTERFACE, windowsLinkRequestError } from '../src/ainok-windows-link';
import * as gatewayDb from '../src/db';
const express = require('express');

const INSTANCE = 'support-1', ORG = '3f0e7c9a-1b2c-4d3e-8f4a-5b6c7d8e9f01', OTHER = '9a0e7c9a-1b2c-4d3e-8f4a-5b6c7d8e9f02';
const orgRef = (id = ORG) => ({ authority: 'support-bot', instance: INSTANCE, id });
const A1 = '901', I1 = '22222222-2222-4222-8222-222222222222';
const A2 = '9007199254740993', I2 = 'node-ABC:os_43.2';
const principals = { 'ainok2:alice': '7001', 'ainok2:bob': '7002', 'ainok2:ghost': '7999', 'ainok2:carol': '7009' };
let decision: any; let inventoryOrg: Record<string, string>; let inventoryCalls: number;
/** Every (request, context) pair the Inventory verifier received, in call order. */
let inventorySeen: Array<{ request: any; context: any; frozen: boolean }>;
/** A scoped verifier: declares the interface and takes (request, context). */
const scoped = (fn: (q: any, ctx: any) => Promise<unknown>) => ({ interface_version: INVENTORY_VERIFIER_INTERFACE,
  verify: async (q: any, ctx: any) => { inventorySeen.push({ request: q, context: ctx, frozen: Object.isFrozen(ctx) }); return fn(q, ctx); } });

beforeEach(() => {
  mockState.writes = 0; inventoryCalls = 0; inventorySeen = [];
  mockState.ticket = { ticketId: 42, status: 'open', assigned_to: '7001', common_visible: false, ai_epoch: 3,
    organization_ref: orgRef(), organization_binding_version: 2, routing: { team_id: null, version: 5 },
    updated_at: new Date(1_700_000_000_000) };
  decision = { allowed: true, principal_enabled: true, rbac_enabled: true, org_refs: [orgRef()], scope_version: 's1' };
  inventoryOrg = { [`${A1}/${I1}`]: ORG, [`${A2}/${I2}`]: ORG };
  jest.spyOn(AinokTicketOperation, 'find').mockReturnValue({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) } as any);
});

function router(windowsLink: any = { inventory: scoped(async (r: any) => {
  inventoryCalls++;
  const owner = inventoryOrg[`${r.asset_id}/${r.installation_id}`];
  if (!owner) throw new Error('not found');
  return { org_ref: orgRef(owner), asset_id: r.asset_id, installation_id: r.installation_id };
}) }, reader = 'ainok2:alice') {
  return createAinokTicketRouter({ sourceInstance: INSTANCE, staffPrincipals: principals,
    workloadVerifier: { verify: async () => ({ principal_ref: reader }) } as any,
    centralAuthorizer: { authorize: async () => decision }, ...(windowsLink === null ? {} : { windowsLink }) });
}
const version = () => { const t = mockState.ticket; return [+t.updated_at, t.routing?.version ?? '-', t.status, t.assigned_to || ''].join('.'); };
const req = (patch: Record<string, unknown> = {}) => ({ op: 'link', org_id: ORG, version: version(),
  expected_link_revision: mockState.ticket.windows_link_revision ?? 0, org_binding_version: 2, ai_epoch: 3,
  asset_id: A1, installation_id: I1, symptom: 'printing', ...patch });
const unlinkReq = (patch: Record<string, unknown> = {}) => {
  const { asset_id: _a, installation_id: _i, symptom: _s, ...rest } = req({ op: 'unlink', ...patch }) as any; return rest;
};

async function getContext(r: any) {
  const request = Object.create(express.request, { method: { value: 'GET' }, headers: { value: {} },
    url: { value: `/internal/v1/organizations/${ORG}/tickets/42/context`, writable: true }, query: { value: {} } });
  return await new Promise<{ status: number; body: any }>((resolve) => {
    const res: any = { statusCode: 200, setHeader() {}, getHeader() {}, status(s: number) { this.statusCode = s; return this; },
      json(b: any) { resolve({ status: this.statusCode, body: b }); } };
    r.handle(request, res, () => resolve({ status: 404, body: null }));
  });
}

describe('request boundary', () => {
  test('accepts exact link and unlink bodies', () => {
    expect(windowsLinkRequestError(req())).toBeNull();
    expect(windowsLinkRequestError(unlinkReq())).toBeNull();
  });
  test.each([
    ['unknown symptom', { symptom: 'gpu' }, 'symptom'], ['raw text asset', { asset_id: 'PC-ACCOUNTING-01' }, 'asset_id'],
    ['invalid installation', { installation_id: 'a/b' }, 'installation_id'], ['negative epoch', { ai_epoch: -1 }, 'ai_epoch'],
    ['float binding', { org_binding_version: 1.5 }, 'org_binding_version'], ['note smuggling', { staff_note: 'x' }, 'staff_note'],
    ['tags smuggling', { tags: [A1] }, 'tags'], ['rights from input', { permission: 'tickets.ai_handoff.write' }, 'permission'],
    ['bad op', { op: 'relink' }, 'op'],
  ])('rejects %s', (_n, patch, field) => { expect(windowsLinkRequestError(req(patch))).toBe(field); });
  test('unlink carries no asset fields', () => { expect(windowsLinkRequestError({ ...unlinkReq(), asset_id: A1 })).toBe('asset_id'); });
});

describe('host primitive: success', () => {
  test('link, relink, unlink and A-B-A relink keep a monotonic revision and a local audit', async () => {
    const link = router().windowsTicketLink;
    expect(await link('ainok2:alice', 42, req())).toEqual({ status: 200,
      json: { schema_version: 1, op: 'link', ticket_id: 42, link_revision: 1, linked: true } });
    const staleA = req({ expected_link_revision: 0 });
    expect((await link('ainok2:alice', 42, req({ asset_id: A2, installation_id: I2 }))).json.link_revision).toBe(2);
    expect((await link('ainok2:alice', 42, unlinkReq())).json).toMatchObject({ op: 'unlink', link_revision: 3, linked: false });
    expect(mockState.ticket.windows_link).toBeNull();
    // A stale request prepared for the first A never matches after A-B-A.
    expect((await link('ainok2:alice', 42, staleA)).json.error).toBe('ticket_changed');
    expect((await link('ainok2:alice', 42, req())).json.link_revision).toBe(4);
    expect(mockState.ticket.windows_link).toMatchObject({ asset_id: A1, installation_id: I1, symptom: 'printing', link_revision: 4,
      org_binding_version: 2, ai_epoch: 3, org_id: ORG, owner: '7001', linked_by: '7001' });
    expect(mockState.ticket.windows_link_audit.map((e: any) => e.action)).toEqual(['linked', 'changed', 'unlinked', 'linked']);
    // Nothing else of the ticket changed.
    expect([mockState.ticket.status, mockState.ticket.assigned_to, mockState.ticket.ai_epoch, mockState.ticket.organization_binding_version])
      .toEqual(['open', '7001', 3, 2]);
  });
});

describe('host primitive: denials (no write)', () => {
  const cases: Array<[string, () => void, string, unknown?]> = [
    ['central RBAC denies', () => { decision.allowed = false; }, 'forbidden'],
    ['RBAC for another organization', () => { decision.org_refs = [orgRef(OTHER)]; }, 'forbidden'],
    ['unmapped principal', () => {}, 'forbidden', 'ainok2:mallory'],
    ['principal not in staff registry', () => {}, 'forbidden', 'ainok2:ghost'],
    ['not the manager', () => {}, 'forbidden', 'ainok2:bob'],
    ['closed ticket', () => { mockState.ticket.status = 'closed'; }, 'forbidden'],
    ['unassigned ticket', () => { mockState.ticket.assigned_to = null; }, 'forbidden'],
    ['ticket of another organization', () => { mockState.ticket.organization_ref = orgRef(OTHER); }, 'not found'],
    ['missing ticket', () => { mockState.ticket = null; }, 'not found'],
    ['asset of another organization', () => { inventoryOrg[`${A1}/${I1}`] = OTHER; }, 'asset_unavailable'],
    ['unknown asset', () => { inventoryOrg = {}; }, 'asset_unavailable'],
  ];
  test.each(cases)('%s', async (_n, arrange, error, principal = 'ainok2:alice') => {
    const body = mockState.ticket ? req() : { ...req(), version: 'v' };
    arrange();
    const r = await router().windowsTicketLink(principal, 42, body);
    expect(r.json.error).toBe(error);
    expect(mockState.writes).toBe(0);
    // Inventory is reached only after authorize() admitted the principal, and then only on its behalf.
    if (error !== 'asset_unavailable') expect(inventorySeen).toEqual([]);
    for (const s of inventorySeen) expect(s.context).toEqual({ principal_ref: 'ainok2:alice', operation: 'link' });
  });

  test.each([
    ['ticket version', { version: '1.5.open.7001' }], ['ai_epoch', { ai_epoch: 4 }], ['org binding version', { org_binding_version: 1 }],
    ['link revision', { expected_link_revision: 1 }],
  ])('stale %s', async (_n, patch) => {
    expect((await router().windowsTicketLink('ainok2:alice', 42, req(patch))).json.error).toBe('ticket_changed');
    expect(mockState.writes).toBe(0);
  });

  test('ticket changes while Inventory answers: CAS rechecked, nothing written', async () => {
    const r = router({ inventory: scoped(async (q: any) => {
      mockState.ticket.routing.version = 6;
      return { org_ref: orgRef(), asset_id: q.asset_id, installation_id: q.installation_id };
    }) });
    expect((await r.windowsTicketLink('ainok2:alice', 42, req())).json.error).toBe('ticket_changed');
    expect(mockState.writes).toBe(0);
  });

  test('central RBAC revoked while Inventory answers: recheck denies, nothing written', async () => {
    const r = router({ inventory: scoped(async (q: any) => {
      decision.allowed = false;
      return { org_ref: orgRef(), asset_id: q.asset_id, installation_id: q.installation_id };
    }) });
    expect((await r.windowsTicketLink('ainok2:alice', 42, req())).json.error).toBe('forbidden');
    expect(mockState.writes).toBe(0);
  });

  test('malformed Inventory answer fails closed', async () => {
    const r = router({ inventory: scoped(async (q: any) => ({ org_ref: orgRef(), asset_id: q.asset_id, installation_id: q.installation_id, ok: true })) });
    expect((await r.windowsTicketLink('ainok2:alice', 42, req())).json.error).toBe('asset_unavailable');
  });

  test('unlink without link and unchanged relink are refused', async () => {
    const link = router().windowsTicketLink;
    expect((await link('ainok2:alice', 42, unlinkReq())).json.error).toBe('not_linked');
    await link('ainok2:alice', 42, req());
    expect((await link('ainok2:alice', 42, req())).json.error).toBe('unchanged');
    expect(mockState.writes).toBe(1);
  });

  test('disabled without a trusted binding; malformed binding refused', async () => {
    expect((await router(null).windowsTicketLink('ainok2:alice', 42, req())).json.error).toBe('feature_disabled');
    expect(() => router({ inventory: {} })).toThrow('invalid windows link binding');
    expect(() => router({ inventory: scoped(async () => null), exposeInContext: 'yes' })).toThrow('invalid windows link binding');
  });

  test('database failure is reported as unavailable, never as success', async () => {
    (gatewayDb.Supportee.findOneAndUpdate as jest.Mock).mockRejectedValueOnce(new Error('boom'));
    expect(await router().windowsTicketLink('ainok2:alice', 42, req())).toEqual({ status: 503,
      json: { schema_version: 1, error: 'source unavailable' } });
  });
});

describe('GET /context exposure', () => {
  const linked = async (cfg?: any) => { const r = router(cfg); await r.windowsTicketLink('ainok2:alice', 42, req()); return r; };
  const expose = { exposeInContext: true, inventory: scoped(async (q: any) => {
    inventoryCalls++;
    const owner = inventoryOrg[`${q.asset_id}/${q.installation_id}`];
    if (!owner) throw new Error('nf');
    return { org_ref: orgRef(owner), asset_id: q.asset_id, installation_id: q.installation_id };
  }) };

  test('off by default: response has no windows_link key', async () => {
    const r = await linked();
    const { status, body } = await getContext(r);
    expect(status).toBe(200);
    expect(body).not.toHaveProperty('windows_link');
  });
  test('opt-in: exact PR93 fields for the same staff and organization', async () => {
    const r = await linked(expose);
    const { body } = await getContext(r);
    expect(body.windows_link).toEqual({ asset_id: A1, installation_id: I1, symptom: 'printing', link_revision: 1,
      org_binding_version: 2, ai_epoch: 3 });
  });
  test.each([
    ['unlinked', async (r: any) => { await r.windowsTicketLink('ainok2:alice', 42, unlinkReq()); }],
    ['closed', async () => { mockState.ticket.status = 'closed'; }],
    ['ai_epoch moved', async () => { mockState.ticket.ai_epoch = 4; }],
    ['organization rebound', async () => { mockState.ticket.organization_binding_version = 3; }],
    ['owner changed', async () => { mockState.ticket.assigned_to = '7009'; }],
    ['routing changed', async () => { mockState.ticket.routing.version = 9; }],
    ['Inventory no longer confirms', async () => { inventoryOrg = {}; }],
    ['Inventory moved asset to another org', async () => { inventoryOrg[`${A1}/${I1}`] = OTHER; }],
  ])('omitted when %s', async (_n, change) => {
    const r = await linked(expose);
    await change(r);
    const { status, body } = await getContext(r);
    expect(status).toBe(200);
    expect(body).not.toHaveProperty('windows_link');
  });
  test.each([['agent who cannot manage', 'ainok2:bob'], ['admin who can manage but did not link', 'ainok2:carol']])(
    'omitted for another authorized staff member: %s', async (_n, principal) => {
    const r = await linked(expose);
    const other = createAinokTicketRouter({ sourceInstance: INSTANCE, staffPrincipals: principals, windowsLink: expose,
      workloadVerifier: { verify: async () => ({ principal_ref: principal }) } as any, centralAuthorizer: { authorize: async () => decision } });
    const seen = (await getContext(other)).body;
    expect(seen.ticket.ticket_id).toBe(42);
    expect(seen).not.toHaveProperty('windows_link');
    expect((await getContext(r)).body).toHaveProperty('windows_link');
  });
  test('central RBAC denies the read: 403 and Inventory is never asked', async () => {
    const r = await linked(expose);
    inventorySeen = []; decision.allowed = false;
    const { status, body } = await getContext(r);
    expect([status, body]).toEqual([403, { schema_version: 1, error: 'forbidden' }]);
    expect(inventorySeen).toEqual([]);
  });
});

describe('scoped Inventory interface: authorized principal and operation, separate from the #74 request', () => {
  const answer = async (q: any) => ({ org_ref: orgRef(), asset_id: q.asset_id, installation_id: q.installation_id });

  test('link path: exact #74 request plus {principal_ref, operation: link} from authorize()', async () => {
    expect((await router().windowsTicketLink('ainok2:alice', 42, req())).status).toBe(200);
    expect(inventorySeen).toEqual([{ request: { org_ref: orgRef(), asset_id: A1, installation_id: I1 },
      context: { principal_ref: 'ainok2:alice', operation: 'link' }, frozen: true }]);
  });

  test('read path: exact #74 request plus {principal_ref, operation: read} of the signed reader', async () => {
    const r = router({ exposeInContext: true, inventory: scoped(answer) }, 'ainok2:carol');
    await router({ inventory: scoped(answer) }).windowsTicketLink('ainok2:alice', 42, req());
    inventorySeen = [];
    // carol (admin) may manage but did not link: no Inventory read on her behalf at all.
    expect((await getContext(r)).body).not.toHaveProperty('windows_link');
    expect(inventorySeen).toEqual([]);
    const mine = router({ exposeInContext: true, inventory: scoped(answer) });
    expect((await getContext(mine)).body).toHaveProperty('windows_link');
    expect(inventorySeen).toEqual([{ request: { org_ref: orgRef(), asset_id: A1, installation_id: I1 },
      context: { principal_ref: 'ainok2:alice', operation: 'read' }, frozen: true }]);
  });

  test('the verifier must declare the scoped interface: legacy and stale bindings are refused', () => {
    const legacy = { verify: async (q: any) => answer(q) };
    const cases: unknown[] = [
      { inventory: legacy },                                                                  // earlier unscoped verifier
      { inventory: { ...legacy, interface_version: 'pl09.inventory_verifier.v0' } },        // unknown/old interface
      { inventory: { interface_version: INVENTORY_VERIFIER_INTERFACE, verify: async (q: any) => answer(q) } }, // ignores context
      { inventory: { interface_version: INVENTORY_VERIFIER_INTERFACE, verify: async (...a: any[]) => answer(a[0]) } },
      { inventory: scoped(answer), principal_ref: 'ainok2:alice' },                          // principal never from config
      { inventory: scoped(answer), operation: 'link' },
      { inventory: scoped(answer), legacyVerifier: true },                                    // any stale key
      'enabled', [{ inventory: scoped(answer) }],
    ];
    for (const c of cases) expect(() => router(c)).toThrow('invalid windows link binding');
    expect(inventorySeen).toEqual([]);
  });

  test('the binding is copied at construction: swapping verify later is not picked up', async () => {
    const binding: any = { inventory: scoped(answer) };
    const r = router(binding);
    binding.inventory.verify = async () => { throw new Error('stale verifier'); };
    binding.inventory = { verify: async () => { throw new Error('must not be called'); } };
    expect((await r.windowsTicketLink('ainok2:alice', 42, req())).status).toBe(200);
    expect(inventorySeen).toHaveLength(1);
  });

  test('the request body cannot carry a principal, operation, project or Telegram ID', () => {
    for (const k of ['principal_ref', 'operation', 'project_id', 'telegram_id']) {
      expect(windowsLinkRequestError({ ...req(), [k]: 'ainok2:carol' })).toBe(k);
    }
  });

  test('a verifier error or a refusal for this principal fails closed', async () => {
    const refuse = router({ inventory: scoped(async (q: any, ctx: any) => (ctx.principal_ref === 'ainok2:alice' ? null : answer(q))) });
    expect((await refuse.windowsTicketLink('ainok2:alice', 42, req())).json.error).toBe('asset_unavailable');
    const broken = router({ inventory: scoped(async () => { throw new Error('inventory down'); }) });
    expect((await broken.windowsTicketLink('ainok2:alice', 42, req())).json.error).toBe('asset_unavailable');
    expect(mockState.writes).toBe(0);
  });
});
