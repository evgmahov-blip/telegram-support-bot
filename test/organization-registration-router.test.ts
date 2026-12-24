/**
 * Boundary of POST /internal/v1/organization-registrations on the real Express stack of mountOrganizationRuntime:
 * channel separation (own audience/key), exact signed bytes, single-use nonce, signed actor as the only owner,
 * strict body, unchanged GET-only read router. Effects on a real MongoDB: test/mongo/organization-registration-route.mongo.test.ts.
 */
import { createHash, createHmac } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { IncomingMessage, ServerResponse } from 'http';
import { Socket } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { canonicalWorkloadRequest } from '../src/organization-auth';
import * as log from '../src/logger';
import { mountOrganizationRuntime, registrationVerifierConfig } from '../src/organization-runtime';
import { parseRegistrationRequest, PATH } from '../src/organization-registration-router';

jest.mock('../src/logger', () => ({ info: jest.fn(), error: jest.fn() }));

const OWNER = '3f2b8c1e-5d4a-4e7b-9c1d-2a6f8e0b4c11';
const INSTANCE = 'test-owner';
const KEYS = { owner: 'o'.repeat(40), staff: 's'.repeat(40), reg: 'r'.repeat(40), cursor: 'c'.repeat(40) };
const dir = mkdtempSync(join(tmpdir(), 'org-reg-binding-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function bindingFile(name: string, orgRegister: unknown): string {
  const file = join(dir, `${name}.cjs`);
  writeFileSync(file, `const seen = new Set();
module.exports = { sourceInstance: ${JSON.stringify(INSTANCE)}, audience: 'support-owner',
  keys: { 'owner-v1': ${JSON.stringify(KEYS.owner)} }, allowedKeyIds: ['owner-v1'], cursorSecret: ${JSON.stringify(KEYS.cursor)},
  consumeNonce: async (k, n) => { const id = k + ':' + n; if (seen.has(id)) return false; seen.add(id); return true; },
  centralAuthorizer: { authorize: async () => ({ allowed: true, principal_enabled: true, rbac_enabled: true, denied: false,
    org_refs: [], scope_version: 's1' }) },
  staffWorkload: { audience: 'ainok2-tickets', keys: { 'staff-v1': ${JSON.stringify(KEYS.staff)} }, allowedKeyIds: ['staff-v1'] },
  staffPrincipals: { 'staff:a': '1' },
  ${orgRegister === undefined ? '' : `orgRegister: ${JSON.stringify(orgRegister)},`} };`);
  return file;
}
const REG = { audience: 'support-org-register', keys: { 'org-register-v1': KEYS.reg }, allowedKeyIds: ['org-register-v1'] };

function mount(modulePath: string) {
  const express = require('express');
  const app = express();
  const ticketModel: any = { collection: { name: 'tickets' }, db: { models: {}, model: jest.fn(() => ({})) } };
  mountOrganizationRuntime(app, modulePath, ticketModel);
  return app;
}

let n = 0;
function sign(method: string, path: string, body: string, o: Partial<{ key: string; keyId: string; audience: string; actor: string;
    instance: string; nonce: string; timestamp: string; query: string }> = {}) {
  const timestamp = o.timestamp ?? new Date().toISOString();
  const nonce = o.nonce ?? `nonce_${String(++n).padStart(16, '0')}`;
  const actor = o.actor ?? OWNER, audience = o.audience ?? REG.audience, instance = o.instance ?? INSTANCE;
  const keyId = o.keyId ?? 'org-register-v1';
  return {
    'x-ainoc-key-id': keyId, 'x-ainoc-timestamp': timestamp, 'x-ainoc-nonce': nonce, 'x-ainoc-actor': actor,
    'x-ainoc-audience': audience, 'x-ainoc-source-instance': instance,
    'x-ainoc-signature': createHmac('sha256', o.key ?? KEYS.reg).update(canonicalWorkloadRequest({ method, path,
      query: o.query ?? '', actor, audience, sourceInstance: instance, timestamp, nonce,
      bodyDigest: createHash('sha256').update(body).digest('hex') })).digest('base64url'),
  };
}

function call(app: any, method: string, url: string, headers: Record<string, string>, body = ''): Promise<{ status: number; body: any }> {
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
    app.handle(req, res, () => resolve({ status: 404, body: null }));
  });
}

const plan = (over: Record<string, unknown> = {}) => JSON.stringify({ op: 'plan', display_name: 'Синтетика',
  idempotency_key: 'ws-add-client.0000000000000001', owner_confirmation_ref: 'ws-add-client:confirm-1', ...over });

describe('registration channel separation', () => {
  it.each([
    ['missing', undefined],
    ['shared owner audience', { ...REG, audience: 'support-owner' }],
    ['shared staff audience', { ...REG, audience: 'ainok2-tickets' }],
    ['shared owner key id', { ...REG, keys: { 'owner-v1': KEYS.reg }, allowedKeyIds: ['owner-v1'] }],
    ['shared staff key id', { ...REG, keys: { 'staff-v1': KEYS.reg }, allowedKeyIds: ['staff-v1'] }],
    ['reused owner key bytes', { ...REG, keys: { 'org-register-v1': KEYS.owner } }],
    ['reused cursor bytes', { ...REG, keys: { 'org-register-v1': KEYS.cursor } }],
    ['reused staff bytes', { ...REG, keys: { 'org-register-v1': KEYS.staff } }],
    ['short key', { ...REG, keys: { 'org-register-v1': 'x'.repeat(8) } }],
  ])('%s: only the registration route closes (503); the read router keeps its own answers', async (name, reg) => {
    const app = mount(bindingFile(`b-${name.replace(/ /g, '-')}`, reg));
    const body = plan();
    expect((await call(app, 'POST', PATH, sign('POST', PATH, body), body)).status).toBe(503);
    expect((await call(app, 'GET', '/internal/v1/organizations', {})).status).toBe(401);
    expect((await call(app, 'POST', '/internal/v1/organizations', {})).status).toBe(405);
  });

  it('the config check refuses every shared audience, id or material', () => {
    const base: any = { sourceInstance: INSTANCE, audience: 'support-owner', keys: { 'owner-v1': KEYS.owner },
      allowedKeyIds: ['owner-v1'], cursorSecret: KEYS.cursor, consumeNonce: async () => true,
      centralAuthorizer: { authorize: async () => ({}) } };
    expect(registrationVerifierConfig({ ...base, orgRegister: REG })).toMatchObject({ audience: REG.audience,
      allowedKeyIds: ['org-register-v1'], sourceInstance: INSTANCE });
    expect(() => registrationVerifierConfig(base)).toThrow();
    expect(() => registrationVerifierConfig({ ...base, orgRegister: { ...REG, allowedKeyIds: [] } })).toThrow();
    expect(() => registrationVerifierConfig({ ...base, orgRegister: { ...REG, allowedKeyIds: ['org-register-v1', 'missing'] } })).toThrow();
  });
});

describe('signed route with a valid registration binding', () => {
  const app = mount(bindingFile('valid', REG));
  // The fake ticket model has no open connection: a request that passes every check answers 503 before any read.
  const passes = 503;

  it('accepts only its own key and audience; other channels are 401 and old routes keep 401/405', async () => {
    const body = plan();
    expect((await call(app, 'POST', PATH, sign('POST', PATH, body), body))).toEqual({ status: passes,
      body: { schema_version: 1, error: 'source unavailable' } });
    for (const other of [
      { key: KEYS.owner, keyId: 'owner-v1', audience: 'support-owner' },
      { key: KEYS.staff, keyId: 'staff-v1', audience: 'ainok2-tickets' },
      { key: KEYS.owner, keyId: 'owner-v1' },
      { key: KEYS.reg, keyId: 'org-register-v1', audience: 'support-owner' },
      { key: KEYS.cursor, keyId: 'org-register-v1' },
    ]) expect((await call(app, 'POST', PATH, sign('POST', PATH, body, other), body)).status).toBe(401);
    // The registration key opens nothing else.
    expect((await call(app, 'GET', '/internal/v1/organizations', sign('GET', '/internal/v1/organizations', ''))).status).toBe(401);
    const old = '/internal/v1/organizations';
    expect((await call(app, 'POST', old, sign('POST', old, body), body)).status).toBe(405);
    const ticket = '/internal/v1/organizations/3f2b8c1e-5d4a-4e7b-9c1d-2a6f8e0b4c11/tickets/1/actions';
    expect((await call(app, 'POST', ticket, sign('POST', ticket, body), body)).status).toBe(401);
  });

  it('binds body, actor, instance, time and nonce', async () => {
    const body = plan();
    const headers = sign('POST', PATH, body);
    expect((await call(app, 'POST', PATH, headers, body)).status).toBe(passes);
    expect((await call(app, 'POST', PATH, headers, body)).status).toBe(401);                       // nonce replay
    const tampered = plan({ display_name: 'Другое имя' });
    expect((await call(app, 'POST', PATH, sign('POST', PATH, body), tampered)).status).toBe(401);  // body swap
    const swapped = { ...sign('POST', PATH, body), 'x-ainoc-actor': '7a9d0e2f-1b3c-4d5e-8f60-718293a4b5c6' };
    expect((await call(app, 'POST', PATH, swapped, body)).status).toBe(401);                       // actor swap
    expect((await call(app, 'POST', PATH, sign('POST', PATH, body, { instance: 'other-instance' }), body)).status).toBe(401);
    const old = new Date(Date.now() - 10 * 60_000).toISOString();
    expect((await call(app, 'POST', PATH, sign('POST', PATH, body, { timestamp: old }), body)).status).toBe(401);
    expect((await call(app, 'POST', PATH, sign('POST', '/internal/v1/organizations', body), body)).status).toBe(401);
  });

  it('the owner is only the signed Workspace UUIDv4 actor; the body cannot name owner, instance or source', async () => {
    const body = plan();
    expect((await call(app, 'POST', PATH, sign('POST', PATH, body, { actor: 'workspace:test-user' }), body)))
      .toEqual({ status: 403, body: { schema_version: 1, error: 'forbidden' } });
    expect((await call(app, 'POST', PATH, sign('POST', PATH, body, { actor: OWNER.toUpperCase() }), body)).status).toBe(403);
    for (const extra of [{ owner_principal_ref: OWNER }, { instance: INSTANCE }, { database: 'x' }, { ticket_collection: 'x' },
      { plan_digest: 'a'.repeat(64) }, { op: 'rollback' }, { op: 'apply' }, { display_name: 5 }]) {
      const b = plan(extra);
      expect((await call(app, 'POST', PATH, sign('POST', PATH, b), b))).toEqual({ status: 400,
        body: { schema_version: 1, error: 'invalid_request' } });
    }
    expect((await call(app, 'POST', PATH, sign('POST', PATH, 'not json'), 'not json')).status).toBe(400);
  });

  it('only POST on the exact path, without a query', async () => {
    expect((await call(app, 'GET', PATH, sign('GET', PATH, ''))).status).toBe(405);
    const body = plan();
    expect((await call(app, 'POST', PATH + '?x=1', sign('POST', PATH, body, { query: 'x=1' }), body)).status).toBe(400);
    expect((await call(app, 'POST', PATH + '/x', sign('POST', PATH + '/x', body), body)).status).toBe(405);
  });

  it('audit lines carry fixed codes only', () => {
    const lines = (log.info as jest.Mock).mock.calls.map((c) => String(c[0]));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).toMatch(/^organization-registration op=[a-z-]+ outcome=[a-z_]+$/);
      expect(line).not.toContain(OWNER);
      expect(line).not.toContain('Синтетика');
    }
  });
});

describe('strict request body', () => {
  it.each([
    [{ op: 'plan', display_name: 'a', idempotency_key: 'k', owner_confirmation_ref: 'c' }, 'plan'],
    [{ op: 'verify', display_name: 'a', idempotency_key: 'k', owner_confirmation_ref: 'c' }, 'verify'],
    [{ op: 'apply', display_name: 'a', idempotency_key: 'k', owner_confirmation_ref: 'c', plan_digest: 'd' }, 'apply'],
  ])('accepts exactly the op fields', (body, op) => {
    expect(parseRegistrationRequest(Buffer.from(JSON.stringify(body))).op).toBe(op);
  });
  it.each([[[]], [null], [{ op: 'plan' }], [{ op: 'apply', display_name: 'a', idempotency_key: 'k', owner_confirmation_ref: 'c' }],
    [{ op: 'plan', display_name: 'a', idempotency_key: 'k', owner_confirmation_ref: ['c'] }]])('refuses %j', (body) => {
    expect(() => parseRegistrationRequest(Buffer.from(JSON.stringify(body)))).toThrow('invalid_request');
  });
});
