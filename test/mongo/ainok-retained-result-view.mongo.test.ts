/**
 * Retained v2 result after the pilot was switched off. Synthetic data only; real disposable MongoDB.
 * Built through the real path: Telegram av:go (manual, unlinked ticket owned by the requester) -> ledger + task ->
 * summarizer receipt + conclusion (awaiting_operator) -> pilot off -> EngineerWorker.initialize() bumps ai_epoch ->
 * repair marks the task stale/authority_changed. The requester-owner may then READ the saved text from the private card,
 * only with the exact Telegram ledger evidence and unchanged ticket; every other case stays denied. Nothing is written.
 */
import { randomUUID } from 'crypto';
import path from 'path';
import mongoose from 'mongoose';

const STAFF = { alice: '7200001', sam: '7200005' };
jest.mock('../../src/cache', () => {
  const config: Record<string, unknown> = {
    owner_id: 'it', bot_token: 'synthetic:not-a-token', language: { ticket: 'Ticket', closed: 'closed', ticketClosed: 'closed' },
    staffchat_id: '-100', staffchat_type: 'telegram', staff_roles: [
      { telegram_id: '7200001', role: 'agent', name: 'Alice' }, { telegram_id: '7200005', role: 'admin', name: 'Sam' },
    ],
    ai_engineer_enabled: true, ai_engineer_scope: 'it-support-scope', webhooks: [], categories: [], autoreply: [],
    api_enabled: true, api_token: 'synthetic-events-token', api_host: '127.0.0.1', api_port: 0,
  };
  return { __esModule: true, default: { config, staffMembers: new Map(), staffNameOverrides: new Map(),
    ticketIDs: {}, ticketStatus: {}, ticketSent: {}, userId: {} } };
});
const sent: unknown[] = [];
const panels: Array<{ chat: unknown; text: string; rows: any[] }> = [];
jest.mock('../../src/middleware', () => {
  const actual = jest.requireActual('../../src/middleware');
  const stub: Record<string, unknown> = {};
  for (const k of Object.keys(actual)) stub[k] = typeof actual[k] === 'function' ? jest.fn(async (...a: unknown[]) => { sent.push(a); return null; }) : actual[k];
  stub.reply = async (ctx: any, text: string, extra: any) => { panels.push({ chat: ctx.chat.id, text, rows: extra.reply_markup.inline_keyboard }); return null; };
  return stub;
});

import cache from '../../src/cache';
import * as db from '../../src/db';
import * as team from '../../src/team';
import * as ai from '../../src/ai-engineer';
import { mountOrganizationRuntime } from '../../src/organization-runtime';
import { executeBridge, bridgeDependencies, engineerPolicy } from '../../src/ai-engineer-bridge';
import { initializeEngineerIndexes, EngineerStore } from '../../src/ai-engineer-store';
import { EngineerWorker } from '../../src/ai-engineer-worker';
import { AinokTicketOperation } from '../../src/ainok-ticket-gateway';
import * as engineerUI from '../../src/ai-engineer-ui';
import * as ticketUi from '../../src/ticket-ui';

const INSTANCE = 'support-it-1', SCOPE = 'it-support-scope';
const ORG_A = '3f0e7c9a-1b2c-4d3e-8f4a-5b6c7d8e9f01', ORG_B = '8a1d2e3f-4b5c-4d6e-9f70-8192a3b4c5d6';
const orgRef = (id: string) => ({ authority: 'support-bot', instance: INSTANCE, id });
const SUMMARY = 'SYNTHETIC-RETAINED-SUMMARY', DRAFT = 'SYNTHETIC-RETAINED-DRAFT';
const membership: Record<string, string[]> = { 'ainok2:sam': [ORG_A], 'ainok2:alice': [ORG_A] };
const authorizerCalls: Array<{ principal_ref: string; permission: string; org?: string }> = [];
let allowCalls = Infinity;   // after this many authorizer calls, everything is denied (revocation between reads)
(globalThis as any).__ainokTestBinding = {
  sourceInstance: INSTANCE, audience: 'support-owner', keys: { 'owner-v1': 'o'.repeat(48) }, allowedKeyIds: ['owner-v1'],
  cursorSecret: 'c'.repeat(48),
  staffWorkload: { audience: 'ainok2-tickets', keys: { k1: 'k'.repeat(48) }, allowedKeyIds: ['k1'] },
  staffPrincipals: { 'ainok2:sam': STAFF.sam, 'ainok2:alice': STAFF.alice },
  staffAiBindings: { [ORG_A]: [{ binding_id: 'synthetic-host', binding_version: 1 }] },
  async consumeNonce() { return true; },
  centralAuthorizer: { async authorize(input: { principal_ref: string; permission: string; requested_org?: { id: string } }) {
    authorizerCalls.push({ principal_ref: input.principal_ref, permission: input.permission, org: input.requested_org?.id });
    const orgs = authorizerCalls.length > allowCalls ? [] : membership[input.principal_ref] || [];
    return { allowed: !!input.requested_org && orgs.includes(input.requested_org.id), principal_enabled: true, rbac_enabled: true,
      org_refs: orgs.map(orgRef), scope_version: 'v1' };
  } },
};
const config = cache.config as any;
config.organization_private_runtime_module = path.resolve(__dirname, 'fixtures/private-binding.cjs');

const conclusionOf = (patch: Record<string, unknown> = {}) => ({ summary: SUMMARY, verified_findings: [], hypotheses: ['Synthetic hypothesis'],
  unknowns: [], recommended_next_steps: ['Synthetic next step'], customer_reply_draft: DRAFT, ...patch });

async function press(from: string, data: string, group = false) {
  const answers: Array<[string | undefined, boolean | undefined]> = [];
  const chat = group ? -100 : Number(from);
  await ticketUi.handleCallback({ from: { id: Number(from) }, session: { admin: true }, chat: { id: chat, type: group ? 'supergroup' : 'private' },
    callbackQuery: { data, message: { chat: { id: chat }, message_id: 1 } }, messenger: 'telegram', updateType: 'callback_query',
    answerCbQuery: async (t?: string, alert?: boolean) => { answers.push([t, alert]); } } as any);
  return answers;
}
function admit(ticketId: number, patch: Record<string, unknown> = {}) {
  config.ai_engineer_enabled = true; config.ai_engineer_mode = undefined; config.ai_engineer_canary_admission = undefined;
  const base = engineerPolicy(), now = Date.now();
  const admission = { schema: ai.CANARY_SCHEMA, deployment_scope: SCOPE, ticket_id: ticketId, request_id: randomUUID(), revision: 1,
    expected_owner: STAFF.sam, ticket_epoch: 0, requested_by: STAFF.sam, binding_id: 'synthetic-host', binding_version: 1,
    profile_id: ai.PROFILE, base_policy_digest: ai.basePolicyDigest(base), issued_at: now - 1000, expires_at: now + 3_000_000, ...patch };
  Object.assign(config, { ai_engineer_mode: 'canary', ai_engineer_canary_admission: admission });
  expect(engineerPolicy().canary).toEqual({ admission, error: null });
  return admission;
}
const pilotOff = () => { config.ai_engineer_enabled = false; config.ai_engineer_mode = undefined; config.ai_engineer_canary_admission = undefined; };
const job = async (id: number) => (await db.Supportee.findOne({ ticketId: id }).lean() as any).ai_engineer;

/** The real av:ask -> av:go Telegram confirmation in the requester's private chat. */
async function confirm(id: number) {
  const now = Date.now();
  await executeBridge('publish-catalog', { deployment_scope: SCOPE, version: now, generated_at: now, expires_at: Math.min(now + 240_000, engineerPolicy().canary!.admission!.expires_at),
    entries: [{ binding_id: 'synthetic-host', binding_version: 1, display_label: 'Synthetic host', profile_id: ai.PROFILE }] },
  bridgeDependencies());
  panels.length = 0;
  await press(STAFF.sam, `av:ask:${id}`);
  const go = panels.at(-1)!.rows.flat().map((b: any) => b.callback_data).find((d: string) => d.startsWith(`av:go:${id}:`));
  expect(await press(STAFF.sam, go)).toEqual([[undefined, undefined]]);
}
/** Pilot off exactly as deployed: restart the worker disabled; initialize bumps ai_epoch, repair marks stale and drains. */
async function workerDisable(id: number) {
  pilotOff();
  const worker = new EngineerWorker();
  await worker.initialize();
  for (let i = 0; i < 4 && (await job(id)).projection_pending; i++) await worker.tick();
  await worker.stop();
}
async function completedThenDisabled(id: number, conclusion = conclusionOf()) {
  const a = engineerPolicy().canary!.admission!;
  const store = new EngineerStore(engineerPolicy), claim = randomUUID();
  await store.claimSummarizer(id, a.request_id, claim, 'a'.repeat(64));
  await store.publishConclusion(id, a.request_id, claim, conclusion);
  await store.repair(id);                                                 // drains ai.conclusion_created, as the worker does
  const done = await job(id);
  expect([done.state, done.summarizer_receipt, done.projection_pending]).toEqual(['awaiting_operator', claim, null]);
  await workerDisable(id);
  const stale = await job(id);
  expect([stale.state, stale.failure_code, stale.request_id, stale.summarizer_receipt, stale.projection_pending, stale.summarizer])
    .toEqual(['stale', 'authority_changed', a.request_id, claim, null, null]);
  expect(stale.conclusion.customer_reply_draft).toBe(conclusion.customer_reply_draft);
  const t = await db.Supportee.findOne({ ticketId: id }).lean() as any;
  expect(t.ai_epoch).toBe(stale.ticket_epoch + 1);                       // PR73 alone would deny this
  return a;
}
async function manualOwnedTicket() {   // manual, no client, owned by the requester, exact org
  const ticketId = await db.getNextTicketId();
  await db.Supportee.create({ ticketId, userid: `MANUAL:${ticketId}`, messenger: 'manual', status: 'open', name: 'Manual',
    assigned_to: STAFF.sam, organization_ref: orgRef(ORG_A), organization_owner_version: 1 } as any);
  await db.persistTicketMessage(ticketId, 'user', `MANUAL:${ticketId}`, 'Printer offline');
  return ticketId;
}
/** Revision 1 completed via Telegram, then the pilot switched off. */
async function retainedRev1(conclusion = conclusionOf()) {
  const id = await manualOwnedTicket();
  const a = admit(id); await confirm(id);
  await completedThenDisabled(id, conclusion);
  return { id, a };
}

const archive = () => mongoose.models.AIEngineerRevision;
async function everything(id: number) {
  return JSON.stringify([await db.Supportee.findOne({ ticketId: id }).lean(), await AinokTicketOperation.find({ ticket_id: id }).sort({ _id: 1 }).lean(),
    await archive().find({ ticket_id: id }).sort({ revision: 1 }).lean(), await db.AnalyticsEvent.countDocuments({ ticketId: id }),
    await db.UserBan.countDocuments({})]);
}
const leaked = (answers: unknown) => [JSON.stringify(answers), JSON.stringify(sent)].some(s => s.includes(SUMMARY) || s.includes(DRAFT));
const onlyBack = (rows: any[]) => rows.flat().every((b: any) => /^tc:open:/.test(b.callback_data));

beforeAll(async () => {
  await db.connect();
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  await initializeEngineerIndexes();
  await team.initStaffCache();
  mountOrganizationRuntime(require('express')(), config.organization_private_runtime_module, db.Supportee);
});
afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
beforeEach(() => { sent.length = 0; panels.length = 0; authorizerCalls.length = 0; allowCalls = Infinity;
  membership['ainok2:sam'] = [ORG_A]; membership['ainok2:alice'] = [ORG_A]; });

describe('retained v2 result after the pilot was switched off', () => {
  test('revision 1: requester-owner reads the saved result; separate status; no actions; nothing written', async () => {
    const { id } = await retainedRev1();
    const before = await everything(id);
    authorizerCalls.length = 0; panels.length = 0; sent.length = 0;
    const answers = await press(STAFF.sam, `ae:view:${id}`);
    expect(panels).toHaveLength(1);
    const p = panels[0];
    expect(p.chat).toBe(Number(STAFF.sam));
    expect(p.text).toContain('Сохранённый результат ИИ');
    expect(p.text).toContain('Черновик сохранён и доступен только для чтения.');
    expect(p.text).toContain('Задание ИИ завершено');
    expect(p.text).toContain(SUMMARY);
    expect(p.text).toContain(DRAFT);
    expect(p.text).not.toContain('Только чтение: задание устарело');
    expect(p.text).not.toContain(ai.PROFILE);
    expect(p.text).not.toMatch(/epoch|authority_changed|ledger|stale/i);
    expect(onlyBack(p.rows)).toBe(true);
    // Fresh central read right, twice (before and after the evidence), for the reader's own organization only.
    expect(authorizerCalls).toEqual([1, 2].map(() => ({ principal_ref: 'ainok2:sam', permission: 'tickets.context.read', org: ORG_A })));
    expect(await everything(id)).toBe(before);
    expect(leaked(answers)).toBe(false);
    // Same result never shows in the group, and never to another operator.
    panels.length = 0;
    expect(leaked(await press(STAFF.sam, `ae:view:${id}`, true))).toBe(false);
    expect(panels).toHaveLength(0);
    expect(leaked(await press(STAFF.alice, `ae:view:${id}`))).toBe(false);
    expect(panels.map(x => x.text).join()).not.toContain(SUMMARY);
    // The AI stays switched off and nothing can be restarted from the card.
    for (const action of ['handoff', 'rework', 'cancel', 'start']) expect(leaked(await press(STAFF.sam, `ae:${action}:${id}:00`))).toBe(false);
    expect(engineerUI.telegramHandoffOffered((await db.getTicketById(id, null))!)).toBe(false);
    expect(await everything(id)).toBe(before);
  });

  test('restarting disabled leaves archived tasks and the single epoch change intact', async () => {
    const { id } = await retainedRev1();
    const before = await everything(id);
    await workerDisable(id);
    expect(await everything(id)).toBe(before);
    panels.length = 0;
    await press(STAFF.sam, `ae:view:${id}`);
    expect(panels[0].text).toContain(DRAFT);
    expect(await everything(id)).toBe(before);
  });

  test('revision 2: the successor result reads the same way; revision 1 stays archived; nothing written', async () => {
    const id = await manualOwnedTicket();
    const a1 = admit(id, { expires_at: Date.now() + 3500 });
    await confirm(id);
    await new EngineerStore(engineerPolicy).claimSummarizer(id, a1.request_id, randomUUID(), 'a'.repeat(64));
    await workerDisable(id);                                               // revision 1 stale, no result
    const first = await job(id);
    await new Promise((r) => setTimeout(r, Math.max(0, first.expires_at - Date.now() + 50)));
    const epoch = (await db.Supportee.findOne({ ticketId: id }).lean() as any).ai_epoch;
    admit(id, { revision: 2, ticket_epoch: epoch });
    await confirm(id);
    const a2 = await completedThenDisabled(id);
    expect((await job(id)).revision).toBe(2);
    expect(await AinokTicketOperation.countDocuments({ ticket_id: id, op: 'ai_handoff', state: 'done' })).toBe(2);
    const before = await everything(id);
    authorizerCalls.length = 0; panels.length = 0;
    const answers = await press(STAFF.sam, `ae:view:${id}`);
    expect(panels[0].text).toContain('редакция 2');
    expect(panels[0].text).toContain(DRAFT);
    expect(onlyBack(panels[0].rows)).toBe(true);
    expect(authorizerCalls).toHaveLength(2);
    expect(await everything(id)).toBe(before);
    expect(leaked(answers)).toBe(false);
    expect((await job(id)).request_id).toBe(a2.request_id);
    await AinokTicketOperation.updateOne({ ticket_id: id, receipt_key: a1.request_id }, { $set: { status: 409 } });
    panels.length = 0;
    await press(STAFF.sam, `ae:view:${id}`);
    expect(panels).toHaveLength(1);
    expect(panels[0].text).not.toContain(DRAFT);
  });

  test('long result: bounded, safely escaped, and the short draft stays visible', async () => {
    const long = '<b>&x '.repeat(333).trim();                              // ~2000 chars of markup-like text
    const big = Array(3).fill('h<'.repeat(499));
    const { id } = await retainedRev1(conclusionOf({ summary: long, hypotheses: big, unknowns: big, recommended_next_steps: big,
      customer_reply_draft: 'SHORT-DRAFT-OK' }));
    panels.length = 0;
    await press(STAFF.sam, `ae:view:${id}`);
    const text = panels[0].text;
    expect(text.length).toBeLessThan(4096);
    expect(text).toContain('SHORT-DRAFT-OK');
    expect(text).toContain('&lt;b&gt;&amp;x');
    expect(text).toContain('…');                                          // long sections are cut, the draft is not
    expect(text.indexOf('SHORT-DRAFT-OK')).toBeLessThan(text.indexOf('Гипотезы'));
    expect(text.replace(/<\/?b>/g, '')).not.toMatch(/</);                // only our own tags
    expect(text).not.toMatch(/&(?!amp;|lt;|gt;)/);                        // no cut entity
  });

  type Case = [string, (id: number) => Promise<unknown>];
  const ledgerOf = async (id: number): Promise<any> => AinokTicketOperation.collection.findOne({ ticket_id: id });
  const setLedger = (id: number, set: Record<string, unknown>) => AinokTicketOperation.collection.updateOne({ ticket_id: id }, { $set: set });
  const cases: Case[] = [
    ['old job without Telegram ledger evidence', (id) => AinokTicketOperation.deleteMany({ ticket_id: id })],
    ['ledger under a generic (non-Telegram) key', async (id) => {
      const r = await ledgerOf(id); const other = 'f'.repeat(64);
      await AinokTicketOperation.deleteOne({ _id: r._id });
      await AinokTicketOperation.collection.insertOne({ ...r, _id: other, result: { ...r.result, ledger_id: other } });
    }],
    ['two ledger records for the same request', async (id) => {
      const r = await ledgerOf(id); await AinokTicketOperation.collection.insertOne({ ...r, _id: 'e'.repeat(64) });
    }],
    ['ledger of another principal', (id) => setLedger(id, { principal_ref: 'ainok2:alice' })],
    ['same org id on another source instance', (id) => db.Supportee.updateOne({ ticketId: id },
      { $set: { 'organization_ref.instance': 'other-support', 'ai_engineer.org_ref.instance': 'other-support' } })],
    ['altered task authority', (id) => db.Supportee.updateOne({ ticketId: id }, { $set: { 'ai_engineer.authority_digest': '1'.repeat(64) } })],
    ['ledger of another organization', (id) => setLedger(id, { org_id: ORG_B })],
    ['ledger rejected', (id) => setLedger(id, { state: 'rejected', status: 409 })],
    ['ledger still pending', (id) => setLedger(id, { state: 'pending' })],
    ['ledger with an extra field', (id) => setLedger(id, { extra: 1 })],
    ['ledger with a malformed time', (id) => setLedger(id, { finished_at: 'yesterday' })],
    ['ledger response for another request', (id) => setLedger(id, { 'result.ai_engineer.request_id': randomUUID() })],
    ['ledger response for another revision', (id) => setLedger(id, { 'result.ai_engineer.revision': 2 })],
    ['ledger response stored as a replay', (id) => setLedger(id, { 'result.replayed': true })],
    ['ledger response with a different message', (id) => setLedger(id, { 'result.message': 'x' })],
    ['ledger response without the ticket context', (id) => setLedger(id, { 'result.ai_engineer.evidence': { source: 'host_checks' } })],
    ['pending operation on the ticket', (id) => AinokTicketOperation.create({ _id: 'd'.repeat(64), principal_ref: 'ainok2:sam', org_id: ORG_A,
      ticket_id: id, op: 'note', request_digest: 'd'.repeat(64), state: 'pending', created_at: new Date() })],
    ['transferred away and back (owner looks unchanged)', (id) => db.recordAnalyticsEvent('ticket.transferred', id, STAFF.sam, { owner: STAFF.alice })],
    ['visibility changed', (id) => db.recordAnalyticsEvent('ticket.visibility_changed', id, STAFF.sam, {})],
    ['owner changed', (id) => db.Supportee.updateOne({ ticketId: id }, { $set: { assigned_to: STAFF.alice } })],
    ['unassigned', (id) => db.Supportee.updateOne({ ticketId: id }, { $set: { assigned_to: null } })],
    ['organization changed and back', (id) => db.Supportee.updateOne({ ticketId: id }, { $push: { organization_audit:
      { event_id: randomUUID(), action: 'changed', actor: STAFF.sam, at: new Date(), before: null, after: null } } })],
    ['organization audit malformed', (id) => db.Supportee.collection.updateOne({ ticketId: id }, { $set: { organization_audit: 'x' } })],
    ['client linked', (id) => db.Supportee.updateOne({ ticketId: id }, { $set: { linked_client_id: 'client-1' } })],
    ['client linked and unlinked', (id) => db.Supportee.updateOne({ ticketId: id }, { $push: { client_link_audit:
      { actor: STAFF.sam, at: new Date(), from: null, to: 'client-1' } } })],
    ['client banned', (id) => db.UserBan.create({ userid: `MANUAL:${id}`, messenger: 'manual' })],
    ['status changed', (id) => db.Supportee.updateOne({ ticketId: id }, { $set: { status: 'waiting_user' } })],
    ['active lease', (id) => db.Supportee.updateOne({ ticketId: id }, { $set: { 'ai_engineer.summarizer': { claim_id: randomUUID(), until: Date.now() + 60_000 } } })],
    ['continuation present', (id) => db.Supportee.updateOne({ ticketId: id }, { $set: { 'ai_engineer.continuation': { operation_id: randomUUID() } } })],
    ['AI draft in progress', (id) => db.Supportee.updateOne({ ticketId: id }, { $set: { ai_engineer_draft: { token: 'synthetic', step: 'goal' } } })],
    ['receipt missing', (id) => db.Supportee.updateOne({ ticketId: id }, { $set: { 'ai_engineer.summarizer_receipt': null } })],
    ['task epoch ahead of the ticket', async (id) => {
      const t = await db.Supportee.findOne({ ticketId: id }).lean() as any;
      await db.Supportee.updateOne({ ticketId: id }, { $set: { 'ai_engineer.ticket_epoch': t.ai_epoch + 1 } });
    }],
    ['task without ticket context (old job shape)', (id) => db.Supportee.updateOne({ ticketId: id }, { $unset: { 'ai_engineer.ticket_context': 1 } })],
    ['revision 3', (id) => db.Supportee.updateOne({ ticketId: id }, { $set: { 'ai_engineer.revision': 3 } })],
    ['missing archive', (id) => archive().deleteOne({ ticket_id: id })],
    ['multiple changes to ticket authority', (id) => db.Supportee.updateOne({ ticketId: id }, { $inc: { ai_epoch: 1 } })],
    ['archive differs from the task', (id) => archive().updateOne({ ticket_id: id }, { $set: { 'payload.conclusion.summary': 'x' } })],
    ['central read right revoked', async () => { membership['ainok2:sam'] = []; }],
    ['read right revoked between the two checks', async () => { allowCalls = authorizerCalls.length + 1; }],
  ];
  test.each(cases)('denied, no text, nothing written: %s', async (_name, mutate) => {
    const { id } = await retainedRev1();
    await mutate(id);
    const before = await everything(id);
    panels.length = 0; sent.length = 0;
    const answers = await press(STAFF.sam, `ae:view:${id}`);
    const shown = panels.map(x => x.text).join('\n');
    expect(shown).not.toContain(SUMMARY);
    expect(shown).not.toContain(DRAFT);
    if (panels.length) {
      expect(shown).toContain('Не запускайте ИИ повторно');
      expect(panels.every(x => onlyBack(x.rows))).toBe(true);
    }
    expect(leaked(answers)).toBe(false);
    expect(await everything(id)).toBe(before);
    allowCalls = Infinity;
  });

  test('AI switched on again: the retained read is not offered as history', async () => {
    const { id } = await retainedRev1();
    config.ai_engineer_enabled = true;
    try {
      const before = await everything(id);
      panels.length = 0;
      await press(STAFF.sam, `ae:view:${id}`);
      expect(panels.map(x => x.text).join()).not.toContain(DRAFT);
      expect(await everything(id)).toBe(before);
    } finally { pilotOff(); }
  });
});
