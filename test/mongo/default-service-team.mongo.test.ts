/**
 * Opt-in default service team (routing.default_service_team_id) against a real, disposable MongoDB.
 * Synthetic data only: two queues «МОСТ» / «ТИГР» with no tenant OrgRef. Transport is stubbed.
 */
import mongoose from 'mongoose';

const ADMIN = '8200001', MOST_AGENT = '8200003', TIGR_AGENT = '8200004';
jest.mock('../../src/cache', () => {
  const config: Record<string, unknown> = {
    owner_id: 'itc', bot_token: 'synthetic:not-a-token', language: { ticket: 'Ticket', closed: 'closed', ticketClosed: 'closed' },
    staffchat_id: '-100', staffchat_type: 'telegram', staff_roles: [
      { telegram_id: '8200001', role: 'admin', name: 'Admin' },
      { telegram_id: '8200003', role: 'agent', name: 'Most' }, { telegram_id: '8200004', role: 'agent', name: 'Tigr' }],
    webhooks: [], categories: [], autoreply: [],
  };
  return { __esModule: true, default: { config, staffMembers: new Map(), staffNameOverrides: new Map(),
    ticketIDs: {}, ticketStatus: {}, ticketSent: {}, userId: {} } };
});
const sent: Array<{ to: string; text: string }> = [];
jest.mock('../../src/middleware', () => {
  const actual = jest.requireActual('../../src/middleware');
  const stub: Record<string, unknown> = {};
  for (const k of Object.keys(actual)) stub[k] = typeof actual[k] === 'function' ? jest.fn(async () => null) : actual[k];
  stub.sendMessage = jest.fn(async (to: string, _m: string, text: string) => { sent.push({ to: String(to), text }); return '1'; });
  return stub;
});

import cache from '../../src/cache';
import * as db from '../../src/db';
import * as team from '../../src/team';
import * as ui from '../../src/ticket-ui';
import * as routing from '../../src/ticket-routing';
import { quickWork } from '../../src/engineer-work';

const TENANT_REF = { authority: 'support-bot', instance: 'support-it-org', id: '3f0e7c9a-1b2c-4d3e-8f4a-5b6c7d8e9f01' };
// A verified service contact of ТИГР selects that queue only (service_org_ref), never a ticket OrgRef.
const TIGR_SERVICE_REF = { authority: 'support-bot', instance: 'support-it-org', id: '4a1b2c3d-1b2c-4d3e-8f4a-5b6c7d8e9f02' };
const teams = (tigrOrgs: unknown[] = []) => [
  { id: 'most', name: 'МОСТ', members: [MOST_AGENT], organizations: [] },
  { id: 'tigr', name: 'ТИГР', members: [TIGR_AGENT], organizations: tigrOrgs },
];
const setDefault = (id: string | null) => {
  (cache.config as any).routing = { acceptance_minutes: 10, reminder_before_minutes: null, ...(id === null ? {} : { default_service_team_id: id }) };
};
const ticket = async (id: number) => (await db.Supportee.findOne({ ticketId: id }).lean()) as any;
async function incoming(userid: string, declared: string | null) {
  const plan = await routing.planNewTicketRouting(userid, 'telegram', declared);
  return { plan, id: await db.addNewTicket(userid, null, 'telegram', declared, plan) };
}

beforeAll(async () => {
  await db.connect();
  await team.initStaffCache();
  jest.spyOn(ui, 'refreshStaffCard').mockResolvedValue(undefined);
});
afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
beforeEach(async () => {
  sent.length = 0;
  (cache.config as any).service_teams = teams();
  setDefault('most');
  await Promise.all([db.Supportee.deleteMany({}), db.ClientProfile.deleteMany({})]);
});

describe('default service team is only a fallback for new tickets', () => {
  it('disabled setting keeps the previous common queue; enabled puts an unrouted new ticket into МОСТ', async () => {
    setDefault(null);
    const off = await incoming('c-off', 'ООО Ромашка');
    expect(off.plan.routing).toMatchObject({ state: 'common' });
    expect(off.plan.routing.team_id).toBeUndefined();
    setDefault('most');
    const on = await incoming('c-on', 'ООО Ромашка');
    const row = await ticket(on.id);
    expect(row.routing).toMatchObject({ state: 'common', team_id: 'most', version: 1 });
    expect(row.routing.audit[0]).toMatchObject({ reason: 'default_service_team', to: 'most' });
    expect(row.declared_organization).toBe('ООО Ромашка');
    // No tenant boundary or ACL is issued by the default.
    expect(row.organization_ref ?? null).toBeNull();
    expect(row.organization_binding_version ?? null).toBeNull();
  });

  it('a known verified route wins over the default', async () => {
    (cache.config as any).service_teams = teams([TIGR_SERVICE_REF]);
    await db.ClientProfile.create({ userid: 'c-known', messenger: 'telegram', organization: 'Тигр-клиент', service_org_ref: TIGR_SERVICE_REF } as any);
    const known = await incoming('c-known', 'Тигр-клиент');
    expect((await ticket(known.id)).routing).toMatchObject({ team_id: 'tigr' });
    expect(known.plan.routing.audit[0].reason).toBe('verified_service_contact');
    expect((await ticket(known.id)).organization_ref ?? null).toBeNull();
  });

  it('a broken default never loses a ticket: unknown id, no active engineer or unsupported transport → common queue', async () => {
    setDefault('nope');
    expect((await incoming('c-bad', null)).plan.routing.team_id).toBeUndefined();
    setDefault('most');
    (cache.config as any).service_teams = [{ id: 'most', name: 'МОСТ', members: ['8299999'], organizations: [] }, teams()[1]];
    const noEngineer = await incoming('c-empty', null);
    expect(await ticket(noEngineer.id)).toMatchObject({ status: 'open', routing: { state: 'common' } });
    expect((await ticket(noEngineer.id)).routing.team_id).toBeUndefined();
    (cache.config as any).service_teams = teams();
    expect(routing.defaultServiceTeamRouting('web')).toBeNull();
  });

  it('existing tickets are never re-routed by the setting', async () => {
    await db.Supportee.create({ ticketId: 900, userid: 'old', messenger: 'telegram', status: 'open', assigned_to: TIGR_AGENT } as any);
    await incoming('c-new', null);
    expect((await ticket(900)).routing ?? null).toBeNull();
    expect((await ticket(900)).assigned_to).toBe(TIGR_AGENT);
  });
});

describe('manual tickets', () => {
  it('an unowned manual ticket gets the default team; a manually chosen owner stays the route', async () => {
    const queued = await quickWork(MOST_AGENT, 'req-new', { text: 'Не печатает принтер', mode: 'new' });
    expect(await ticket(queued.id)).toMatchObject({ messenger: 'manual', assigned_to: null, routing: { team_id: 'most', state: 'common' } });
    expect(queued.message).toBe('В очереди команды «МОСТ».');
    expect(sent.some(m => m.to === MOST_AGENT && m.text.includes('В очередь команды поступила заявка'))).toBe(true);
    expect(sent.some(m => m.to === '-100')).toBe(false);

    const mine = await quickWork(MOST_AGENT, 'req-mine', { text: 'Сделаю сам', mode: 'mine' });
    expect(await ticket(mine.id)).toMatchObject({ assigned_to: MOST_AGENT, routing: null });

    setDefault(null);
    const plain = await quickWork(MOST_AGENT, 'req-off', { text: 'Без команды', mode: 'new' });
    expect(await ticket(plain.id)).toMatchObject({ assigned_to: null, routing: null });
    expect(plain.message).toBe('В очереди.');
  });
});

describe('explicit transfer МОСТ → ТИГР', () => {
  it('changes only the visible service team and keeps linked_client_id and the tenant OrgRef', async () => {
    const { id } = await incoming('c-move', null);
    const client = String((await db.ClientProfile.create({ userid: 'c-move', messenger: 'telegram', organization: 'X' } as any))._id);
    await db.Supportee.updateOne({ ticketId: id }, { $set: { linked_client_id: client, organization_ref: TENANT_REF,
      organization_owner_version: 1, organization_binding_version: 1 } });
    const before = await ticket(id);
    expect(await ui.cardText(before, ADMIN)).toContain('Обслуживающая команда: МОСТ');

    const moved = await routing.moveToTeam(before, ADMIN, 'tigr');
    expect(moved).not.toBeNull();
    const after = await ticket(id);
    expect(after.routing).toMatchObject({ team_id: 'tigr', state: 'common', version: before.routing.version + 1 });
    expect(after.routing.audit.at(-1)).toMatchObject({ type: 'ticket.routing_transferred', reason: 'team_transfer', from: 'most', to: 'tigr', actor: ADMIN });
    expect(after.linked_client_id).toBe(client);
    expect(after.organization_ref).toEqual(TENANT_REF);
    expect(after.organization_binding_version).toBe(1);
    expect(after.status).toBe(before.status);
    const card = await ui.cardText(after, ADMIN);
    expect(card).toContain('Обслуживающая команда: ТИГР');
    expect(card).not.toContain('МОСТ');
  });
});
