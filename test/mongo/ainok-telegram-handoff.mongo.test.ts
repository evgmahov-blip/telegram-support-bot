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
jest.mock('../../src/middleware', () => {
  const actual = jest.requireActual('../../src/middleware');
  const stub: Record<string, unknown> = {};
  for (const k of Object.keys(actual)) stub[k] = typeof actual[k] === 'function' ? jest.fn(async () => null) : actual[k];
  stub.sendMessage = jest.fn(async (to: string, _m: string, text: string) => { sent.push({ to: String(to), text }); return null; });
  stub.reply = async (_ctx: unknown, _text: string, extra: any) => { panels.push(extra); return null; };   // staff panels only
  return stub;
});

import cache from '../../src/cache';
import * as db from '../../src/db';
import * as team from '../../src/team';
import * as ai from '../../src/ai-engineer';
import { mountOrganizationRuntime } from '../../src/organization-runtime';
import { executeBridge, bridgeDependencies, engineerPolicy } from '../../src/ai-engineer-bridge';
import { initializeEngineerIndexes } from '../../src/ai-engineer-store';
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
const tagOf = async (id: number) => telegramVersionTag(ticketVersion((await db.getTicketById(id, null))!),
  String(engineerPolicy().canary?.admission?.request_id));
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
    config.ai_engineer_mode = undefined; config.ai_engineer_canary_admission = undefined;
    await expect(handoff(STAFF.sam, id, await tagOf(id))).rejects.toMatchObject({ code: 'forbidden' });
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
});
