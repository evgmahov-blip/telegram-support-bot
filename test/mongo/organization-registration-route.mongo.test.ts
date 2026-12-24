/**
 * POST /internal/v1/organization-registrations against a real, disposable MongoDB (see jest.mongo.config.js).
 * Synthetic data only. Signed requests go through the real mountOrganizationRuntime stack; the organization is
 * written by the unchanged #65 domain into `<ticket>_organizations` of the bot's own connection.
 */
import { createHash, createHmac } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { IncomingMessage, ServerResponse } from 'http';
import { Socket } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import mongoose from 'mongoose';
import { canonicalWorkloadRequest } from '../../src/organization-auth';
import { mountOrganizationRuntime } from '../../src/organization-runtime';
import { createOrganizationRegistrationRouter, OPERATOR, PATH } from '../../src/organization-registration-router';
import {
  createMongooseRegistrationSource, parseRegistrationSpec, SPEC_SCHEMA, verifyRegistration,
} from '../../src/organization-registration';
import { createHmacWorkloadVerifier } from '../../src/organization-auth';

jest.mock('../../src/logger', () => ({ info: jest.fn(), error: jest.fn() }));

const INSTANCE = 'support-it-reg';
const OWNER = '3f2b8c1e-5d4a-4e7b-9c1d-2a6f8e0b4c11';
const OTHER_OWNER = '7a9d0e2f-1b3c-4d5e-8f60-718293a4b5c6';
const REG_KEY = 'r'.repeat(40), OWNER_KEY = 'o'.repeat(40);
const dir = mkdtempSync(join(tmpdir(), 'org-reg-it-'));
let conn: mongoose.Connection;
let tickets: mongoose.Model<any>;
let app: any;
let ticketName: string;
let seq = 0;

function bindingFile(): string {
  const file = join(dir, 'binding.cjs');
  writeFileSync(file, `const seen = new Set();
module.exports = { sourceInstance: ${JSON.stringify(INSTANCE)}, audience: 'support-owner',
  keys: { 'owner-v1': ${JSON.stringify(OWNER_KEY)} }, allowedKeyIds: ['owner-v1'], cursorSecret: ${JSON.stringify('c'.repeat(40))},
  consumeNonce: async (k, n) => { const id = k + ':' + n; if (seen.has(id)) return false; seen.add(id); return true; },
  centralAuthorizer: { authorize: async ({ requested_org }) => ({ allowed: true, principal_enabled: true, rbac_enabled: true,
    denied: false, org_refs: requested_org ? [requested_org] : [], scope_version: 's1' }) },
  orgRegister: { audience: 'support-org-register', keys: { 'org-register-v1': ${JSON.stringify(REG_KEY)} },
    allowedKeyIds: ['org-register-v1'] } };`);
  return file;
}

function sign(method: string, path: string, body: string, actor = OWNER, key = REG_KEY, keyId = 'org-register-v1',
  audience = 'support-org-register') {
  const timestamp = new Date().toISOString(), nonce = `it_nonce_${String(++seq).padStart(16, '0')}`;
  return { 'x-ainoc-key-id': keyId, 'x-ainoc-timestamp': timestamp, 'x-ainoc-nonce': nonce, 'x-ainoc-actor': actor,
    'x-ainoc-audience': audience, 'x-ainoc-source-instance': INSTANCE,
    'x-ainoc-signature': createHmac('sha256', key).update(canonicalWorkloadRequest({ method, path, query: '', actor, audience,
      sourceInstance: INSTANCE, timestamp, nonce, bodyDigest: createHash('sha256').update(body).digest('hex') })).digest('base64url') };
}

function call(target: any, method: string, url: string, headers: Record<string, string>, body = ''): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const socket = new Socket();
    Object.defineProperty(socket, 'remoteAddress', { value: '127.0.0.1' });
    const req = new IncomingMessage(socket);
    req.method = method; req.url = url;
    req.headers = { ...headers, ...(body ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) } : {}) };
    if (body) req.push(body);
    req.push(null);
    const res = new ServerResponse(req);
    res.end = ((chunk: string) => {
      try { resolve({ status: res.statusCode, body: chunk ? JSON.parse(String(chunk)) : null }); } catch (e) { reject(e); }
      return res;
    }) as typeof res.end;
    target.handle(req, res, () => resolve({ status: 404, body: null }));
  });
}

const intent = (name: string, key: string, confirmation = `ws-add-client:${key}`) =>
  ({ display_name: name, idempotency_key: key, owner_confirmation_ref: confirmation });
const post = (body: object, actor = OWNER, target = app) => {
  const raw = JSON.stringify(body);
  return call(target, 'POST', PATH, sign('POST', PATH, raw, actor), raw);
};
async function register(name: string, key: string, actor = OWNER, target = app) {
  const p = await post({ op: 'plan', ...intent(name, key) }, actor, target);
  expect(p.status).toBe(200);
  return { plan: p, apply: await post({ op: 'apply', ...intent(name, key), plan_digest: p.body.plan_digest }, actor, target) };
}
const orgs = () => conn.db!.collection(`${ticketName}_organizations`);

beforeAll(async () => {
  conn = await mongoose.createConnection(process.env.MONGO_URI as string).asPromise();
  ticketName = `regit_${process.pid}_tickets`;
  tickets = conn.model('RegItTicket', new mongoose.Schema({ ticketId: Number }, { strict: false }), ticketName);
  await tickets.create({ ticketId: 1, organization_ref: null });
  app = require('express')();
  mountOrganizationRuntime(app, bindingFile(), tickets);
});
afterAll(async () => {
  await conn.dropDatabase().catch(() => undefined);
  await conn.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => { await orgs().deleteMany({}); await tickets.deleteMany({ ticketId: { $ne: 1 } }); });

describe('add client through the signed private route', () => {
  it('plan shows the index effect, apply writes exactly one record, verify passes and the read API projects it', async () => {
    await orgs().drop().catch(() => undefined);
    const { plan, apply } = await register('Синтетика', 'ws-add-client.it-0000000001');
    expect(plan.body).toMatchObject({ schema_version: 1, op: 'plan', action: 'register' });
    expect(plan.body.writes.filter((w: any) => w.create_index)).toHaveLength(3);
    expect(plan.body.plan.source).toEqual({ authority: 'support-bot', instance: INSTANCE, database: conn.db!.databaseName,
      ticket_collection: ticketName, organization_collection: `${ticketName}_organizations` });
    expect(plan.body.plan.intent.owner_principal_ref).toBe(OWNER);
    expect(apply.status).toBe(200);
    expect(apply.body.outcome).toBe('registered');
    const receipt = apply.body.receipt;
    expect(receipt.org_ref).toMatchObject({ authority: 'support-bot', instance: INSTANCE });
    expect(await orgs().countDocuments()).toBe(1);
    const row: any = await orgs().findOne({});
    expect(row.owner_binding.history).toEqual([expect.objectContaining({ event: 'registered', operator: OPERATOR })]);
    const verify = await post({ op: 'verify', ...intent('Синтетика', 'ws-add-client.it-0000000001') });
    expect(verify.body).toMatchObject({ outcome: 'verified', receipt });
    // The same OrgRef through the existing owner-read API (owner key), without owner binding or principal.
    const read = `/internal/v1/organizations/${receipt.org_ref.id}`;
    const got = await call(app, 'GET', read, sign('GET', read, '', 'workspace:reader', OWNER_KEY, 'owner-v1', 'support-owner'));
    expect(got.status).toBe(200);
    expect(JSON.stringify(got.body)).toContain(receipt.org_ref.id);
    expect(JSON.stringify(got.body)).not.toContain(OWNER);
    expect(JSON.stringify(got.body)).not.toContain('owner_binding');
    // Second plan: no index or insert effect left.
    const again = await post({ op: 'plan', ...intent('Синтетика', 'ws-add-client.it-0000000001') });
    expect(again.body).toMatchObject({ action: 'none', writes: [], receipt });
  });

  it('repeat and 8 parallel confirmations with one key: one record, one receipt', async () => {
    const key = 'ws-add-client.it-0000000002';
    const p = await post({ op: 'plan', ...intent('Параллель', key) });
    const results = await Promise.all(Array.from({ length: 8 }, () =>
      post({ op: 'apply', ...intent('Параллель', key), plan_digest: p.body.plan_digest })));
    expect(results.map((r) => r.status)).toEqual(Array(8).fill(200));
    expect(results.filter((r) => r.body.outcome === 'registered').length).toBe(1);
    expect(new Set(results.map((r) => r.body.receipt.receipt_digest)).size).toBe(1);
    const repeat = await post({ op: 'apply', ...intent('Параллель', key), plan_digest: p.body.plan_digest });
    expect(repeat.body).toMatchObject({ outcome: 'already_registered', receipt: results[0].body.receipt });
    expect(await orgs().countDocuments()).toBe(1);
  });

  it('different keys with one name in parallel: one record, the rest refused', async () => {
    await register('Затравка', 'ws-add-client.it-seed-000001');     // indexes exist, as after the first registration
    const keys = Array.from({ length: 5 }, (_, i) => `ws-add-client.it-race-00000${i}`);
    const plans = await Promise.all(keys.map((k) => post({ op: 'plan', ...intent('Гонка', k) })));
    const applied = await Promise.all(keys.map((k, i) =>
      post({ op: 'apply', ...intent('Гонка', k), plan_digest: plans[i].body.plan_digest })));
    expect(applied.filter((r) => r.status === 200 && r.body.outcome === 'registered')).toHaveLength(1);
    for (const r of applied.filter((x) => x.status !== 200)) {
      expect(r.status).toBe(409);
      expect(['concurrent_conflict', 'ambiguous_name_or_legacy_record']).toContain(r.body.error);
    }
    expect(await orgs().countDocuments({ display_name: 'Гонка' })).toBe(1);
  });

  it('name conflicts: another owner, a legacy record and an archived name are refused without a write', async () => {
    await register('Чужой', 'ws-add-client.it-0000000003', OTHER_OWNER);
    const foreign = await post({ op: 'plan', ...intent('чужой', 'ws-add-client.it-0000000004') });
    expect(foreign).toEqual({ status: 409, body: { schema_version: 1, error: 'foreign_owner' } });
    await orgs().insertOne({ org_ref: { authority: 'support-bot', instance: INSTANCE, id: '11111111-1111-4111-8111-111111111111' },
      owner_version: 2, status: 'active', display_name: 'Старый', service_contact: null, primary_engineer: null,
      backup_engineers: [], substitutes: [] });
    expect((await post({ op: 'plan', ...intent('«Старый»', 'ws-add-client.it-0000000005') })).body.error)
      .toBe('ambiguous_name_or_legacy_record');
    await orgs().insertOne({ org_ref: { authority: 'support-bot', instance: INSTANCE, id: '22222222-2222-4222-8222-222222222222' },
      owner_version: 2, status: 'archived', display_name: 'Архив', service_contact: null, primary_engineer: null,
      backup_engineers: [], substitutes: [] });
    expect((await post({ op: 'plan', ...intent('Архив', 'ws-add-client.it-0000000006') })).body.error)
      .toBe('archived_record_with_same_name');
    expect(await orgs().countDocuments()).toBe(3);
  });

  it('a stale or swapped plan digest and a changed confirmation are refused', async () => {
    const key = 'ws-add-client.it-0000000007';
    const p = await post({ op: 'plan', ...intent('Дайджест', key) });
    expect((await post({ op: 'apply', ...intent('Дайджест', key), plan_digest: 'a'.repeat(64) })).body.error).toBe('plan_digest_mismatch');
    expect((await post({ op: 'apply', ...intent('Дайджест', key, 'ws-add-client:other'), plan_digest: p.body.plan_digest })).body.error)
      .toBe('plan_digest_mismatch');
    expect(await orgs().countDocuments()).toBe(0);
    await post({ op: 'apply', ...intent('Дайджест', key), plan_digest: p.body.plan_digest });
    expect((await post({ op: 'verify', ...intent('Дайджест', key, 'ws-add-client:other') })).body.error).toBe('confirmation_mismatch');
    // Another owner cannot read or continue this registration with the same key.
    expect((await post({ op: 'verify', ...intent('Дайджест', key) }, OTHER_OWNER)).body.error).toBe('foreign_owner');
  });

  it('a ticket of another source instance refuses the whole registration without a write', async () => {
    await tickets.create({ ticketId: 99, organization_ref: { authority: 'support-bot', instance: 'other-instance',
      id: '33333333-3333-4333-8333-333333333333' } });
    expect((await post({ op: 'plan', ...intent('Инстанс', 'ws-add-client.it-0000000008') })).body.error).toBe('foreign_source_instance');
    expect(await orgs().countDocuments()).toBe(0);
  });

  it('lost answer after the insert and an injected post-write verification failure: retry continues, no duplicate', async () => {
    let fault: 'throw' | 'null' | null = 'throw';
    const router = require('express')();
    router.use(createOrganizationRegistrationRouter({ sourceInstance: INSTANCE, ticketModel: tickets,
      workloadVerifier: createHmacWorkloadVerifier({ keys: { 'org-register-v1': REG_KEY }, allowedKeyIds: ['org-register-v1'],
        audience: 'support-org-register', sourceInstance: INSTANCE, consumeNonce: async () => true }),
      sourceFor: (spec) => {
        const real = createMongooseRegistrationSource(conn, spec);
        return { ...real, async findByIdempotencyKey(key: string) {
          const f = fault; fault = null;
          if (f === 'throw') throw new Error('connection reset after write');
          if (f === 'null') return null;
          return real.findByIdempotencyKey(key);
        } };
      } }));
    const lost = await register('Обрыв', 'ws-add-client.it-0000000009', OWNER, router);
    expect(lost.apply).toEqual({ status: 503, body: { schema_version: 1, error: 'source unavailable' } });
    expect(await orgs().countDocuments()).toBe(1);
    const p = await post({ op: 'plan', ...intent('Обрыв', 'ws-add-client.it-0000000009') }, OWNER, router);
    const retry = await post({ op: 'apply', ...intent('Обрыв', 'ws-add-client.it-0000000009'), plan_digest: p.body.plan_digest },
      OWNER, router);
    expect(retry.body.outcome).toBe('already_registered');
    expect((await post({ op: 'verify', ...intent('Обрыв', 'ws-add-client.it-0000000009') }, OWNER, router)).body.outcome).toBe('verified');

    fault = 'null';
    const failed = await register('Проверка', 'ws-add-client.it-0000000010', OWNER, router);
    expect(failed.apply).toEqual({ status: 409, body: { schema_version: 1, error: 'post_write_verification_failed' } });
    const again = await post({ op: 'apply', ...intent('Проверка', 'ws-add-client.it-0000000010'),
      plan_digest: failed.plan.body.plan_digest }, OWNER, router);
    expect(again.body).toMatchObject({ outcome: 'already_registered' });
    expect(await orgs().countDocuments()).toBe(2);
  });

  it('the #65 CLI verification accepts the Workspace record under the same explicit spec', async () => {
    const { apply } = await register('Совместимость', 'ws-add-client.it-0000000011');
    const spec = parseRegistrationSpec({ schema: SPEC_SCHEMA, instance: INSTANCE, database: conn.db!.databaseName,
      ticket_collection: ticketName, organization_collection: `${ticketName}_organizations`, display_name: 'Совместимость',
      idempotency_key: 'ws-add-client.it-0000000011', owner_principal_ref: OWNER,
      owner_confirmation_ref: 'ws-add-client:ws-add-client.it-0000000011' });
    const verified = await verifyRegistration(spec, createMongooseRegistrationSource(conn, spec));
    expect(verified.receipt).toEqual(apply.body.receipt);
  });
});
