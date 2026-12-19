/**
 * Cross-repository contract with the AINOK2 client (AINOK spikes/runtime/support_tickets.py).
 * The fixture is byte-identical in both repositories; AINOK checks the same vector with its signer.
 */
import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { createHmacWorkloadVerifier } from '../src/organization-auth';
import { OPERATION_FIELDS, OPERATION_PERMISSIONS, PATH } from '../src/ainok-ticket-gateway';

const raw = fs.readFileSync(path.join(__dirname, 'fixtures/support-ticket-gateway-v1.json'));
const v = JSON.parse(raw.toString('utf8'));

function headers(overrides: Record<string, string> = {}) {
  return { 'x-ainoc-key-id': v.key_id, 'x-ainoc-timestamp': v.timestamp, 'x-ainoc-nonce': v.nonce, 'x-ainoc-actor': v.actor,
    'x-ainoc-audience': v.audience, 'x-ainoc-source-instance': v.source_instance, 'x-ainoc-signature': v.signature, ...overrides };
}
function verifier() {
  const seen = new Set<string>();
  return createHmacWorkloadVerifier({ keys: { [v.key_id]: v.key }, allowedKeyIds: [v.key_id], audience: v.audience,
    sourceInstance: v.source_instance, now: () => Date.parse(v.timestamp),
    consumeNonce: async (k, n) => { if (seen.has(k + n)) return false; seen.add(k + n); return true; } });
}

describe('AINOK2 ticket gateway contract v1', () => {
  test('fixture digest is pinned', () => {
    expect(createHash('sha256').update(raw).digest('hex'))
      .toBe('fc0734f369edc82d5f7fd4608e38784a6d5742bb52f2734d97d91630957a80d6');
    expect(v.schema).toBe('support-ticket-gateway-v1');
  });

  test('the bot verifier accepts the AINOK2 client signature exactly once', async () => {
    const digest = createHash('sha256').update(v.body).digest('hex');
    expect(digest).toBe(v.body_digest);
    const verify = verifier();
    const request = { method: v.method, path: v.path, query: '', headers: headers(), bodyDigest: digest };
    await expect(verify.verify(request)).resolves.toEqual({ principal_ref: v.actor });
    await expect(verify.verify(request)).rejects.toThrow('invalid workload proof');
  });

  test('any change to body, path, actor or audience breaks the signature', async () => {
    const digest = createHash('sha256').update(v.body).digest('hex');
    for (const request of [
      { method: v.method, path: v.path, query: '', headers: headers(), bodyDigest: createHash('sha256').update(v.body + ' ').digest('hex') },
      { method: v.method, path: v.path.replace('/42/', '/43/'), query: '', headers: headers(), bodyDigest: digest },
      { method: v.method, path: v.path, query: '', headers: headers({ 'x-ainoc-actor': 'ainok2:someone-else' }), bodyDigest: digest },
      { method: 'GET', path: v.path, query: '', headers: headers(), bodyDigest: digest },
    ]) await expect(verifier().verify(request)).rejects.toThrow('invalid workload proof');
  });

  test('operation, permission and field manifest match the client', () => {
    expect(PATH.test(v.path)).toBe(true);
    expect(v.read_permission).toBe('tickets.context.read');
    const bot = Object.fromEntries(Object.entries(OPERATION_PERMISSIONS).map(([op, permission]) =>
      [op, { permission, fields: OPERATION_FIELDS[op as keyof typeof OPERATION_FIELDS] }]));
    expect(bot).toEqual(v.operations);
    const body = JSON.parse(v.body);
    expect(Object.keys(body).sort()).toEqual(['idempotency_key', 'op', 'version', ...v.operations[body.op].fields].sort());
  });
});
