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
 * gateway HMAC + central authorization for the human handoff. Test-only: a newline-JSON RPC on a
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
import { executeBridge, bridgeDependencies } from '../../src/ai-engineer-bridge';
import { initializeEngineerIndexes } from '../../src/ai-engineer-store';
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

function runDriver(input: Record<string, unknown>, timeoutMs = 30000) {
  const script = path.join(process.env.AINOK_CONCLUSION_COPY!, 'tests/local_support_conclusion_e2e_driver.py');
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolve, reject) => {
    // Async child: this event loop serves the bridge RPC the child connects to. Minimal env, no network.
    const child = spawn('python3', ['-I', '-B', script], { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH || '/usr/bin:/bin' } });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; }); child.stderr.on('data', (c) => { stderr += c; });
    const timer = setTimeout(() => { stderr += `\n[timeout after ${timeoutMs} ms]`; child.kill('SIGKILL'); }, timeoutMs);
    child.once('error', (e) => { clearTimeout(timer); reject(e); });
    child.once('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
    child.stdin.end(JSON.stringify(input));
  });
}

/** Human handoff through the gateway, then checks via the bridge and the standard worker outbox flush. */
async function summarizingTicket(goal: string) {
  const ticketId = await db.getNextTicketId();
  await db.Supportee.create({ ticketId, userid: `client-${ticketId}`, messenger: 'telegram', status: 'open', name: 'Synthetic client',
    assigned_to: STAFF.alice, organization_ref: orgRef(ORG_A), organization_owner_version: 1 } as any);
  await db.persistTicketMessage(ticketId, 'user', `client-${ticketId}`, 'Router reboots nightly. password: hunter2-secret');
  const ctx = await call('ainok2:alice', ticketId, 'context');
  expect(ctx.status).toBe(200);
  const handoff = await call('ainok2:alice', ticketId, 'actions', { op: 'ai_handoff', idempotency_key: randomUUID(),
    version: ctx.json.ticket.version, goal, binding_id: 'synthetic-host', binding_version: 1 });
  expect(handoff.status).toBe(200);
  const d = bridgeDependencies();
  const claim = await executeBridge('claim-checks', { deployment_scope: SCOPE, claim_id: randomUUID() }, d) as any;
  expect(claim.task.ticket_id).toBe(ticketId);
  const now = Date.now();
  await executeBridge('publish-checks', { deployment_scope: SCOPE, ticket_id: ticketId, request_id: claim.task.request_id,
    claim_id: claim.claim_id, revision: 1, authority_digest: claim.task.authority_digest, policy_fingerprint: claim.task.policy_fingerprint,
    result: { status: 'partial', facts: [{ ref: 'check-1', check_id: 'host-info-v1', observed_at: now,
      values: { reachable: true, uptime_seconds: null } }], unknowns: ['Uptime was unavailable.'], completed_at: now,
    execution_allowed: false } }, d);
  await new EngineerWorker().tick();
  const job = (await db.Supportee.findOne({ ticketId }).lean() as any).ai_engineer;
  expect([job.state, job.projection_pending]).toEqual(['summarizing', null]);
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
  test('native runner claims, revalidates, invokes the synthetic model once and publishes; client is never contacted', async () => {
    const id = await summarizingTicket('Find why the router reboots');
    const claimId = randomUUID();
    const run = await runDriver({ socket: bridgeSocket, scope: SCOPE, claim_id: claimId, content: 'valid' });
    expect({ code: run.code, signal: run.signal, stderr: run.stderr }).toEqual({ code: 0, signal: null, stderr: '' });
    const out = JSON.parse(run.stdout);
    expect(out.outcome).toMatchObject({ status: 'published', ticket_id: id, model_invoked: true });
    expect(out.operations).toEqual(['claim-summarizer', 'summarizer-status', 'summarizer-status', 'publish-conclusion']);
    expect(rpcOperations).toEqual(out.operations);
    expect(out.model_sends).toBe(1);

    const job = (await db.Supportee.findOne({ ticketId: id }).lean() as any).ai_engineer;
    expect(job.state).toBe('awaiting_operator');
    expect(job.summarizer).toBeNull();
    expect(job.summarizer_receipt).toBe(claimId);
    expect(job.conclusion).toEqual(out.conclusion);
    expect(out.outcome.request_id).toBe(job.request_id);
    // Standard audit outbox: flushed by the existing worker, exactly once.
    await new EngineerWorker().tick();
    expect((await db.Supportee.findOne({ ticketId: id }).lean() as any).ai_engineer.projection_pending).toBeNull();
    expect(await db.AnalyticsEvent.countDocuments({ ticketId: id, type: 'ai.conclusion_created' })).toBe(1);
    const ctx = await call('ainok2:alice', id, 'context');
    expect(ctx.json.ai_engineer.state).toBe('awaiting_operator');
    expect(ctx.json.ai_engineer.customer_reply_draft).toEqual({ text: out.conclusion.customer_reply_draft, sent_to_client: false });

    // A second pass finds nothing to do: no claim, no model effect.
    const again = await runDriver({ socket: bridgeSocket, scope: SCOPE, claim_id: randomUUID(), content: 'valid' });
    expect(again.code).toBe(0);
    expect(JSON.parse(again.stdout)).toMatchObject({ outcome: { status: 'idle' }, model_sends: 0, operations: ['claim-summarizer'] });
    expect((await db.Supportee.findOne({ ticketId: id }).lean() as any).ai_engineer.state).toBe('awaiting_operator');
    expect(sent).toEqual([]);
  });

  test('invalid model output ends as fail-conclusion model_output_invalid in the real store', async () => {
    const id = await summarizingTicket('Check the reboot again');
    const claimId = randomUUID();
    const run = await runDriver({ socket: bridgeSocket, scope: SCOPE, claim_id: claimId, content: 'invalid' });
    expect({ code: run.code, signal: run.signal, stderr: run.stderr }).toEqual({ code: 0, signal: null, stderr: '' });
    const out = JSON.parse(run.stdout);
    expect(out.outcome).toMatchObject({ status: 'failed', ticket_id: id, code: 'support_local_output_invalid' });
    expect(out.operations).toEqual(['claim-summarizer', 'summarizer-status', 'summarizer-status', 'fail-conclusion']);
    expect(out.model_sends).toBe(1);
    const job = (await db.Supportee.findOne({ ticketId: id }).lean() as any).ai_engineer;
    expect([job.state, job.failure_code, job.conclusion ?? null, job.summarizer_receipt]).toEqual(['failed', 'model_output_invalid', null, claimId]);
    expect(sent).toEqual([]);
  });
});
