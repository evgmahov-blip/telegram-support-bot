/**
 * Canary v2 AI handoff started from Telegram: the actor is the Telegram-verified sender (ctx.from.id) of the staff
 * callback, mapped through the gateway's own staffPrincipals; central RBAC, staff registry, exact org and visibility
 * are re-checked by the gateway, which then runs its ordinary ai_handoff effect and ledger. Real disposable MongoDB.
 */
import { randomUUID } from 'crypto';
import path from 'path';
import mongoose from 'mongoose';

const STAFF = { alice: '7000001', carol: '7000003', sam: '7000005' };
jest.mock('../../src/cache', () => {
  const config: Record<string, unknown> = {
    owner_id: 'it', bot_token: 'synthetic:not-a-token', language: { ticket: 'Ticket', closed: 'closed', ticketClosed: 'closed' },
    staffchat_id: '-100', staffchat_type: 'telegram', staff_roles: [
      { telegram_id: '7000001', role: 'agent', name: 'Alice' }, { telegram_id: '7000003', role: 'supervisor', name: 'Carol' },
      { telegram_id: '7000005', role: 'admin', name: 'Sam' },
    ],
    ai_engineer_enabled: true, ai_engineer_scope: 'it-support-scope', webhooks: [], categories: [], autoreply: [],
    api_enabled: true, api_token: 'synthetic-events-token', api_host: '127.0.0.1', api_port: 0,
  };
  return { __esModule: true, default: { config, staffMembers: new Map(), staffNameOverrides: new Map(),
    ticketIDs: {}, ticketStatus: {}, ticketSent: {}, userId: {} } };
});
const sent: Array<{ to: string; text: string }> = [];
const panels: any[] = [];
const panelTexts: string[] = [];
jest.mock('../../src/middleware', () => {
  const actual = jest.requireActual('../../src/middleware');
  const stub: Record<string, unknown> = {};
  for (const k of Object.keys(actual)) stub[k] = typeof actual[k] === 'function' ? jest.fn(async () => null) : actual[k];
  stub.sendMessage = jest.fn(async (to: string, _m: string, text: string) => { sent.push({ to: String(to), text }); return null; });
  stub.reply = async (_ctx: unknown, text: string, extra: any) => { panels.push(extra); panelTexts.push(text); return null; };   // staff panels only
  return stub;
});

import cache from '../../src/cache';
import * as db from '../../src/db';
import * as team from '../../src/team';
import * as ai from '../../src/ai-engineer';
import { mountOrganizationRuntime } from '../../src/organization-runtime';
import { executeBridge, bridgeDependencies, engineerPolicy } from '../../src/ai-engineer-bridge';
import { initializeEngineerIndexes, EngineerStore, readEngineerRevision } from '../../src/ai-engineer-store';
import { AinokTicketOperation, telegramVersionTag } from '../../src/ainok-ticket-gateway';
import { ticketVersion } from '../../src/board-api';
import * as engineerUI from '../../src/ai-engineer-ui';
import * as ticketUi from '../../src/ticket-ui';

const INSTANCE = 'support-it-1', SCOPE = 'it-support-scope';
const ORG_A = '3f0e7c9a-1b2c-4d3e-8f4a-5b6c7d8e9f01', ORG_B = '8a1d2e3f-4b5c-4d6e-9f70-8192a3b4c5d6';
const orgRef = (id: string) => ({ authority: 'support-bot', instance: INSTANCE, id });
// sam: admin, org A owner. carol: bot supervisor, central member of org B only. alice: agent in org A.
const membership: Record<string, string[]> = { 'ainok2:sam': [ORG_A], 'ainok2:carol': [ORG_B], 'ainok2:alice': [ORG_A] };
const authorizerCalls: Array<{ principal_ref: string; permission: string; org?: string }> = [];
(globalThis as any).__ainokTestBinding = {
  sourceInstance: INSTANCE, audience: 'support-owner', keys: { 'owner-v1': 'o'.repeat(48) }, allowedKeyIds: ['owner-v1'],
  cursorSecret: 'c'.repeat(48),
  staffWorkload: { audience: 'ainok2-tickets', keys: { k1: 'k'.repeat(48) }, allowedKeyIds: ['k1'] },
  staffPrincipals: { 'ainok2:sam': STAFF.sam, 'ainok2:carol': STAFF.carol, 'ainok2:alice': STAFF.alice },
  staffAiBindings: { [ORG_A]: [{ binding_id: 'synthetic-host', binding_version: 1 }], [ORG_B]: [{ binding_id: 'synthetic-host', binding_version: 1 }] },
  async consumeNonce() { return true; },
  centralAuthorizer: { async authorize(input: { principal_ref: string; permission: string; requested_org?: { id: string } }) {
    authorizerCalls.push({ principal_ref: input.principal_ref, permission: input.permission, org: input.requested_org?.id });
    const orgs = membership[input.principal_ref] || [];
    return { allowed: !!input.requested_org && orgs.includes(input.requested_org.id), principal_enabled: true, rbac_enabled: true,
      org_refs: orgs.map(orgRef), scope_version: 'v1' };
  } },
};
const config = cache.config as any;
config.organization_private_runtime_module = path.resolve(__dirname, 'fixtures/private-binding.cjs');

async function manualTicket(org: string) {   // like #23: manual, no client, no owner, exact org
  const ticketId = await db.getNextTicketId();
  await db.Supportee.create({ ticketId, userid: `MANUAL:${ticketId}`, messenger: 'manual', status: 'open', name: 'Manual',
    assigned_to: null, organization_ref: orgRef(org), organization_owner_version: 1 } as any);
  await db.persistTicketMessage(ticketId, 'user', `MANUAL:${ticketId}`, 'Printer offline. token: s3cr3t-value');
  return ticketId;
}
function admit(ticketId: number, requestedBy: string, patch: Record<string, unknown> = {}) {
  config.ai_engineer_mode = undefined; config.ai_engineer_canary_admission = undefined;
  const base = engineerPolicy(), now = Date.now();
  const admission = { schema: ai.CANARY_SCHEMA, deployment_scope: SCOPE, ticket_id: ticketId, request_id: randomUUID(), revision: 1,
    expected_owner: null, ticket_epoch: 0, requested_by: requestedBy, binding_id: 'synthetic-host', binding_version: 1,
    profile_id: ai.PROFILE, base_policy_digest: ai.basePolicyDigest(base), issued_at: now - 1000, expires_at: now + 3_000_000, ...patch };
  Object.assign(config, { ai_engineer_mode: 'canary', ai_engineer_canary_admission: admission });
  expect(engineerPolicy().canary).toEqual({ admission, error: null });
  return admission;
}
async function publishCatalog() {
  const now = Date.now();
  await executeBridge('publish-catalog', { deployment_scope: SCOPE, version: now, generated_at: now, expires_at: now + 240_000,
    entries: [{ binding_id: 'synthetic-host', binding_version: 1, display_label: 'Synthetic host', profile_id: ai.PROFILE }] },
  bridgeDependencies());
}
const tagOf = async (id: number, window: Pick<ai.CanaryAdmission, 'request_id' | 'issued_at' | 'expires_at'> | null | undefined
  = engineerPolicy().canary?.admission) => {
  if (!window) throw Error('test expected an admission');
  return telegramVersionTag(ticketVersion((await db.getTicketById(id, null))!), window);
};
const handoff = (tg: string, id: number, tag: string) => (engineerUI as any).__testHandoff(tg, id, tag);
const job = async (id: number) => (await db.Supportee.findOne({ ticketId: id }).lean() as any).ai_engineer;

let handoffFn: any;
beforeAll(async () => {
  await db.connect();
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  await initializeEngineerIndexes();
  await team.initStaffCache();
  const spy = jest.spyOn(engineerUI, 'setTelegramHandoff');
  const express = require('express');
  mountOrganizationRuntime(express(), config.organization_private_runtime_module, db.Supportee);
  handoffFn = spy.mock.calls.at(-1)![0];
  spy.mockRestore();
  engineerUI.setTelegramHandoff(handoffFn);
  (engineerUI as any).__testHandoff = handoffFn;
  await publishCatalog();
});
afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
beforeEach(() => { sent.length = 0; authorizerCalls.length = 0; });

describe('Telegram-authenticated canary v2 handoff', () => {
  test('wiring: the entry exists only with the mounted staff gateway', () => {
    expect(typeof handoffFn).toBe('function');
  });

  test('wrong user: unmapped, not the admitted actor, or carrying someone else\'s id never acts; no task, no ledger', async () => {
    const id = await manualTicket(ORG_A); admit(id, STAFF.sam); const tag = await tagOf(id);
    await expect(handoff('7999999', id, tag)).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    await expect(handoff(STAFF.alice, id, tag)).rejects.toMatchObject({ code: 'forbidden' });   // mapped, org A, not admitted
    expect(authorizerCalls).toEqual([]);                                                         // refused before RBAC
    expect(await job(id)).toBeFalsy();
    expect(await AinokTicketOperation.countDocuments({ ticket_id: id })).toBe(0);
  });

  test('wrong org: central RBAC for the ticket\'s own OrgRef decides, even for an admitted bot supervisor', async () => {
    const id = await manualTicket(ORG_A); admit(id, STAFF.carol); const tag = await tagOf(id);
    await expect(handoff(STAFF.carol, id, tag)).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    expect(authorizerCalls).toEqual([{ principal_ref: 'ainok2:carol', permission: 'tickets.ai_handoff.write', org: ORG_A }]);
    expect(await job(id)).toBeFalsy();
  });

  test('only the exact admitted ticket, only inside the window, only in canary mode', async () => {
    const id = await manualTicket(ORG_A), other = await manualTicket(ORG_A);
    admit(id, STAFF.sam);
    await expect(handoff(STAFF.sam, other, await tagOf(other))).rejects.toMatchObject({ code: 'forbidden' });
    admit(id, STAFF.sam, { issued_at: Date.now() - 3_000_000, expires_at: Date.now() - 1000 });
    await expect(handoff(STAFF.sam, id, await tagOf(id))).rejects.toMatchObject({ code: 'canary_expired' });
    const disabledTag = await tagOf(id);
    config.ai_engineer_mode = undefined; config.ai_engineer_canary_admission = undefined;
    await expect(handoff(STAFF.sam, id, disabledTag)).rejects.toMatchObject({ code: 'forbidden' });
    expect(await job(id)).toBeFalsy(); expect(await job(other)).toBeFalsy();
  });

  test('stale: a button shown before the ticket changed is refused; nothing is written', async () => {
    const id = await manualTicket(ORG_A); admit(id, STAFF.sam);
    const tag = await tagOf(id);
    await db.Supportee.updateOne({ ticketId: id }, { $set: { updated_at: new Date(Date.now() + 5000) } });
    await expect(handoff(STAFF.sam, id, tag)).rejects.toThrow('Заявка изменилась');
    await expect(handoff(STAFF.sam, id, '0'.repeat(32))).rejects.toThrow('Заявка изменилась');
    expect(await job(id)).toBeFalsy();
    expect(await AinokTicketOperation.countDocuments({ ticket_id: id })).toBe(0);
  });

  test('exactly one v2 draft task via the Telegram button; double press and replay never create a second', async () => {
    const id = await manualTicket(ORG_A); const admission = admit(id, STAFF.sam);
    const answers: Array<[string | undefined, boolean | undefined]> = [];
    const ctx = (from: string, data: string) => ({ from: { id: Number(from) }, session: { admin: true }, chat: { id: Number(from), type: 'private' },
      callbackQuery: { data, message: { chat: { id: Number(from) }, message_id: 1 } }, messenger: 'telegram',
      answerCbQuery: async (t?: string, alert?: boolean) => { answers.push([t, alert]); } }) as any;
    // Another admin pressing the shown button acts as themselves (ctx.from), not as the admitted owner: refused.
    const tag = await tagOf(id);
    await engineerUI.handleTelegramHandoffCallback(ctx(STAFF.alice, ''), ['av', 'go', String(id), tag]);
    expect(answers.pop()![1]).toBe(true); expect(await job(id)).toBeFalsy();
    // The admitted admin: confirm twice concurrently, then once more.
    await Promise.all([1, 2].map(() => engineerUI.handleTelegramHandoffCallback(ctx(STAFF.sam, ''), ['av', 'go', String(id), tag])));
    const r3 = await handoff(STAFF.sam, id, tag);
    const stored = await job(id);
    expect([stored.request_id, stored.revision, stored.requested_by, stored.state]).toEqual([admission.request_id, 1, STAFF.sam, 'summarizing']);
    expect(stored.org_ref).toEqual(orgRef(ORG_A));
    expect(stored.input).toEqual({ goal: expect.any(String), history: '', feedback: '' });
    expect(stored.ticket_context).toMatchObject({ schema: 'support-ticket-context-v1', infrastructure_checked: false,
      last_client_message: { text: 'Printer offline. [CREDENTIAL REDACTED]' } });
    expect(r3.status).toBe(200); expect(r3.json.replayed).toBe(true);
    expect(r3.json.ai_engineer.request_id).toBe(admission.request_id);
    expect(r3.json.ai_engineer.execution_allowed).toBe(false);
    // One ledger record under the mapped principal, visible to the Workspace context read of that principal.
    const ops = await AinokTicketOperation.find({ ticket_id: id }).lean();
    expect(ops.map((o) => [o.principal_ref, o.op, o.state, o.receipt_key])).toEqual([['ainok2:sam', 'ai_handoff', 'done', admission.request_id]]);
    // v2 only: v1 never sees it; the v2 summarizer claims exactly this request.
    const d = bridgeDependencies();
    expect(await executeBridge('claim-summarizer', { deployment_scope: SCOPE, protocol: 'support-conclusion-v1', claim_id: randomUUID() }, d))
      .toMatchObject({ status: 'idle' });
    const sum = await executeBridge('claim-summarizer', { deployment_scope: SCOPE, protocol: 'support-conclusion-v2', claim_id: randomUUID() }, d) as any;
    expect([sum.status, sum.task.ticket_id, sum.task.request_id, sum.execution_allowed]).toEqual(['claimed', id, admission.request_id, false]);
    expect(JSON.stringify(sum)).not.toMatch(/s3cr3t/);
    // Nothing reached any client; the card no longer offers the button.
    expect(sent.filter((m) => !m.to.startsWith('-100'))).toEqual([]);
    expect(engineerUI.telegramHandoffOffered((await db.getTicketById(id, null))!)).toBe(false);
  });

  // Real Telegram entry (ticket-ui.handleCallback): private chat of the sender, or the staff group card.
  const press = async (from: string, data: string, group = false) => {
    const answers: Array<[string | undefined, boolean | undefined]> = [];
    const chat = group ? -100 : Number(from);
    await ticketUi.handleCallback({ from: { id: Number(from) }, session: { admin: true }, chat: { id: chat, type: group ? 'supergroup' : 'private' },
      callbackQuery: { data, message: { chat: { id: chat }, message_id: 1 } }, messenger: 'telegram', updateType: 'callback_query',
      answerCbQuery: async (t?: string, alert?: boolean) => { answers.push([t, alert]); } } as any);
    return answers;
  };
  const shownGo = (id: number) => {
    const rows = panels.at(-1)?.reply_markup?.inline_keyboard || [];
    return rows.flat().map((b: any) => b.callback_data).find((d: string) => d.startsWith(`av:go:${id}:`)) as string;
  };

  test('cross-admission: a button of an earlier admission never starts or replays a newer one, same ticket state', async () => {
    const id = await manualTicket(ORG_A);
    admit(id, STAFF.sam);
    await press(STAFF.sam, `av:ask:${id}`);
    const oldGo = shownGo(id);
    expect(oldGo).toMatch(/^av:go:\d+:[0-9a-f]{32}$/);
    const b = admit(id, STAFF.sam);                           // new admission, ticket unchanged
    expect(await press(STAFF.sam, oldGo)).toEqual([[expect.any(String), true]]);
    expect(await job(id)).toBeFalsy();
    expect(await AinokTicketOperation.countDocuments({ ticket_id: id })).toBe(0);
    // Group card: av:* is refused outside the private chat; v1 start is refused for the v2-owned admitted ticket.
    await press(STAFF.sam, `av:ask:${id}`);
    let newGo = shownGo(id);
    expect(newGo).not.toBe(oldGo);
    expect((await press(STAFF.sam, newGo, true))[0]).toEqual(['Доступно только в личном чате сотрудника с ботом.', true]);
    await db.Supportee.updateOne({ ticketId: id }, { $set: { staff_card_chat_id: '-100', staff_card_message_id: 1, staff_card_thread_id: null } });
    expect(await press(STAFF.sam, `ae:start:${id}`, true))
      .toEqual([['В пробном режиме эта заявка передаётся ИИ только кнопкой v2 в личном чате с ботом.', true]]);
    await press(STAFF.sam, `av:ask:${id}`);
    const fresh = shownGo(id);                                // card write moved the version; same admission stamp
    expect(fresh.split(':')[3].slice(0, 16)).toBe(newGo.split(':')[3].slice(0, 16)); newGo = fresh;
    expect(await job(id)).toBeFalsy();
    // The current admission's button: exactly one v2 task under request B; the old button still never replays.
    expect(await press(STAFF.sam, newGo)).toEqual([[undefined, undefined]]);
    expect(await press(STAFF.sam, oldGo)).toEqual([[expect.any(String), true]]);
    expect(await press(STAFF.sam, newGo)).toEqual([[undefined, undefined]]);
    const stored = await job(id);
    expect([stored.request_id, stored.revision, stored.requested_by]).toEqual([b.request_id, 1, STAFF.sam]);
    expect(stored.ticket_context).toBeTruthy();
    const ops = await AinokTicketOperation.find({ ticket_id: id }).lean();
    expect(ops.map((o) => [o.principal_ref, o.state, o.receipt_key])).toEqual([['ainok2:sam', 'done', b.request_id]]);
    const t = (await db.Supportee.findOne({ ticketId: id }).lean()) as any;
    expect([t.assigned_to, t.organization_ref]).toEqual([null, orgRef(ORG_A)]);
    expect(sent.filter((m) => !m.to.startsWith('-100'))).toEqual([]);
  });

  // Synthetic: a window expired unused and was disabled (no task, no ledger, no inference). The owner later approves a
  // renewed window for the SAME logical request (same request_id), ticket unchanged: only a fresh confirmation acts.
  test('renewed window, same request id, unchanged ticket: old prompt never acts; fresh confirmation exactly once', async () => {
    const id = await manualTicket(ORG_A);
    const w1 = admit(id, STAFF.sam, { expires_at: Date.now() + 1500 });
    await press(STAFF.sam, `av:ask:${id}`);
    const oldGo = shownGo(id);
    expect(oldGo).toMatch(/^av:go:\d+:[0-9a-f]{32}$/);
    const versionBefore = ticketVersion((await db.getTicketById(id, null))!);
    await new Promise((r) => setTimeout(r, Math.max(0, w1.expires_at - Date.now() + 50)));   // expires unused
    expect(await press(STAFF.sam, oldGo)).toEqual([['Окно проверки завершено.', true]]);
    config.ai_engineer_mode = undefined; config.ai_engineer_canary_admission = undefined;     // disabled
    expect(engineerUI.telegramHandoffOffered((await db.getTicketById(id, null))!)).toBe(false);
    expect(await job(id)).toBeFalsy();
    expect(await AinokTicketOperation.countDocuments({ ticket_id: id })).toBe(0);

    // Renewed window: identical admission except issued_at/expires_at; request_id reused, ticket state unchanged.
    const now = Date.now();
    const w2 = admit(id, STAFF.sam, { request_id: w1.request_id, issued_at: now - 1000, expires_at: now + 3_000_000 });
    expect(w2.request_id).toBe(w1.request_id);
    expect([w2.issued_at, w2.expires_at]).not.toEqual([w1.issued_at, w1.expires_at]);
    expect(ticketVersion((await db.getTicketById(id, null))!)).toBe(versionBefore);
    expect(engineerUI.telegramHandoffOffered((await db.getTicketById(id, null))!)).toBe(true);
    // The earlier window's prompt (and its tag computed for the current ticket version) cannot initiate work.
    expect(await press(STAFF.sam, oldGo)).toEqual([[expect.any(String), true]]);
    await expect(handoff(STAFF.sam, id, oldGo.split(':')[3])).rejects.toThrow('Заявка изменилась');
    await expect(handoff(STAFF.sam, id, await tagOf(id, w1))).rejects.toThrow('Заявка изменилась');
    expect(await job(id)).toBeFalsy();
    expect(await AinokTicketOperation.countDocuments({ ticket_id: id })).toBe(0);
    expect(authorizerCalls).toEqual([]);                                                       // refused before RBAC

    // Fresh confirmation in the current window: different button, same callback format and size.
    await press(STAFF.sam, `av:ask:${id}`);
    const go = shownGo(id);
    expect(go).toMatch(/^av:go:\d+:[0-9a-f]{32}$/);
    expect(go.length).toBe(oldGo.length);
    expect(go).not.toBe(oldGo);
    expect(go.split(':')[3].slice(0, 16)).not.toBe(oldGo.split(':')[3].slice(0, 16));
    // Exactly one task: double press, repeated press, direct replay; the old prompt still never replays it.
    await Promise.all([1, 2].map(() => press(STAFF.sam, go)));
    expect(await press(STAFF.sam, go)).toEqual([[undefined, undefined]]);
    const r = await handoff(STAFF.sam, id, go.split(':')[3]);
    expect([r.status, r.json.replayed, r.json.ai_engineer.request_id]).toEqual([200, true, w1.request_id]);
    expect(await press(STAFF.sam, oldGo)).toEqual([[expect.any(String), true]]);
    await expect(handoff(STAFF.sam, id, oldGo.split(':')[3])).rejects.toThrow('Заявка изменилась');
    const stored = await job(id);
    expect([stored.request_id, stored.revision, stored.requested_by, stored.execution_allowed])
      .toEqual([w1.request_id, 1, STAFF.sam, false]);
    // Idempotency ledger stays keyed on the request id only: one record, same receipt across windows.
    const ops = await AinokTicketOperation.find({ ticket_id: id }).lean();
    expect(ops.map((o) => [o.principal_ref, o.op, o.state, o.receipt_key])).toEqual([['ainok2:sam', 'ai_handoff', 'done', w1.request_id]]);
    const t = (await db.Supportee.findOne({ ticketId: id }).lean()) as any;
    expect([t.assigned_to, t.organization_ref, t.linked_client_id ?? null, t.external_contact ?? null])
      .toEqual([null, orgRef(ORG_A), null, null]);
    expect(engineerUI.telegramHandoffOffered(t)).toBe(false);
    expect(sent.filter((m) => !m.to.startsWith('-100'))).toEqual([]);
  });

  test('linked client / external contact / deliverable recipient: the gateway fails closed before RBAC, even after the button', async () => {
    const linked = await manualTicket(ORG_A); admit(linked, STAFF.sam);
    await press(STAFF.sam, `av:ask:${linked}`);
    const go = shownGo(linked);
    await db.Supportee.updateOne({ ticketId: linked }, { $set: { linked_client_id: 'client-1' } });   // same ticket version tag
    await expect(handoff(STAFF.sam, linked, go.split(':')[3])).rejects.toMatchObject({ code: 'canary_ticket_ineligible', status: 409 });
    expect(await press(STAFF.sam, go)).toEqual([[expect.any(String), true]]);
    const cases: Array<Record<string, unknown>> = [
      { external_contact: '+7 900 000-00-00' }, { external_contact: '' }, { linked_client_id: '' },
      { messenger: 'telegram', userid: '5550001' }, { userid: '5550001' }, { messenger: 'web' },
    ];
    for (const patch of cases) {
      const id = await manualTicket(ORG_A);
      await db.Supportee.updateOne({ ticketId: id }, { $set: patch });
      admit(id, STAFF.sam);
      await expect(handoff(STAFF.sam, id, await tagOf(id))).rejects.toMatchObject({ code: 'canary_ticket_ineligible' });
      expect(await job(id)).toBeFalsy();
    }
    expect(authorizerCalls).toEqual([]);
    expect(await job(linked)).toBeFalsy();
    expect(await AinokTicketOperation.countDocuments({ ticket_id: linked })).toBe(0);
    expect(sent).toEqual([]);
  });

  // Synthetic: first v2 admitted, then canary disabled (authority_changed -> stale), expired. The owner then makes a
  // NEW explicit revision-2 admission with a distinct request id and confirms again. Revision 1 stays spent.
  async function staleFirstV2() {
    const id = await manualTicket(ORG_A);
    const a1 = admit(id, STAFF.sam, { expires_at: Date.now() + 1500 });
    await press(STAFF.sam, `av:ask:${id}`);
    const oldGo = shownGo(id);
    expect(await press(STAFF.sam, oldGo)).toEqual([[undefined, undefined]]);
    await new EngineerStore(engineerPolicy).claimSummarizer(id, a1.request_id, randomUUID(), 'a'.repeat(64));
    await db.Supportee.updateOne({ ticketId: id }, { $inc: { ai_epoch: 1 } });
    config.ai_engineer_mode = undefined; config.ai_engineer_canary_admission = undefined;   // canary disabled
    const store = new EngineerStore(engineerPolicy);
    await store.repair(id); await store.repair(id);                                           // stale, drained, archived
    const expires = (await job(id)).expires_at;
    await new Promise((r) => setTimeout(r, Math.max(0, expires - Date.now() + 50)));
    const first = await job(id);
    expect([first.revision, first.state, first.failure_code, first.request_id, first.projection_pending, first.continuation])
      .toEqual([1, 'stale', 'authority_changed', a1.request_id, null, null]);
    expect(first.expires_at).toBeLessThan(Date.now());
    return { id, a1, oldGo, first };
  }

  test('revision 2: explicit new admission + new confirmation on the same synthetic ticket; exactly one new task', async () => {
    const { id, a1, oldGo, first } = await staleFirstV2();
    const opsBefore = await AinokTicketOperation.countDocuments({ ticket_id: id });
    const unused = admit(id, STAFF.sam, { ticket_epoch: 1, revision: 2 });
    await press(STAFF.sam, `av:ask:${id}`);
    const unusedGo = shownGo(id);
    expect(unusedGo).toMatch(/^av:go:\d+:[0-9a-f]{32}$/);
    // Keep ticket and logical request stable. A change of expiry alone needs a fresh confirmation.
    const a2 = admit(id, STAFF.sam, { ...unused, expires_at: unused.expires_at - 1000 });
    expect(a2.request_id).not.toBe(a1.request_id);
    expect(a2.request_id).toBe(unused.request_id);
    expect(await press(STAFF.sam, unusedGo)).toEqual([[expect.any(String), true]]);
    expect((await job(id)).request_id).toBe(a1.request_id);
    expect(await AinokTicketOperation.countDocuments({ ticket_id: id })).toBe(opsBefore);
    // The first admission's button never starts revision 2 (admission stamp), even now.
    expect(await press(STAFF.sam, oldGo)).toEqual([[expect.any(String), true]]);
    expect((await job(id)).request_id).toBe(a1.request_id);
    // Another mapped user cannot act on the owner's admission.
    await expect(handoff(STAFF.alice, id, await tagOf(id))).rejects.toMatchObject({ code: 'forbidden' });
    expect(engineerUI.telegramHandoffOffered((await db.getTicketById(id, null))!)).toBe(true);
    await press(STAFF.sam, `av:ask:${id}`);
    const go = shownGo(id);
    // Double press + replay: one revision-2 task, same task id, revision 1 archived unchanged.
    await Promise.all([1, 2].map(() => press(STAFF.sam, go)));
    const r = await handoff(STAFF.sam, id, go.split(':')[3]);
    expect([r.status, r.json.replayed]).toEqual([200, true]);
    const second = await job(id);
    expect([second.revision, second.request_id, second.task_id, second.requested_by, !!second.ticket_context, second.execution_allowed])
      .toEqual([2, a2.request_id, first.task_id, STAFF.sam, true, false]);
    const archived = await readEngineerRevision(SCOPE, id, first.task_id, 1);
    expect([archived!.request_id, archived!.state, archived!.failure_code]).toEqual([a1.request_id, 'stale', 'authority_changed']);
    const ops = await AinokTicketOperation.find({ ticket_id: id, receipt_key: a2.request_id }).lean();
    expect(ops.map((o) => [o.principal_ref, o.op, o.state])).toEqual([['ainok2:sam', 'ai_handoff', 'done']]);
    expect(await AinokTicketOperation.countDocuments({ ticket_id: id })).toBe(opsBefore + 1);
    // No further revision: the card no longer offers it; a revision-3 admission is refused by the gateway.
    expect(engineerUI.telegramHandoffOffered((await db.getTicketById(id, null))!)).toBe(false);
    admit(id, STAFF.sam, { ticket_epoch: 1, revision: 3 });
    await expect(handoff(STAFF.sam, id, await tagOf(id))).rejects.toMatchObject({ code: 'canary_revision_ineligible' });
    expect((await job(id)).request_id).toBe(a2.request_id);
    const t = (await db.Supportee.findOne({ ticketId: id }).lean()) as any;
    expect([t.assigned_to, t.linked_client_id ?? null, t.external_contact ?? null]).toEqual([null, null, null]);
    expect(sent.filter((m) => !m.to.startsWith('-100'))).toEqual([]);
  });

  test('revision 2 fails closed: reused request id, draft, linked client, v1 start; nothing new is created', async () => {
    const { id, a1, first } = await staleFirstV2();
    const opsBefore = await AinokTicketOperation.countDocuments({ ticket_id: id });
    // Reusing the spent first request id as "revision 2": at most a replay of the recorded first result, never a task.
    admit(id, STAFF.sam, { ticket_epoch: 1, revision: 2, request_id: a1.request_id });
    expect(engineerUI.telegramHandoffOffered((await db.getTicketById(id, null))!)).toBe(false);
    await handoff(STAFF.sam, id, await tagOf(id)).catch(() => null);
    expect(await job(id)).toEqual(first);
    // An AI note draft on the ticket: not offered, refused by the gateway.
    admit(id, STAFF.sam, { ticket_epoch: 1, revision: 2 });
    await db.Supportee.updateOne({ ticketId: id }, { $set: { ai_engineer_draft: { token: 'synthetic', step: 'goal' } } });
    expect(engineerUI.telegramHandoffOffered((await db.getTicketById(id, null))!)).toBe(false);
    await expect(handoff(STAFF.sam, id, await tagOf(id))).rejects.toMatchObject({ code: 'canary_revision_ineligible' });
    await db.Supportee.updateOne({ ticketId: id }, { $set: { ai_engineer_draft: null } });
    // A different organization on the stored task must block a successor even when the actor can read today's ticket.
    await db.Supportee.updateOne({ ticketId: id }, { $set: { 'ai_engineer.org_ref': orgRef(ORG_B) } });
    await expect(handoff(STAFF.sam, id, await tagOf(id))).rejects.toMatchObject({ code: 'canary_revision_ineligible' });
    await db.Supportee.updateOne({ ticketId: id }, { $set: { 'ai_engineer.org_ref': orgRef(ORG_A) } });
    // A linked client appears: ineligible before RBAC, even with a valid revision-2 button.
    await db.Supportee.updateOne({ ticketId: id }, { $set: { linked_client_id: 'client-1' } });
    await expect(handoff(STAFF.sam, id, await tagOf(id))).rejects.toMatchObject({ code: 'canary_ticket_ineligible' });
    await db.Supportee.updateOne({ ticketId: id }, { $unset: { linked_client_id: 1 } });
    // v1 start stays refused for the v2-owned admitted ticket.
    await db.Supportee.updateOne({ ticketId: id }, { $set: { staff_card_chat_id: '-100', staff_card_message_id: 1, staff_card_thread_id: null } });
    expect(await press(STAFF.sam, `ae:start:${id}`, true))
      .toEqual([['В пробном режиме эта заявка передаётся ИИ только кнопкой v2 в личном чате с ботом.', true]]);
    expect(await job(id)).toEqual(first);
    expect(await AinokTicketOperation.countDocuments({ ticket_id: id })).toBe(opsBefore);
    expect(sent.filter((m) => !m.to.startsWith('-100'))).toEqual([]);
  });

  // Synthetic: the effect applied (ticket version moved) but the ledger record was left pending (lost finalize).
  async function appliedButPending() {
    const id = await manualTicket(ORG_A); const admission = admit(id, STAFF.sam);
    const tag = await tagOf(id);
    expect((await handoff(STAFF.sam, id, tag)).status).toBe(200);
    const rec = await AinokTicketOperation.findOne({ ticket_id: id }).lean() as any;
    await AinokTicketOperation.updateOne({ _id: rec._id }, { $set: { state: 'pending' }, $unset: { status: 1, result: 1, finished_at: 1 } });
    expect(await tagOf(id)).not.toBe(tag);                                    // the applied effect moved the version
    return { id, admission, tag, ledgerId: rec._id, first: await job(id) };
  }
  const nothingNew = async (id: number, ledgerId: string, first: unknown) => {
    expect(await job(id)).toEqual(first);                                     // no second task
    const ops = await AinokTicketOperation.find({ ticket_id: id }).lean();
    expect(ops.map((o: any) => [o._id, o.state])).toEqual([[ledgerId, 'pending']]);   // no second ledger, no write
  };

  test('prior pending after an applied version change: outcome unknown with ledger id, never a stale refusal or a second task', async () => {
    const { id, tag, ledgerId, first } = await appliedButPending();
    for (let i = 0; i < 2; i++) {
      const r = await handoff(STAFF.sam, id, tag);
      expect(r).toEqual({ status: 409, json: { schema_version: 1, error: 'operation_outcome_unknown', ledger_id: ledgerId } });
    }
    await nothingNew(id, ledgerId, first);
    expect(sent.filter((m) => !m.to.startsWith('-100'))).toEqual([]);
  });

  test('prior pending: a button of another admission window is still refused as stale', async () => {
    const { id, admission, tag, ledgerId, first } = await appliedButPending();
    await expect(handoff(STAFF.sam, id, '0'.repeat(32))).rejects.toThrow('Заявка изменилась');
    // Renewed window of the same request id: the old window's button never discloses or acts.
    admit(id, STAFF.sam, { request_id: admission.request_id, issued_at: Date.now() - 500, expires_at: Date.now() + 2_000_000 });
    await expect(handoff(STAFF.sam, id, tag)).rejects.toThrow('Заявка изменилась');
    await nothingNew(id, ledgerId, first);
  });

  test('prior record of another scope (org/ticket/actor/request) is refused as a collision; matching terminal replay kept', async () => {
    const { id, tag, ledgerId, first } = await appliedButPending();
    const original = await AinokTicketOperation.findById(ledgerId).lean() as any;
    for (const patch of [{ org_id: ORG_B }, { ticket_id: id + 100000 }, { principal_ref: 'ainok2:alice' }, { receipt_key: randomUUID() },
      { op: 'note' }]) {
      for (const state of ['pending', 'done']) {
        await AinokTicketOperation.updateOne({ _id: ledgerId }, { $set: { ...patch, state, status: 200, result: { leaked: true } } });
        const err = await handoff(STAFF.sam, id, tag).then(() => null, (e: any) => e);
        expect(err).toMatchObject({ code: 'idempotency_key_conflict', status: 409 });
        expect(JSON.stringify(err)).not.toMatch(/leaked|ledger_id/);
        await AinokTicketOperation.replaceOne({ _id: ledgerId }, original);
      }
    }
    // Same scope, terminal: the recorded result is replayed unchanged.
    await AinokTicketOperation.updateOne({ _id: ledgerId }, { $set: { state: 'done', status: 200, result: { schema_version: 1, ok: 'synthetic' } } });
    expect(await handoff(STAFF.sam, id, tag)).toEqual({ status: 200, json: { schema_version: 1, ok: 'synthetic', replayed: true } });
    expect(await job(id)).toEqual(first);
    expect(await AinokTicketOperation.countDocuments({ ticket_id: id })).toBe(1);
  });

  // Concurrent presses: the duplicate may get perform()'s applied-receipt recovery (200, no ai_engineer). The panel must
  // say truthfully that the task is already handed off, never "Не передано: 200"; anything ambiguous is "unknown".
  test('dispatcher: recovered/ambiguous/unknown/rejected results render truthful Russian status, one call, no internals', async () => {
    const id = await manualTicket(ORG_A); const admission = admit(id, STAFF.sam);
    const calls: unknown[][] = [];
    let next: () => Promise<{ status: number; json: Record<string, unknown> }> = async () => ({ status: 500, json: {} });
    engineerUI.setTelegramHandoff(async (...args) => { calls.push(args); return next(); });
    const ctx = (answers: unknown[][]) => ({ from: { id: Number(STAFF.sam) }, session: { admin: true },
      chat: { id: Number(STAFF.sam), type: 'private' }, callbackQuery: { data: '', message: { chat: { id: Number(STAFF.sam) }, message_id: 1 } },
      messenger: 'telegram', answerCbQuery: async (...a: unknown[]) => { answers.push(a); } }) as any;
    let tag = await tagOf(id, admission);
    const render = async (status: number, json: Record<string, unknown>) => {
      next = async () => ({ status, json }); calls.length = 0; panelTexts.length = 0;
      const answers: unknown[][] = [];
      await engineerUI.handleTelegramHandoffCallback(ctx(answers), ['av', 'go', String(id), tag]);
      expect(calls).toEqual([[STAFF.sam, id, tag]]);                           // exactly one gateway call, never a retry
      expect(answers).toEqual([[]]);
      expect(panelTexts).toHaveLength(1);
      const text = panelTexts[0];
      expect(text).not.toMatch(/\b(200|409|500|503)\b|operation_outcome_unknown|ai_request|ledger|request_id|internal_code|constructor|undefined|null/);
      expect(text).not.toContain(admission.request_id);
      expect(text).not.toMatch(/заключени|готов/i);                            // never claims a model completion
      return text;
    };
    const UNKNOWN = 'Результат передачи неизвестен: задание могло быть уже передано. Проверьте статус заявки в карточке. Не повторяйте передачу.';
    const receipt = { kind: 'ai_request', applied: true, request_id: admission.request_id };
    const recovered = { schema_version: 1, op: 'ai_handoff', ticket_id: id, ledger_id: 'ledger-xyz', replayed: true, recovered: true, receipt };
    try {
      // Exact applied recovery: already handed off, do not retry.
      const ok = await render(200, recovered);
      expect(ok).toBe('Задание v2 уже передано ИИ-инженеру (повторное нажатие, без нового задания). Проверьте статус в карточке заявки. Не повторяйте передачу.');
      expect(ok).not.toMatch(/Не передано/);
      tag = await tagOf(id, { ...admission, issued_at: admission.issued_at - 1 });
      expect(await render(200, recovered)).toBe(UNKNOWN);
      tag = await tagOf(id, admission);
      // Ambiguous or malformed 200 without a task: unknown, check status, no retry.
      for (const json of [{}, { ai_engineer: {} }, { ...recovered, ticket_id: id + 1 }, { ...recovered, op: "note" }, { replayed: true }, { ...recovered, recovered: false }, { ...recovered, replayed: false },
        { ...recovered, receipt: undefined }, { ...recovered, receipt: { ...receipt, applied: false } },
        { ...recovered, receipt: { ...receipt, kind: 'internal_note' } }, { ...recovered, receipt: { ...receipt, request_id: randomUUID() } },
        { ...recovered, receipt: 'applied' }, { ...recovered, ai_engineer: 'x' }]) {
        expect(await render(200, json)).toBe(UNKNOWN);
      }
      // Unknown outcome from the gateway (pending ledger without receipt / transient): same advice, no ledger id shown.
      expect(await render(409, { schema_version: 1, error: 'operation_outcome_unknown', ledger_id: 'ledger-xyz' })).toBe(UNKNOWN);
      expect(await render(503, { schema_version: 1, error: 'operation_outcome_unknown' })).toBe(UNKNOWN);
      // Rejections: never the raw code or status.
      for (const [status, json] of [[409, { error: 'internal_code' }], [500, {}], [400, { error: 'constructor' }], [503, { error: null }]] as const) {
        expect(await render(status, json as Record<string, unknown>)).toBe('Не передано. Действие недоступно или устарело. Откройте актуальную карточку и повторите.');
      }
      // Normal success and replay unchanged.
      expect(await render(200, { ai_engineer: { state: 'summarizing' } })).toBe('Задание v2 передано ИИ-инженеру. Клиенту ничего не отправляется.');
      expect(await render(200, { ai_engineer: { state: 'summarizing' }, replayed: true }))
        .toBe('Задание v2 передано ИИ-инженеру (повтор, без нового задания). Клиенту ничего не отправляется.');
      // A thrown gateway denial keeps the generic alert and renders no panel.
      next = async () => { throw Object.assign(new Error('forbidden'), { code: 'forbidden', status: 403 }); };
      panelTexts.length = 0; const answers: unknown[][] = [];
      await engineerUI.handleTelegramHandoffCallback(ctx(answers), ['av', 'go', String(id), tag]);
      expect(answers).toEqual([['Действие недоступно или устарело. Откройте актуальную карточку и повторите.', true]]);
      expect(panelTexts).toEqual([]);
      expect(await job(id)).toBeFalsy();
      expect(await AinokTicketOperation.countDocuments({ ticket_id: id })).toBe(0);
      expect(sent.filter((m) => !m.to.startsWith('-100'))).toEqual([]);
    } finally {
      engineerUI.setTelegramHandoff(handoffFn);
      config.ai_engineer_mode = undefined; config.ai_engineer_canary_admission = undefined;
    }
  });
});
