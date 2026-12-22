/**
 * Read-only view of an existing v2 AI result from the private staff card, with the pilot (canary) config reverted.
 * Synthetic fixtures only; real disposable MongoDB. The text is shown only to the Telegram-verified requester who still
 * owns the ticket, after the gateway's fresh central read authorization; nothing is written, nothing is offered.
 */
import { randomUUID } from 'crypto';
import path from 'path';
import mongoose from 'mongoose';

const STAFF = { alice: '7100001', sam: '7100005' };
jest.mock('../../src/cache', () => {
  const config: Record<string, unknown> = {
    owner_id: 'it', bot_token: 'synthetic:not-a-token', language: { ticket: 'Ticket', closed: 'closed', ticketClosed: 'closed' },
    staffchat_id: '-100', staffchat_type: 'telegram', staff_roles: [
      { telegram_id: '7100001', role: 'agent', name: 'Alice' }, { telegram_id: '7100005', role: 'admin', name: 'Sam' },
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
import { initializeEngineerIndexes } from '../../src/ai-engineer-store';
import { AinokTicketOperation } from '../../src/ainok-ticket-gateway';
import * as engineerUI from '../../src/ai-engineer-ui';
import * as ticketUi from '../../src/ticket-ui';

const INSTANCE = 'support-it-1', SCOPE = 'it-support-scope';
const ORG_A = '3f0e7c9a-1b2c-4d3e-8f4a-5b6c7d8e9f01', ORG_B = '8a1d2e3f-4b5c-4d6e-9f70-8192a3b4c5d6';
const orgRef = (id: string) => ({ authority: 'support-bot', instance: INSTANCE, id });
const SECRET_SUMMARY = 'SYNTHETIC-INTERNAL-SUMMARY', SECRET_DRAFT = 'SYNTHETIC-INTERNAL-DRAFT';
const membership: Record<string, string[]> = { 'ainok2:sam': [ORG_A], 'ainok2:alice': [ORG_A] };
const authorizerCalls: Array<{ principal_ref: string; permission: string; org?: string }> = [];
(globalThis as any).__ainokTestBinding = {
  sourceInstance: INSTANCE, audience: 'support-owner', keys: { 'owner-v1': 'o'.repeat(48) }, allowedKeyIds: ['owner-v1'],
  cursorSecret: 'c'.repeat(48),
  staffWorkload: { audience: 'ainok2-tickets', keys: { k1: 'k'.repeat(48) }, allowedKeyIds: ['k1'] },
  staffPrincipals: { 'ainok2:sam': STAFF.sam, 'ainok2:alice': STAFF.alice },
  staffAiBindings: { [ORG_A]: [{ binding_id: 'synthetic-host', binding_version: 1 }] },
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

/** Synthetic: manual ticket with a completed v2 result that went stale (authority_changed) after the pilot ended. */
async function ticketWithResult(org = ORG_A, patch: Record<string, unknown> = {}) {
  const ticketId = await db.getNextTicketId();
  const now = Date.now();
  const task = { schema: 'support-engineer-task-v1', scope: SCOPE, task_id: randomUUID(), request_id: randomUUID(), ticket_id: ticketId,
    revision: 1, version: 7, ticket_epoch: 0, requested_by: STAFF.sam, expected_owner: null,
    binding: { binding_id: 'synthetic-host', binding_version: 1, display_label: 'Synthetic host', profile_id: ai.PROFILE },
    policy_fingerprint: 'pilot-fingerprint', input: { goal: 'Synthetic goal', history: '', feedback: '' }, input_digest: 'x', authority_digest: 'x',
    created_at: now - 10_000, expires_at: now - 1000, state: 'stale', collector: null, summarizer: null, attempts: 1,
    summarizer_snapshot_digest: null, collector_receipt: null, summarizer_receipt: 'r', checks: null, failure_code: 'authority_changed',
    conclusion: { summary: SECRET_SUMMARY, verified_findings: [], hypotheses: [], unknowns: [], recommended_next_steps: [], customer_reply_draft: SECRET_DRAFT },
    projection_pending: null, continuation: null, execution_allowed: false, org_ref: orgRef(org),
    ticket_context: { captured_at: now - 9000 }, ...patch };
  await db.Supportee.create({ ticketId, userid: `MANUAL:${ticketId}`, messenger: 'manual', status: 'open', name: 'Manual',
    assigned_to: null, organization_ref: orgRef(org), organization_owner_version: 1, ai_engineer: task } as any);
  return ticketId;
}
const snapshot = async (id: number) => JSON.stringify(await db.Supportee.findOne({ ticketId: id }).lean());
async function press(from: string, data: string, group = false) {
  const answers: Array<[string | undefined, boolean | undefined]> = [];
  const chat = group ? -100 : Number(from);
  await ticketUi.handleCallback({ from: { id: Number(from) }, session: { admin: true }, chat: { id: chat, type: group ? 'supergroup' : 'private' },
    callbackQuery: { data, message: { chat: { id: chat }, message_id: 1 } }, messenger: 'telegram', updateType: 'callback_query',
    answerCbQuery: async (t?: string, alert?: boolean) => { answers.push([t, alert]); } } as any);
  return answers;
}
const leaked = (answers: unknown) => [JSON.stringify(answers), JSON.stringify(sent)].some(s => s.includes(SECRET_SUMMARY) || s.includes(SECRET_DRAFT));
const onlyBack = (rows: any[]) => rows.flat().every((b: any) => /^tc:open:/.test(b.callback_data));

let viewFn: any;
beforeAll(async () => {
  await db.connect();
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  await initializeEngineerIndexes();
  await team.initStaffCache();
  const spy = jest.spyOn(engineerUI, 'setTelegramResultView');
  mountOrganizationRuntime(require('express')(), config.organization_private_runtime_module, db.Supportee);
  viewFn = spy.mock.calls.at(-1)![0];
  spy.mockRestore();
  engineerUI.setTelegramResultView(viewFn);
  // Pilot reverted: no canary mode, no admission.
  config.ai_engineer_enabled = false; config.ai_engineer_mode = undefined; config.ai_engineer_canary_admission = undefined;
});
afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
beforeEach(() => { sent.length = 0; panels.length = 0; authorizerCalls.length = 0; membership['ainok2:sam'] = [ORG_A]; engineerUI.setTelegramResultView(viewFn); });

describe('private read-only AI result view', () => {
  test('requester, private chat, current read right: stale result shown as stale, no actions, no writes', async () => {
    const id = await ticketWithResult(); const before = await snapshot(id);
    const answers = await press(STAFF.sam, `ae:view:${id}`);
    expect(panels).toHaveLength(1);
    expect(panels[0].chat).toBe(Number(STAFF.sam));
    expect(panels[0].text).toContain(SECRET_SUMMARY);
    expect(panels[0].text).toContain('Только чтение: задание устарело');
    expect(panels[0].text).not.toContain('Synthetic goal');
    expect(onlyBack(panels[0].rows)).toBe(true);
    expect(authorizerCalls).toEqual([{ principal_ref: 'ainok2:sam', permission: 'tickets.context.read', org: ORG_A }]);
    expect(await snapshot(id)).toBe(before);                                         // stale kept, conclusion kept, nothing written
    expect(await AinokTicketOperation.countDocuments({ ticket_id: id })).toBe(0);
    expect(leaked(answers)).toBe(false);
  });

  test('central read right revoked: status only, no text', async () => {
    const id = await ticketWithResult(); const before = await snapshot(id);
    membership['ainok2:sam'] = [];
    const answers = await press(STAFF.sam, `ae:view:${id}`);
    expect(panels[0].text).not.toContain(SECRET_SUMMARY);
    expect(panels[0].text).toContain('Задание устарело');
    expect(onlyBack(panels[0].rows)).toBe(true);
    expect(await snapshot(id)).toBe(before);
    expect(leaked(answers)).toBe(false);
  });

  test('another organization\'s task snapshot or another scope: no text', async () => {
    for (const patch of [{ org_ref: orgRef(ORG_B) }, { scope: 'other-scope' }, { ticket_context: undefined }]) {
      panels.length = 0;
      const id = await ticketWithResult(ORG_A, patch);
      await press(STAFF.sam, `ae:view:${id}`);
      expect(panels[0]?.text ?? '').not.toContain(SECRET_SUMMARY);
    }
  });

  test('another operator (not the requester) gets no text', async () => {
    const id = await ticketWithResult();
    const answers = await press(STAFF.alice, `ae:view:${id}`);
    expect(panels.map(p => p.text).join()).not.toContain(SECRET_SUMMARY);
    expect(leaked(answers)).toBe(false);
  });

  test('after a transfer (owner/epoch changed) neither the requester nor the new owner gets text; nothing written', async () => {
    const id = await ticketWithResult();
    await db.Supportee.updateOne({ ticketId: id }, { $set: { assigned_to: STAFF.alice, ai_epoch: 1 } });
    const before = await snapshot(id);
    await press(STAFF.sam, `ae:view:${id}`); await press(STAFF.alice, `ae:view:${id}`);
    expect(panels.map(p => p.text).join()).not.toContain(SECRET_SUMMARY);
    expect(await snapshot(id)).toBe(before);
  });

  test('disabled worker epoch bump without reassignment: no text, restart, or task writes', async () => {
    const id = await ticketWithResult();
    await db.Supportee.updateOne({ ticketId: id }, { $inc: { ai_epoch: 1 } });
    const before = await snapshot(id);
    const answers = await press(STAFF.sam, `ae:view:${id}`);
    expect(panels[0].text).toContain('Не запускайте ИИ повторно');
    expect(panels[0].text).not.toContain(SECRET_SUMMARY);
    expect(panels[0].text).not.toContain(SECRET_DRAFT);
    expect(onlyBack(panels[0].rows)).toBe(true);
    expect(await snapshot(id)).toBe(before);
    expect(leaked(answers)).toBe(false);
  });

  test('incomplete or uncommitted results never render', async () => {
    for (const patch of [{ summarizer_receipt: null }, { projection_pending: { id: 'pending' } },
      { execution_allowed: true }, { state: 'summarizing' }]) {
      panels.length = 0;
      const id = await ticketWithResult(ORG_A, patch);
      await press(STAFF.sam, `ae:view:${id}`);
      expect(panels[0]?.text ?? '').not.toContain(SECRET_DRAFT);
      expect(panels[0]?.text ?? '').not.toContain(SECRET_SUMMARY);
    }
  });

  test('gateway not mounted: truthful status and next step, no text', async () => {
    const id = await ticketWithResult();
    engineerUI.setTelegramResultView(null);
    await press(STAFF.sam, `ae:view:${id}`);
    expect(panels[0].text).not.toContain(SECRET_SUMMARY);
    expect(panels[0].text).toContain('продолжайте работу по заявке вручную');
    expect(authorizerCalls).toEqual([]);
  });

  test('group chat: a personal ticket\'s result never shows there; private-only actions stay denied in private', async () => {
    const id = await ticketWithResult(ORG_A, { expected_owner: STAFF.sam });
    await db.Supportee.updateOne({ ticketId: id }, { $set: { assigned_to: STAFF.sam, common_visible: false } });
    const before = await snapshot(id);
    const g = await press(STAFF.sam, `ae:view:${id}`, true);
    expect(panels).toHaveLength(0); expect(leaked(g)).toBe(false);
    for (const action of ['handoff', 'rework', 'cancel', 'start']) {
      const a = await press(STAFF.sam, `ae:${action}:${id}:00`);
      expect(leaked(a)).toBe(false);
    }
    expect(panels.map(p => p.text).join()).not.toContain(SECRET_SUMMARY);
    expect(await snapshot(id)).toBe(before);
    expect(await AinokTicketOperation.countDocuments({ ticket_id: id })).toBe(0);
  });

  test('malformed callback in private is refused', async () => {
    const id = await ticketWithResult();
    await press(STAFF.sam, `ae:view:${id}:extra`);
    expect(panels).toHaveLength(0);
  });
});
