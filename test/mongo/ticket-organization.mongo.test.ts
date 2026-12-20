/**
 * Ticket organization correction against a real, disposable MongoDB (see jest.mongo.config.js).
 * Synthetic data only. Mirrors the live case: a separate manual ticket #23 without a linked client,
 * organization «Мост» registered and active. Telegram transport is stubbed to prove the client gets nothing.
 */
import mongoose from 'mongoose';

const ADMIN = '8000001', SUPERVISOR = '8000002', AGENT = '8000003';
jest.mock('../../src/cache', () => {
  const config: Record<string, unknown> = {
    owner_id: 'it', bot_token: 'synthetic:not-a-token', language: { ticket: 'Ticket', closed: 'closed', ticketClosed: 'closed' },
    staffchat_id: '-100', staffchat_type: 'telegram', staff_roles: [
      { telegram_id: '8000001', role: 'admin', name: 'Admin' }, { telegram_id: '8000002', role: 'supervisor', name: 'Sup' },
      { telegram_id: '8000003', role: 'agent', name: 'Agent' }],
    ai_engineer_enabled: true, webhooks: [], categories: [], autoreply: [],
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

import * as db from '../../src/db';
import * as team from '../../src/team';
import * as ui from '../../src/ticket-ui';
import * as repoModule from '../../src/organization-repository';
import { createOrganizationModel } from '../../src/organization-model';
import { handleCallback as clCallback } from '../../src/ticket-client-binding';
import { changeTicketOrganization } from '../../src/ticket-organization';

const INSTANCE = 'support-it-org';
const MOST = '3f0e7c9a-1b2c-4d3e-8f4a-5b6c7d8e9f01', OTHER = '8a1d2e3f-4b5c-4d6e-9f70-8192a3b4c5d6';
const ARCHIVED = '5b2c3d4e-6f70-4a81-9b2c-3d4e5f607182';
const ref = (id: string, instance = INSTANCE) => ({ authority: 'support-bot', instance, id });
const compact = (id: string) => id.replace(/-/g, '');
let orgs: ReturnType<typeof createOrganizationModel>;
const answers: Array<{ text: string; rows: any[][] }> = [];

function org(id: string, name: string, status = 'active', instance = INSTANCE) {
  return { org_ref: ref(id, instance), owner_version: 1, status, display_name: name, service_contact: null,
    primary_engineer: null, backup_engineers: [], substitutes: [] };
}
const ctx = (actor: string, privateChat = true): any => ({
  from: { id: Number(actor) }, messenger: 'telegram', session: { admin: !privateChat },
  chat: { id: privateChat ? Number(actor) : -100, type: privateChat ? 'private' : 'supergroup' },
  callbackQuery: { data: '', message: { chat: { id: privateChat ? Number(actor) : -100 } } },
  answerCbQuery: jest.fn(async () => true),
});
async function seedManual23() {
  await db.Supportee.create({ ticketId: 23, userid: 'manual-23', messenger: 'manual', status: 'open', name: 'Ручная заявка',
    manual_source: 'phone', external_client: 'Звонок', created_by: ADMIN, assigned_to: null, linked_client_id: null } as any);
  await db.Supportee.create({ ticketId: 24, userid: 'client-24', messenger: 'telegram', status: 'open', name: 'Другая заявка' } as any);
  await db.ClientProfile.create({ userid: 'client-24', messenger: 'telegram', organization: 'Мост' } as any);
}
const ticket = async (id = 23) => (await db.Supportee.findOne({ ticketId: id }).lean()) as any;
const version = async (id = 23) => +new Date((await ticket(id)).updated_at);
async function tap(actor: string, data: string, privateChat = true) {
  const c = ctx(actor, privateChat); c.callbackQuery.data = data;
  await clCallback(c, data.split(':'));
  return c;
}

beforeAll(async () => {
  await db.connect();
  await team.initStaffCache();
  orgs = createOrganizationModel(db.Supportee);
  jest.spyOn(ui, 'answer').mockImplementation(async (_c: any, text: string, rows: any[][]) => { answers.push({ text, rows }); });
  jest.spyOn(ui, 'refreshStaffCard').mockResolvedValue(undefined);
});
afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
beforeEach(async () => {
  sent.length = 0; answers.length = 0;
  await Promise.all([db.Supportee.deleteMany({}), db.ClientProfile.deleteMany({}), orgs.collection.deleteMany({})]);
  await orgs.collection.insertMany([org(MOST, 'Мост'), org(OTHER, 'Сервис-Юг'), org(ARCHIVED, 'Архивная', 'archived')]);
  await seedManual23();
});

it('#23 add: admin picks registered active «Мост" in the private card; one atomic write with internal audit, nothing else changes', async () => {
  const before = await ticket(), profileBefore = await db.ClientProfile.findOne({ userid: 'client-24' }).lean();
  await tap(ADMIN, 'cl:ov:23');
  expect(answers[0].text).toContain('Текущая: не указана');
  expect(answers[0].rows[0][0]).toEqual({ text: '➕ Указать организацию', callback_data: 'cl:ol:23:0' });
  await tap(ADMIN, 'cl:ol:23:0');
  const list = answers[1].rows.flat().map((b: any) => b.text);
  expect(list).toEqual(expect.arrayContaining(['Мост', 'Сервис-Юг'])); expect(list).not.toContain('Архивная');
  const v = await version();
  const pick = answers[1].rows.flat().find((b: any) => b.text === 'Мост').callback_data;
  expect(pick).toBe(`cl:op:23:${v}:${compact(MOST)}`);
  expect(Buffer.byteLength(pick)).toBeLessThanOrEqual(64);
  await tap(ADMIN, pick);
  expect((await ticket()).organization_ref).toBeNull(); // confirmation screen only
  await tap(ADMIN, `cl:oo:23:${v}:${compact(MOST)}`);
  const after = await ticket();
  expect(after.organization_ref).toEqual(ref(MOST));
  expect(after.organization_owner_version).toBe(1);
  expect(after.organization_binding_version).toBe(1);
  expect(after.ai_epoch).toBe((before.ai_epoch ?? 0) + 1);
  expect(after.organization_audit).toHaveLength(1);
  expect(after.organization_audit[0]).toMatchObject({ action: 'added', actor: ADMIN, before: null,
    after: { org_ref: ref(MOST), name: 'Мост', owner_version: 1, binding_version: 1 } });
  for (const k of ['ticketId', 'userid', 'messenger', 'status', 'assigned_to', 'common_visible', 'routing', 'linked_client_id', 'declared_organization', 'created_by'])
    expect(after[k]).toEqual(before[k]);
  expect(await ticket(24)).toMatchObject({ organization_ref: null });
  expect(await db.ClientProfile.findOne({ userid: 'client-24' }).lean()).toEqual(profileBefore);
  expect(sent).toEqual([]); // no client (or any) Telegram message
  expect(answers.at(-1)!.text).toContain('«Мост»');
  const staff = await db.getTicketTimelinePage(23, 0, 50, true);
  expect(staff.some((e: any) => e.text === 'ticket.organization_changed' && e.metadata.to === 'Мост' && e.actor === ADMIN)).toBe(true);
  const client = await db.getTicketTimelinePage(23, 0, 50, false);
  expect(client.some((e: any) => e.text === 'ticket.organization_changed')).toBe(false);
});

it('change: an existing binding is corrected to another active organization with before/after audit', async () => {
  expect((await changeTicketOrganization(ADMIN, 23, await version(), MOST)).ok).toBe(true);
  const r = await changeTicketOrganization(ADMIN, 23, await version(), OTHER);
  expect(r).toMatchObject({ ok: true, before: 'Мост', after: 'Сервис-Юг' });
  const t = await ticket();
  expect(t.organization_ref).toEqual(ref(OTHER));
  expect(t.organization_binding_version).toBe(2);
  expect(t.organization_audit[1]).toMatchObject({ action: 'changed', actor: ADMIN,
    before: { org_ref: ref(MOST), name: 'Мост', binding_version: 1 }, after: { org_ref: ref(OTHER), binding_version: 2 } });
  expect(await changeTicketOrganization(ADMIN, 23, await version(), OTHER)).toEqual({ ok: false, reason: 'unchanged' });
});

it('no permission: supervisor and agent can view but not change; group buttons only redirect; nothing is written', async () => {
  const before = await ticket();
  await tap(SUPERVISOR, 'cl:ov:23');
  expect(answers[0].text).toContain('Изменять может только администратор');
  expect(answers[0].rows.flat().some((b: any) => b.callback_data?.startsWith('cl:ol:'))).toBe(false);
  for (const actor of [SUPERVISOR, AGENT]) {
    const c = await tap(actor, `cl:oo:23:${await version()}:${compact(MOST)}`);
    expect(c.answerCbQuery.mock.calls[0][1]).toBe(true);
    expect(await changeTicketOrganization(actor, 23, await version(), MOST)).toMatchObject({ ok: false });
  }
  expect(await changeTicketOrganization('9999999', 23, await version(), MOST)).toEqual({ ok: false, reason: 'forbidden' });
  // The shared staff chat never writes: it only offers continuation in the private chat.
  await tap(ADMIN, `cl:oo:23:${await version()}:${compact(MOST)}`, false);
  expect(sent).toHaveLength(1); expect(sent[0].to).toBe(ADMIN);
  expect(await ticket()).toEqual(before);
});

it('stale/replayed callbacks, archived, unknown and foreign targets are refused', async () => {
  const v = await version();
  expect(await changeTicketOrganization(ADMIN, 23, v - 1, MOST)).toEqual({ ok: false, reason: 'stale' });
  expect(await changeTicketOrganization(ADMIN, 23, v, ARCHIVED)).toEqual({ ok: false, reason: 'target_unavailable' });
  expect(await changeTicketOrganization(ADMIN, 23, v, '11111111-2222-4333-8444-555555555555')).toEqual({ ok: false, reason: 'target_unavailable' });
  expect((await changeTicketOrganization(ADMIN, 23, v, MOST)).ok).toBe(true);
  // Replay of the same confirmation button after success.
  const c = await tap(ADMIN, `cl:oo:23:${v}:${compact(OTHER)}`);
  expect(c.answerCbQuery.mock.calls[0][0]).toContain('устарела');
  expect((await ticket()).organization_ref).toEqual(ref(MOST));
  // A second authority instance makes the registry ambiguous: fail closed (no cross-tenant choice).
  await orgs.collection.insertOne(org('99999999-2222-4333-8444-555555555555', 'Чужая', 'active', 'other-instance'));
  expect(await changeTicketOrganization(ADMIN, 23, await version(), OTHER)).toEqual({ ok: false, reason: 'registry' });
  await orgs.collection.deleteOne({ 'org_ref.instance': 'other-instance' });
  // A ticket already bound to another instance is never re-bound from here.
  await db.Supportee.updateOne({ ticketId: 24 }, { $set: { organization_ref: ref(MOST, 'other-instance'), organization_owner_version: 1 } });
  expect(await changeTicketOrganization(ADMIN, 24, await version(24), OTHER)).toEqual({ ok: false, reason: 'foreign' });
});

it('race: two concurrent confirmations of the same version commit exactly once', async () => {
  const v = await version();
  const results = await Promise.all([changeTicketOrganization(ADMIN, 23, v, MOST), changeTicketOrganization(ADMIN, 23, v, OTHER)]);
  expect(results.filter(r => r.ok)).toHaveLength(1);
  const t = await ticket();
  expect(t.organization_audit).toHaveLength(1);
  expect(t.organization_binding_version).toBe(1);
});

it('tail operations: a concurrent AI epoch bump with unchanged updated_at defeats the write', async () => {
  const v = await version();
  await db.Supportee.collection.updateOne({ ticketId: 23 }, { $inc: { ai_epoch: 1 } }); // raw write, no timestamp
  // Simulate the read happening before the bump by restoring the original epoch view through a stale read.
  const original = db.getTicketById;
  const spy = jest.spyOn(db, 'getTicketById').mockImplementationOnce(async (id: number) => {
    const t: any = await original(id, null); t.ai_epoch = (t.ai_epoch ?? 0) - 1; return t;
  });
  expect(await changeTicketOrganization(ADMIN, 23, v, MOST)).toEqual({ ok: false, reason: 'concurrent' });
  spy.mockRestore();
  expect((await ticket()).organization_ref).toBeNull();
});

it('a target archived concurrently with the write is rolled back with an internal audit entry', async () => {
  const real = repoModule.createMongooseOrganizationRepository;
  const spy = jest.spyOn(repoModule, 'createMongooseOrganizationRepository').mockImplementation((o) => {
    const r = real(o); let reads = 0;
    return { ...r, async getOrganization(x) {
      if (x.id === MOST && ++reads === 2) await orgs.collection.updateOne({ 'org_ref.id': MOST }, { $set: { status: 'archived' }, $inc: { owner_version: 1 } });
      return r.getOrganization(x);
    } };
  });
  expect(await changeTicketOrganization(ADMIN, 23, await version(), MOST)).toEqual({ ok: false, reason: 'concurrent' });
  spy.mockRestore();
  const t = await ticket();
  expect(t.organization_ref).toBeNull();
  expect(t.organization_audit.map((a: any) => a.action)).toEqual(['added', 'reverted']);
});

it('race: any ticket write between the read and the CAS (e.g. a parallel card action) defeats a stale confirmation', async () => {
  const stale: any = await db.getTicketById(23, null);
  const v = +new Date(stale.updated_at);
  await new Promise(r => setTimeout(r, 5));
  await db.Supportee.updateOne({ ticketId: 23 }, { $set: { priority: 'high' } }); // bumps updated_at
  const spy = jest.spyOn(db, 'getTicketById').mockResolvedValueOnce(stale);
  expect(await changeTicketOrganization(ADMIN, 23, v, MOST)).toEqual({ ok: false, reason: 'concurrent' });
  spy.mockRestore();
  expect((await ticket()).organization_ref).toBeNull();
});
