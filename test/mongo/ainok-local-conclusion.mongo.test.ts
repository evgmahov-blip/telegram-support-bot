/**
 * AINOK2 run_local_conclusion -> real executeBridge -> real MongoDB 8 (see jest.mongo.config.js).
 *
 * Install as telegram-support-bot/test/mongo/ainok-local-conclusion.mongo.test.ts; it reuses the
 * existing test/mongo/fixtures/private-binding.cjs. Requires AINOK_CONCLUSION_COPY = the AINOK checkout.
 * Collected only in the paired run (AINOK_COPY + AINOK_CONCLUSION_COPY, scripts/ainok-cross-repo-e2e.sh);
 * standard CI runs the gateway suite alone (jest.mongo.config.js). The setup mirrors
 * ainok-ticket-gateway.mongo.test.ts (same cache/middleware stubs,
 * gateway mount and synthetic central authorizer); nothing in that file is changed.
 *
 * Real: Mongo, EngineerStore, catalog, authority/lease/snapshot checks, EngineerWorker audit outbox,
 * gateway HMAC + central authorization for the human handoff and close. The gateway task is
 * support-conclusion-v2: no collector, no publish-checks; the pinned ticket-service context is the model input. Test-only: a newline-JSON RPC on a
 * private 0600 Unix socket that calls executeBridge exactly as the CLI main() does (four conclusion
 * operations only), and a synthetic model inside the Python child. Telegram sending is stubbed to
 * prove no client message is sent.
 */
import { createHash, createHmac, randomUUID } from 'crypto';
import fs from 'fs';
import net from 'net';
import path from 'path';
import mongoose from 'mongoose';

const STAFF = { alice: '7000001', bob: '7000002' };
jest.mock('../../src/cache', () => {
  const config: Record<string, unknown> = {
    owner_id: 'it', bot_token: 'synthetic:not-a-token', language: { ticket: 'Ticket', closed: 'closed', ticketClosed: 'closed' },
    staffchat_id: '-100', staffchat_type: 'telegram', staff_roles: [
      { telegram_id: '7000001', role: 'agent', name: 'Alice' }, { telegram_id: '7000002', role: 'agent', name: 'Bob' },
    ],
    ai_engineer_enabled: true, ai_engineer_scope: 'it-support-scope', webhooks: [], categories: [], autoreply: [],
    api_enabled: true, api_token: 'synthetic-events-token', api_host: '127.0.0.1', api_port: 0,
  };
  return { __esModule: true, default: { config, staffMembers: new Map(), staffNameOverrides: new Map(),
    ticketIDs: {}, ticketStatus: {}, ticketSent: {}, userId: {} } };
});
const sent: Array<{ to: string; text: string }> = [];
jest.mock('../../src/middleware', () => {
  const actual = jest.requireActual('../../src/middleware');
  const stub: Record<string, unknown> = {};
  for (const k of Object.keys(actual)) stub[k] = typeof actual[k] === 'function' ? jest.fn(async () => null) : actual[k];
  stub.sendMessage = jest.fn(async (to: string, _m: string, text: string) => { sent.push({ to: String(to), text }); return null; });
  return stub;
});

import cache from '../../src/cache';
import * as db from '../../src/db';
import * as team from '../../src/team';
import * as ai from '../../src/ai-engineer';
import http from 'http';
import { spawn } from 'child_process';
import { mountOrganizationRuntime } from '../../src/organization-runtime';
import { executeBridge, bridgeDependencies, engineerPolicy, summarizerProjection } from '../../src/ai-engineer-bridge';
import { EngineerStore, initializeEngineerIndexes } from '../../src/ai-engineer-store';
import { EngineerWorker } from '../../src/ai-engineer-worker';

const SCOPE = 'it-support-scope';
const INSTANCE = 'support-it-1', AUDIENCE = 'ainok2-tickets', KEY_ID = 'k1', KEY = 'k'.repeat(48);
const ORG_A = '3f0e7c9a-1b2c-4d3e-8f4a-5b6c7d8e9f01';
const orgRef = (id: string) => ({ authority: 'support-bot', instance: INSTANCE, id });
const nonces = new Set<string>();
// Same binding shape as ainok-ticket-gateway.mongo.test.ts: owner-read channel plus a separate staff ticket channel.
(globalThis as any).__ainokTestBinding = {
  sourceInstance: INSTANCE, audience: 'support-owner', keys: { 'owner-v1': 'o'.repeat(48) }, allowedKeyIds: ['owner-v1'],
  cursorSecret: 'c'.repeat(48),
  staffWorkload: { audience: AUDIENCE, keys: { [KEY_ID]: KEY }, allowedKeyIds: [KEY_ID] },
  staffPrincipals: { 'ainok2:alice': STAFF.alice, 'ainok2:bob': STAFF.bob },
  // Same per-organization AI resource configuration shape as the gateway suite.
  staffAiBindings: { [ORG_A]: [{ binding_id: 'synthetic-host', binding_version: 1 }] },
  async consumeNonce(keyId: string, nonce: string) { const k = keyId + ':' + nonce; if (nonces.has(k)) return false; nonces.add(k); return true; },
  centralAuthorizer: { async authorize(input: { principal_ref: string; requested_org?: { id: string } }) {
    const orgs = ['ainok2:alice', 'ainok2:bob'].includes(input.principal_ref) ? [ORG_A] : [];
    return { allowed: !!input.requested_org && orgs.includes(input.requested_org.id), principal_enabled: true,
      rbac_enabled: true, org_refs: orgs.map(orgRef), scope_version: 'v1' };
  } },
};
(cache.config as any).organization_private_runtime_module = path.resolve(__dirname, 'fixtures/private-binding.cjs');

let apiSocket = '', bridgeSocket = '';
let server: http.Server, rpc: net.Server;
const rpcOperations: string[] = [];
const CONCLUSION_OPERATIONS = ['claim-summarizer', 'summarizer-status', 'publish-conclusion', 'fail-conclusion'];

/** Same envelope and limits as ai-engineer-bridge main(); only the four conclusion operations. */
async function bridgeEnvelope(line: string): Promise<string> {
  try {
    const { operation, payload } = JSON.parse(line);
    ai.requireEngineer(CONCLUSION_OPERATIONS.includes(operation), 'operation_denied');
    ai.requireEngineer(Buffer.byteLength(JSON.stringify(payload)) <= 24 * 1024, 'payload_too_large');
    rpcOperations.push(operation);
    const result = await executeBridge(operation, payload, bridgeDependencies());
    ai.requireEngineer(ai.byteSize(result) <= 24 * 1024, 'response_too_large');
    return JSON.stringify({ ok: true, result });
  } catch (error) {
    return JSON.stringify({ ok: false, error: error instanceof ai.EngineerError ? error.code : 'bridge_error' });
  }
}

function request(method: string, p: string, headers: Record<string, string>, body?: string) {
  return new Promise<{ status: number; json: any }>((resolve, reject) => {
    const req = http.request({ socketPath: apiSocket, method, path: p, headers }, (res) => {
      let data = ''; res.setEncoding('utf8'); res.on('data', (c) => { data += c; });
      res.on('end', () => { let json: any = null; try { json = JSON.parse(data); } catch { json = null; } resolve({ status: res.statusCode!, json }); });
    });
    req.on('error', reject); if (body !== undefined) req.write(body); req.end();
  });
}
async function call(actor: string, ticket: number, what: 'context' | 'actions', payload?: unknown) {
  const p = `/internal/v1/organizations/${ORG_A}/tickets/${ticket}/${what}`;
  const body = payload === undefined ? '' : JSON.stringify(payload);
  const method = payload === undefined ? 'GET' : 'POST';
  const timestamp = new Date().toISOString(), nonce = randomUUID().replace(/-/g, '');
  const canonical = [method, p, '', actor, AUDIENCE, INSTANCE, timestamp, nonce, createHash('sha256').update(body).digest('hex')]
    .map((v) => `${Buffer.byteLength(v)}:${v}`).join('\n');
  const headers = { 'x-ainoc-key-id': KEY_ID, 'x-ainoc-timestamp': timestamp, 'x-ainoc-nonce': nonce, 'x-ainoc-actor': actor,
    'x-ainoc-audience': AUDIENCE, 'x-ainoc-source-instance': INSTANCE,
    'x-ainoc-signature': createHmac('sha256', KEY).update(canonical).digest('base64url'), 'content-type': 'application/json' };
  return request(method, p, headers, method === 'POST' ? body : undefined);
}

// The production model chain (real PG authority + relay) runs only with a disposable PostgreSQL; jest.mongo.config.js
// fails a required paired run at load time when it is missing, so it is never silently skipped there.
const PG_ENV = ['AINOK2_TEST_PG_BIN', 'AINOK2_TEST_PSYCOPG_PATH', 'LD_LIBRARY_PATH', 'AINOK2_REQUIRE_PG_TESTS'];
const PG_CHAIN = Boolean(process.env.AINOK2_TEST_PG_BIN);

function runDriver(input: Record<string, unknown>, timeoutMs = 30000) {
  const script = path.join(process.env.AINOK_CONCLUSION_COPY!, 'tests/local_support_conclusion_e2e_driver.py');
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolve, reject) => {
    // Async child: this event loop serves the bridge RPC the child connects to. Minimal env, no network.
    // The PG chain additionally gets only the disposable-PG locations (no DSN, key or network).
    const pgEnv = input.authority === 'pg'
      ? Object.fromEntries(PG_ENV.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]!])) : {};
    const child = spawn('python3', ['-I', '-B', script], { stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH || '/usr/bin:/bin', ...pgEnv } });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; }); child.stderr.on('data', (c) => { stderr += c; });
    const timer = setTimeout(() => { stderr += `\n[timeout after ${timeoutMs} ms]`; child.kill('SIGKILL'); }, timeoutMs);
    child.once('error', (e) => { clearTimeout(timer); reject(e); });
    child.once('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
    child.stdin.end(JSON.stringify(input));
  });
}

/**
 * Human handoff through the gateway only. There is no infrastructure collector on this path: the gateway pins the
 * ticket-service context into the task (support-conclusion-v2) and the standard worker flushes the admission outbox.
 */
async function handedOffTicket(goal: string) {
  const ticketId = await db.getNextTicketId();
  await db.Supportee.create({ ticketId, userid: `client-${ticketId}`, messenger: 'telegram', status: 'open', name: 'Synthetic client',
    assigned_to: STAFF.alice, organization_ref: orgRef(ORG_A), organization_owner_version: 1 } as any);
  await db.persistTicketMessage(ticketId, 'user', `client-${ticketId}`, 'Router reboots nightly. password: hunter2-secret');
  await db.persistTicketMessage(ticketId, 'staff', STAFF.alice, 'Internal-ish staff reply: please send the model number');
  const ctx = await call('ainok2:alice', ticketId, 'context');
  expect(ctx.status).toBe(200);
  const handoff = await call('ainok2:alice', ticketId, 'actions', { op: 'ai_handoff', idempotency_key: randomUUID(),
    version: ctx.json.ticket.version, goal, binding_id: 'synthetic-host', binding_version: 1 });
  expect(handoff.status).toBe(200);
  expect(handoff.json.ai_engineer.evidence).toEqual({ source: 'ticket_service_only', infrastructure_checked: false,
    context_captured_at: expect.any(Number) });
  await new EngineerWorker().tick();
  const job = (await db.Supportee.findOne({ ticketId }).lean() as any).ai_engineer;
  expect([job.state, job.projection_pending, job.checks]).toEqual(['summarizing', null, null]);
  // No collector work exists for this task.
  expect(await executeBridge('claim-checks', { deployment_scope: SCOPE, claim_id: randomUUID() }, bridgeDependencies()))
    .toMatchObject({ status: 'idle' });
  return ticketId;
}

beforeAll(async () => {
  expect(process.env.AINOK_CONCLUSION_COPY && path.isAbsolute(process.env.AINOK_CONCLUSION_COPY)).toBe(true);
  expect(new URL(process.env.MONGO_URI!.replace(/^mongodb:\/\/[^/]*/, 'mongodb://h')).pathname).toMatch(/^\/ainok_support_it_\d+_\d+$/);
  await db.connect();
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  await initializeEngineerIndexes();
  await team.initStaffCache();
  const express = require('express');
  const app = express();
  app.disable('x-powered-by');
  mountOrganizationRuntime(app, (cache.config as any).organization_private_runtime_module, db.Supportee);
  apiSocket = path.join(process.env.AINOK_IT_DIR!, 'conclusion-api.sock');
  server = app.listen(apiSocket);
  await new Promise<void>((resolve) => server.listening ? resolve() : server.once('listening', () => resolve()));
  bridgeSocket = path.join(process.env.AINOK_IT_DIR!, 'conclusion-bridge.sock');
  // allowHalfOpen: the client half-closes after its request line and then reads the reply.
  rpc = net.createServer({ allowHalfOpen: true }, (conn) => {
    let line = '';
    conn.setEncoding('utf8');
    conn.on('data', (c) => { line += c; if (line.length > 64 * 1024) conn.destroy(); });
    conn.on('end', () => { void bridgeEnvelope(line.trim()).then((reply) => conn.end(reply + '\n')); });
    conn.on('error', () => conn.destroy());
  });
  await new Promise<void>((resolve) => rpc.listen(bridgeSocket, () => resolve()));
  fs.chmodSync(bridgeSocket, 0o600);
  const now = Date.now();
  await executeBridge('publish-catalog', { deployment_scope: SCOPE, version: now, generated_at: now, expires_at: now + 240_000,
    entries: [{ binding_id: 'synthetic-host', binding_version: 1, display_label: 'Synthetic host', profile_id: 'host-info-v1' }] },
  bridgeDependencies());
});
afterAll(async () => {
  await new Promise<void>((resolve) => rpc.close(() => resolve()));
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});
beforeEach(() => { sent.length = 0; rpcOperations.length = 0; });

describe('AINOK2 run_local_conclusion against the real bridge', () => {
  const V2 = 'support-conclusion-v2';
  test('handoff -> worker -> native runner (v2) publishes from pinned ticket context; close keeps it; client never contacted', async () => {
    const id = await handedOffTicket('Find why the router reboots');
    // A legacy v1 runner never receives the gateway task or its ticket context.
    const legacy = await runDriver({ socket: bridgeSocket, scope: SCOPE, claim_id: randomUUID(), content: 'valid' });
    expect(legacy.code).toBe(0);
    expect(JSON.parse(legacy.stdout)).toMatchObject({ outcome: { status: 'idle' }, model_sends: 0, operations: ['claim-summarizer'] });
    rpcOperations.length = 0;

    const claimId = randomUUID();
    const run = await runDriver({ socket: bridgeSocket, scope: SCOPE, claim_id: claimId, content: 'valid', conclusion_protocol: V2 });
    expect({ code: run.code, signal: run.signal, stderr: run.stderr }).toEqual({ code: 0, signal: null, stderr: '' });
    const out = JSON.parse(run.stdout);
    expect(out.outcome).toMatchObject({ status: 'published', ticket_id: id, model_invoked: true });
    expect(out.operations).toEqual(['claim-summarizer', 'summarizer-status', 'summarizer-status', 'publish-conclusion']);
    expect(rpcOperations).toEqual(out.operations);
    expect(out.model_sends).toBe(1);
    // What the model actually saw: the operator goal and the allowlisted, redacted, untrusted ticket-service snapshot.
    expect(out.prompts).toHaveLength(1);
    const prompt = JSON.parse(out.prompts[0]);
    expect(prompt.input).toEqual({ goal: 'Find why the router reboots', history: '', feedback: '' });
    expect(prompt.ticket_context).toEqual({ schema: 'support-ticket-context-v1', source: 'support-ticket-service',
      untrusted_content: true, infrastructure_checked: false, captured_at: expect.any(Number), ticket_status: 'open',
      last_client_message: { at: expect.any(Number), text: 'Router reboots nightly. [CREDENTIAL REDACTED]' } });
    expect(prompt).not.toHaveProperty('checks');
    expect(out.prompts[0]).not.toMatch(/hunter2|model number|client-\d|Synthetic client|7000001|ainok2:|3f0e7c9a/);

    const job = (await db.Supportee.findOne({ ticketId: id }).lean() as any).ai_engineer;
    expect(job.state).toBe('awaiting_operator');
    expect(job.summarizer_receipt).toBe(claimId);
    expect(job.conclusion).toEqual(out.conclusion);
    expect(job.conclusion.verified_findings).toEqual([]);
    expect(job.ticket_context.captured_at).toBe(job.created_at);
    expect(prompt.ticket_context.captured_at).toBe(job.created_at);
    await new EngineerWorker().tick();
    expect((await db.Supportee.findOne({ ticketId: id }).lean() as any).ai_engineer.projection_pending).toBeNull();
    expect(await db.AnalyticsEvent.countDocuments({ ticketId: id, type: 'ai.conclusion_created' })).toBe(1);
    expect(await db.AnalyticsEvent.countDocuments({ ticketId: id, type: 'ai.checks_completed' })).toBe(0);
    let ctx = await call('ainok2:alice', id, 'context');
    expect(ctx.json.ai_engineer).toMatchObject({ state: 'awaiting_operator', execution_allowed: false,
      evidence: { source: 'ticket_service_only', infrastructure_checked: false } });
    expect(ctx.json.ai_engineer.customer_reply_draft).toEqual({ text: out.conclusion.customer_reply_draft, sent_to_client: false });

    // A second pass finds nothing to do: no claim, no model effect.
    const again = await runDriver({ socket: bridgeSocket, scope: SCOPE, claim_id: randomUUID(), content: 'valid', conclusion_protocol: V2 });
    expect(again.code).toBe(0);
    expect(JSON.parse(again.stdout)).toMatchObject({ outcome: { status: 'idle' }, model_sends: 0, operations: ['claim-summarizer'] });

    // The human owner closes the same ticket through the gateway; the number, history and conclusion stay.
    ctx = await call('ainok2:alice', id, 'context');
    const close = await call('ainok2:alice', id, 'actions', { op: 'close', idempotency_key: randomUUID(), version: ctx.json.ticket.version,
      base: 0, cause: 'Power instability', actions: 'Asked for the power log', check: 'No reboots for 24h', confirm: true });
    expect(close.status).toBe(200);
    expect(close.json).toMatchObject({ ticket_id: id, client_notified: false });
    const after = await call('ainok2:alice', id, 'context');
    expect(after.json.ticket.status).toBe('closed');
    expect(after.json.ai_engineer.conclusion.summary).toBe(out.conclusion.summary);
    expect(await db.Supportee.countDocuments({ userid: `client-${id}` })).toBe(1);
    expect(sent).toEqual([]);
  });

  test('a model answer claiming host evidence that was never collected ends as model_output_invalid', async () => {
    const id = await handedOffTicket('Check the reboot again');
    const claimId = randomUUID();
    const run = await runDriver({ socket: bridgeSocket, scope: SCOPE, claim_id: claimId, content: 'invalid', conclusion_protocol: V2 });
    expect({ code: run.code, signal: run.signal, stderr: run.stderr }).toEqual({ code: 0, signal: null, stderr: '' });
    const out = JSON.parse(run.stdout);
    expect(out.outcome).toMatchObject({ status: 'failed', ticket_id: id, code: 'support_local_output_invalid' });
    expect(out.operations).toEqual(['claim-summarizer', 'summarizer-status', 'summarizer-status', 'fail-conclusion']);
    expect(out.model_sends).toBe(1);
    const job = (await db.Supportee.findOne({ ticketId: id }).lean() as any).ai_engineer;
    expect([job.state, job.failure_code, job.conclusion ?? null, job.summarizer_receipt]).toEqual(['failed', 'model_output_invalid', null, claimId]);
    // The bot itself refuses the same output too (no fact refs exist for a ticket-context task).
    expect(() => ai.validateConclusion(out.conclusion, job)).toThrow('evidence_unknown');
    expect(sent).toEqual([]);
  });

  (PG_CHAIN ? test : test.skip)('signed gateway -> worker -> host v2 entry point -> PG permit -> transport -> relay -> fixed guest model -> publish -> close', async () => {
    const id = await handedOffTicket('Find why the router reboots');
    const store = new EngineerStore(engineerPolicy);
    const job = (await db.Supportee.findOne({ ticketId: id }).lean() as any).ai_engineer;
    // A direct collector claim on a v2 task is refused by the task contract itself.
    await expect(store.claim(id, job.request_id, 'collector', randomUUID())).rejects.toMatchObject({ code: 'invalid_stage' });
    // The pinned snapshot is byte-stable when the client writes again after the handoff.
    const before = summarizerProjection(job, Date.now());
    await db.persistTicketMessage(id, 'user', `client-${id}`, 'NEWER client message after the handoff');
    await new EngineerWorker().tick();
    const pinned = (await db.Supportee.findOne({ ticketId: id }).lean() as any).ai_engineer;
    expect(ai.canonical(summarizerProjection(pinned, Date.now()))).toBe(ai.canonical(before));

    const run = await runDriver({ authority: 'pg', socket: bridgeSocket, scope: SCOPE, claim_id: randomUUID(), content: 'valid',
      conclusion_protocol: 'support-conclusion-v2' }, 150000);
    expect({ code: run.code, signal: run.signal, stderr: run.stderr }).toEqual({ code: 0, signal: null, stderr: '' });
    const out = JSON.parse(run.stdout);
    // Optional receipt for the reviewer: the exact driver output (synthetic data, no secrets: the key is a test constant).
    if (process.env.AINOK_E2E_EVIDENCE_DIR) {
      fs.writeFileSync(path.join(process.env.AINOK_E2E_EVIDENCE_DIR, 'pg-relay-chain.driver.json'), run.stdout);
    }
    // Normal entry point: exit 0 / published; the second entry-point pass finds the queue empty.
    expect([out.exit, out.outcome.status, out.outcome.ticket_id, out.outcome.model_invoked]).toEqual([0, 'published', id, true]);
    expect(out.second).toEqual({ exit: 0, outcome: { status: 'idle' } });
    expect(out.operations).toEqual(['claim-summarizer', 'summarizer-status', 'summarizer-status', 'publish-conclusion',
      'claim-summarizer']);
    // The real PG permit, its admission event and the single child all name the same child and wire.
    expect(out.permits).toHaveLength(1);
    const permit = out.permits[0];
    expect([permit.kind, permit.scope, permit.route_id, permit.model]).toEqual(
      ['native_request_permit_v1', 'LIVE_LOCAL_SUPPORT_CONCLUSION', 'local-engineer', 'local-engineer']);
    expect(permit.context_digest).toBe(before.snapshot_digest); // PG parent bound to the Mongo v2 snapshot
    expect(out.admitted_events).toEqual([{ effect_id: permit.child_effect_id, permit }]);
    expect(out.children).toEqual([{ child_effect_id: permit.child_effect_id, wire_digest: permit.wire_digest, state: 'SUCCEEDED' }]);
    // The relay received exactly that child in X-Ainok2-Child-Effect, bound to the same wire digest, once.
    expect(out.relay_dispatches).toEqual([{ child_effect_id: permit.child_effect_id, wire_digest: permit.wire_digest,
      request_bytes: expect.any(Number) }]);
    expect(out.permit_checks).toEqual({ header: permit.child_effect_id, binding_wire_digest: permit.wire_digest,
      genuine: 'accepted', other_child: 'native_transport_permit_binding_invalid',
      token_child_swapped: 'native_transport_permit_binding_invalid', other_wire: 'native_transport_permit_binding_invalid',
      token_wire_swapped: 'native_transport_permit_binding_invalid', replay: { status: 409, code: 'replay_refused' } });
    // One guest POST in total (the replay and the second pass sent nothing); the child header never reaches the model.
    expect([out.model_sends_before_replay, out.model_sends]).toEqual([1, 1]);
    expect(out.model_auth).toEqual([['Authorization']]);
    expect(out.model_header_names[0]).not.toContain('x-ainok2-child-effect');
    const prompt = JSON.parse(out.prompts[0]);
    expect(prompt).toEqual({ input: before.input, ticket_context: before.ticket_context });
    expect(out.prompts[0]).not.toMatch(/NEWER client message|hunter2|model number|client-\d|7000001|ainok2:/);

    const done = (await db.Supportee.findOne({ ticketId: id }).lean() as any).ai_engineer;
    expect([done.state, done.conclusion]).toEqual(['awaiting_operator', out.conclusion]);
    await new EngineerWorker().tick();
    expect(await db.AnalyticsEvent.countDocuments({ ticketId: id, type: 'ai.conclusion_created' })).toBe(1);
    let ctx = await call('ainok2:alice', id, 'context');
    expect(ctx.json.ai_engineer).toMatchObject({ state: 'awaiting_operator',
      evidence: { source: 'ticket_service_only', infrastructure_checked: false },
      customer_reply_draft: { text: out.conclusion.customer_reply_draft, sent_to_client: false } });
    ctx = await call('ainok2:alice', id, 'context');
    const close = await call('ainok2:alice', id, 'actions', { op: 'close', idempotency_key: randomUUID(), version: ctx.json.ticket.version,
      base: 0, cause: 'Power instability', actions: 'Asked for the power log', check: 'No reboots for 24h', confirm: true });
    expect([close.status, close.json.client_notified]).toEqual([200, false]);
    expect((await call('ainok2:alice', id, 'context')).json.ticket.status).toBe('closed');
    expect(sent).toEqual([]);
  }, 200000);
});
