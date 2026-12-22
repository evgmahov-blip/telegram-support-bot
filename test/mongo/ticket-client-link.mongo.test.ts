/**
 * Add / change / remove the client-profile link of ONE ticket against a real, disposable MongoDB.
 * Synthetic data only. Telegram transport is stubbed to prove nobody (in particular the client) gets a message.
 */
import mongoose from 'mongoose';

const ADMIN = '8100001', AGENT = '8100003', OTHER_AGENT = '8100004';
jest.mock('../../src/cache', () => {
  const config: Record<string, unknown> = {
    owner_id: 'itc', bot_token: 'synthetic:not-a-token', language: { ticket: 'Ticket', closed: 'closed', ticketClosed: 'closed' },
    staffchat_id: '-100', staffchat_type: 'telegram', staff_roles: [
      { telegram_id: '8100001', role: 'admin', name: 'Admin' },
      { telegram_id: '8100003', role: 'agent', name: 'Agent' }, { telegram_id: '8100004', role: 'agent', name: 'Agent2' }],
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

import * as db from '../../src/db';
import * as team from '../../src/team';
import * as ui from '../../src/ticket-ui';
import { handleCallback, changeTicketClient } from '../../src/ticket-client-binding';

const ORG_REF = { authority: 'support-bot', instance: 'support-it-org', id: '3f0e7c9a-1b2c-4d3e-8f4a-5b6c7d8e9f01' };
const answers: Array<{ text: string; rows: any[][] }> = [];
const profiles: Record<string, string> = {};
const ctx = (actor: string, privateChat = true): any => ({
  from: { id: Number(actor) }, messenger: 'telegram', session: { admin: !privateChat },
  chat: { id: privateChat ? Number(actor) : -100, type: privateChat ? 'private' : 'supergroup' },
  callbackQuery: { data: '', message: { chat: { id: privateChat ? Number(actor) : -100 } } },
  answerCbQuery: jest.fn(async () => true),
});
const ticket = async (id = 30) => (await db.Supportee.findOne({ ticketId: id }).lean()) as any;
const version = async (id = 30) => +new Date((await ticket(id)).updated_at);
async function tap(actor: string, data: string, privateChat = true) {
  const c = ctx(actor, privateChat); c.callbackQuery.data = data;
  await handleCallback(c, data.split(':'));
  return c;
}
const buttons = () => answers.at(-1)!.rows.flat();

beforeAll(async () => {
  await db.connect();
  await team.initStaffCache();
  jest.spyOn(ui, 'answer').mockImplementation(async (_c: any, text: string, rows: any[][]) => { answers.push({ text, rows }); });
  jest.spyOn(ui, 'refreshStaffCard').mockResolvedValue(undefined);
});
afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
beforeEach(async () => {
  sent.length = 0; answers.length = 0;
  await Promise.all([db.Supportee.deleteMany({}), db.ClientProfile.deleteMany({})]);
  // #30: the agent's ticket from client-30, already bound to a tenant OrgRef (must never change here).
  await db.Supportee.create({ ticketId: 30, userid: 'client-30', messenger: 'telegram', status: 'open', name: 'Клиент 30',
    assigned_to: AGENT, organization_ref: ORG_REF, organization_owner_version: 1, organization_binding_version: 1 } as any);
  await db.Supportee.create({ ticketId: 31, userid: 'client-31', messenger: 'telegram', status: 'open', name: 'B', assigned_to: AGENT } as any);
  await db.Supportee.create({ ticketId: 32, userid: 'client-32', messenger: 'telegram', status: 'closed', name: 'C', assigned_to: AGENT } as any);
  // A personal ticket of another agent: its profile is outside AGENT's scope.
  await db.Supportee.create({ ticketId: 33, userid: 'client-33', messenger: 'telegram', status: 'open', name: 'D', assigned_to: OTHER_AGENT } as any);
  for (const [u, org] of [['client-30', 'А'], ['client-31', 'Б'], ['client-32', 'В'], ['client-33', 'Чужой']]) {
    profiles[u] = String((await db.ClientProfile.create({ userid: u, messenger: 'telegram', organization: org } as any))._id);
  }
});

async function snapshot() {
  return { profiles: await db.ClientProfile.find({}).sort({ _id: 1 }).lean(),
    others: await db.Supportee.find({ ticketId: { $ne: 30 } }).sort({ ticketId: 1 }).lean() };
}
const untouched = ['ticketId', 'userid', 'messenger', 'status', 'assigned_to', 'common_visible', 'routing', 'organization_ref',
  'organization_owner_version', 'organization_binding_version', 'ai_epoch', 'created_by'];

it('add → change → remove through the private card; one atomic write each with prior/new audit; nothing else changes', async () => {
  const before = await ticket(), outside = await snapshot();
  // add
  await tap(AGENT, 'cl:list:30:0');
  const pick = buttons().find((b: any) => b.text.startsWith('Б '))!.callback_data;
  expect(pick).toBe(`cl:pick:30:${await version()}:${profiles['client-31']}`);
  expect(Buffer.byteLength(pick)).toBeLessThanOrEqual(64);
  expect(buttons().some((b: any) => String(b.text).startsWith('Чужой'))).toBe(false); // no directory widening
  await tap(AGENT, pick);
  expect((await ticket()).linked_client_id).toBeNull(); // confirmation screen only
  expect(answers.at(-1)!.text).toContain('без клиента → Б');
  await tap(AGENT, pick.replace('cl:pick', 'cl:ok'));
  let t = await ticket();
  expect(t.linked_client_id).toBe(profiles['client-31']);
  expect(t.client_link_audit.at(-1)).toMatchObject({ actor: AGENT, action: 'linked', from: null, to: profiles['client-31'] });
  // the card now offers the client screen with change/remove
  await tap(AGENT, 'cl:cv:30');
  expect(answers.at(-1)!.text).toContain('Б · telegram:client-31');
  expect(buttons().map((b: any) => b.text)).toEqual(expect.arrayContaining(['🔁 Заменить клиента', '✖️ Отвязать клиента']));
  // change: the current profile is not offered again
  await tap(AGENT, 'cl:list:30:0');
  expect(buttons().some((b: any) => String(b.text).startsWith('Б '))).toBe(false);
  const pickC = buttons().find((b: any) => String(b.text).startsWith('В '))!.callback_data;
  await tap(AGENT, pickC);
  expect(answers.at(-1)!.text).toContain('Б · telegram:client-31 → В · telegram:client-32');
  await tap(AGENT, pickC.replace('cl:pick', 'cl:ok'));
  t = await ticket();
  expect(t.linked_client_id).toBe(profiles['client-32']);
  expect(t.client_link_audit.at(-1)).toMatchObject({ actor: AGENT, action: 'changed', from: profiles['client-31'], to: profiles['client-32'] });
  // remove
  await tap(AGENT, `cl:rm:30:${await version()}`);
  expect((await ticket()).linked_client_id).toBe(profiles['client-32']);
  await tap(AGENT, `cl:rmok:30:${await version()}`);
  t = await ticket();
  expect(t.linked_client_id).toBeNull();
  expect(t.client_link_audit.map((a: any) => a.action)).toEqual(['linked', 'changed', 'unlinked']);
  expect(t.client_link_audit.at(-1)).toMatchObject({ from: profiles['client-32'], to: null });
  for (const k of untouched) expect(t[k]).toEqual(before[k]);
  expect(await snapshot()).toEqual(outside); // profiles and other tickets untouched
  expect(sent).toEqual([]);
  const staff = (await db.getTicketTimelinePage(30, 0, 50, true)).filter((e: any) => /^ticket\.client_/.test(e.text));
  expect(staff.map((e: any) => [e.text, e.metadata.from ?? null, e.metadata.to ?? null])).toEqual([
    ['ticket.client_linked', null, profiles['client-31']],
    ['ticket.client_changed', profiles['client-31'], profiles['client-32']],
    ['ticket.client_unlinked', profiles['client-32'], null]]);
  expect((await db.getTicketTimelinePage(30, 0, 50, false)).some((e: any) => /^ticket\.client_/.test(e.text))).toBe(false);
});

it('legacy audit rows without action/from remain «linked» in history', async () => {
  await db.Supportee.collection.updateOne({ ticketId: 30 }, { $set: { linked_client_id: profiles['client-31'],
    client_link_audit: [{ actor: AGENT, at: new Date(), to: profiles['client-31'] }] } });
  const ev = (await db.getTicketTimelinePage(30, 0, 50, true)).find((e: any) => /^ticket\.client_/.test(e.text));
  expect(ev).toMatchObject({ text: 'ticket.client_linked', metadata: { client_id: profiles['client-31'] } });
});

it('no rights: a non-owner agent sees no edit buttons and cannot write; inaccessible target refused; group chat only redirects', async () => {
  await db.Supportee.updateOne({ ticketId: 30 }, { $set: { linked_client_id: profiles['client-31'] } });
  // OTHER_AGENT cannot even see #30 (personal ticket of AGENT).
  const c = await tap(OTHER_AGENT, 'cl:cv:30');
  expect(c.answerCbQuery).toHaveBeenCalledWith('Заявка недоступна.', true);
  expect(await changeTicketClient(OTHER_AGENT, 30, await version(), null)).toEqual({ ok: false, reason: 'forbidden' });
  // Share #30: visible to OTHER_AGENT now, but still not manageable.
  await db.Supportee.updateOne({ ticketId: 30 }, { $set: { assigned_to: null, common_visible: false } });
  await tap(OTHER_AGENT, 'cl:cv:30');
  expect(answers.at(-1)!.text).toContain('Изменять связь может');
  expect(buttons().some((b: any) => /^cl:(list|rm)/.test(b.callback_data || ''))).toBe(false);
  const denied = await tap(OTHER_AGENT, `cl:rmok:30:${await version()}`);
  expect(denied.answerCbQuery).toHaveBeenCalledWith('Нет прав на изменение связи с клиентом.', true);
  await db.Supportee.updateOne({ ticketId: 30 }, { $set: { assigned_to: AGENT } });
  // Owner cannot link a profile outside own scope, even with a crafted callback.
  expect(await changeTicketClient(AGENT, 30, await version(), profiles['client-33'])).toEqual({ ok: false, reason: 'target' });
  const crafted = await tap(AGENT, `cl:ok:30:${await version()}:${profiles['client-33']}`);
  expect(crafted.answerCbQuery).toHaveBeenCalledWith('Клиент недоступен.', true);
  // Shared chat: no write, only a private continuation for the actor.
  const before = await ticket();
  await tap(AGENT, `cl:rmok:30:${await version()}`, false);
  expect(sent).toHaveLength(1); expect(sent[0].to).toBe(AGENT);
  expect(await ticket()).toEqual(before);
  expect((await ticket()).linked_client_id).toBe(profiles['client-31']);
});

it('stale and replayed buttons are refused', async () => {
  const v = await version();
  expect(await changeTicketClient(AGENT, 30, v - 1, profiles['client-31'])).toEqual({ ok: false, reason: 'stale' });
  await tap(AGENT, `cl:ok:30:${v}:${profiles['client-31']}`);
  expect((await ticket()).linked_client_id).toBe(profiles['client-31']);
  // Replay of the same «add» and a stale «change» from the old list.
  const replay = await tap(AGENT, `cl:ok:30:${v}:${profiles['client-31']}`);
  expect(replay.answerCbQuery.mock.calls[0][0]).toContain('устарела');
  await tap(AGENT, `cl:ok:30:${v}:${profiles['client-32']}`);
  // A remove button rendered before the change no longer applies.
  await tap(AGENT, `cl:rmok:30:${v}`);
  expect((await ticket()).linked_client_id).toBe(profiles['client-31']);
  expect(await changeTicketClient(AGENT, 30, await version(), profiles['client-31'])).toEqual({ ok: false, reason: 'unchanged' });
  expect((await ticket()).client_link_audit).toHaveLength(1);
  // An admin keeps the existing authority: may change any ticket's link with own-scope target.
  expect((await changeTicketClient(ADMIN, 30, await version(), null)).ok).toBe(true);
});

it('race: concurrent change and remove of the same version commit exactly once', async () => {
  await changeTicketClient(AGENT, 30, await version(), profiles['client-31']);
  const v = await version();
  const results = await Promise.all([changeTicketClient(AGENT, 30, v, profiles['client-32']), changeTicketClient(AGENT, 30, v, null)]);
  expect(results.filter(r => r.ok)).toHaveLength(1);
  expect(results.filter(r => !r.ok)).toEqual([{ ok: false, reason: 'concurrent' }]);
  expect((await ticket()).client_link_audit).toHaveLength(2);
});

it('race: an owner change between the read and the CAS (updated_at unchanged) defeats the write', async () => {
  const stale: any = await db.getTicketById(30, null);
  await db.Supportee.collection.updateOne({ ticketId: 30 }, { $set: { assigned_to: OTHER_AGENT } }); // raw, no timestamp bump
  const spy = jest.spyOn(db, 'getTicketById').mockResolvedValueOnce(stale);
  expect(await changeTicketClient(AGENT, 30, +new Date(stale.updated_at), profiles['client-31'])).toEqual({ ok: false, reason: 'concurrent' });
  spy.mockRestore();
  expect((await ticket()).linked_client_id).toBeNull();
});

it('race: any other ticket write between the read and the CAS (e.g. a parallel card action) defeats a stale confirmation', async () => {
  const stale: any = await db.getTicketById(30, null);
  await new Promise(r => setTimeout(r, 5));
  await db.Supportee.updateOne({ ticketId: 30 }, { $set: { priority: 'high' } }); // bumps updated_at
  const spy = jest.spyOn(db, 'getTicketById').mockResolvedValueOnce(stale);
  expect(await changeTicketClient(AGENT, 30, +new Date(stale.updated_at), profiles['client-31'])).toEqual({ ok: false, reason: 'concurrent' });
  spy.mockRestore();
  expect((await ticket()).linked_client_id).toBeNull();
});
