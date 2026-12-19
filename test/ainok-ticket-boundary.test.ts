/** Request boundary and staff-binding separation of the AINOK2 ticket gateway (no database). */
import { InvalidRequest, parseOrgAiBindings, validateAction } from '../src/ainok-ticket-gateway';
import { staffTicketVerifierConfig, type PrivateOrganizationRuntimeBinding } from '../src/organization-runtime';

const key = '0f8fad5b-d9cb-469f-a165-70867728950e';
const base = { idempotency_key: key, version: '1700000000000.-.open.abc' };
const legit: Record<string, Record<string, unknown>> = {
  note: { op: 'note', text: 'Checked logs\nline two' },
  transfer: { op: 'transfer', target: '0123456789abcdef01234567' },
  ai_handoff: { op: 'ai_handoff', goal: 'Find why the router reboots', binding_id: 'synthetic-host', binding_version: 1 },
  resolution_draft: { op: 'resolution_draft', base: 0, cause: '', actions: 'Replaced PSU', check: '' },
  close: { op: 'close', base: 3, cause: 'Power', actions: 'Replaced PSU', check: 'Uptime > 24h', confirm: true },
};
const field = (body: unknown) => { try { validateAction(body); return null; } catch (e) { return (e as InvalidRequest).field; } };

describe('validateAction', () => {
  test.each(Object.entries(legit))('accepts the legitimate %s request unchanged', (_op, fields) => {
    const body = { ...base, ...fields };
    expect(validateAction(JSON.parse(JSON.stringify(body)))).toEqual(body);
  });
  test('accepts the existing limits exactly', () => {
    expect(field({ ...base, op: 'note', text: 'x'.repeat(2000) })).toBeNull();
    expect(field({ ...base, ...legit.resolution_draft, cause: 'c'.repeat(1000), check: 'k'.repeat(1000), actions: 'a'.repeat(2000) })).toBeNull();
    expect(field({ ...base, ...legit.ai_handoff, binding_version: Number.MAX_SAFE_INTEGER })).toBeNull();
  });
  test.each([
    ['array body', [], 'body'], ['null body', null, 'body'], ['string body', 'note', 'body'],
    ['op missing', { ...base, text: 'x' }, 'op'], ['op number', { ...base, op: 1 }, 'op'],
    ['op inherited', { ...base, op: 'toString' }, 'op'],
    ['__proto__ key', JSON.parse(`{"op":"note","idempotency_key":"${key}","version":"v","text":"x","__proto__":{}}`), '__proto__'],
    ['key v1 uuid', { ...base, ...legit.note, idempotency_key: '0f8fad5b-d9cb-169f-a165-70867728950e' }, 'idempotency_key'],
    ['version with space', { ...base, ...legit.note, version: 'a b' }, 'version'],
    ['version too long', { ...base, ...legit.note, version: 'v'.repeat(201) }, 'version'],
    ['text bool', { ...base, op: 'note', text: true }, 'text'],
    ['text object', { ...base, op: 'note', text: { toString: 'x' } }, 'text'],
    ['text NUL', { ...base, op: 'note', text: 'a\u0000' }, 'text'],
    ['target uppercase', { ...base, op: 'transfer', target: '0123456789ABCDEF01234567' }, 'target'],
    ['goal too long', { ...base, ...legit.ai_handoff, goal: 'g'.repeat(2001) }, 'goal'],
    ['binding_id bad', { ...base, ...legit.ai_handoff, binding_id: 'Synthetic' }, 'binding_id'],
    ['binding_version 0', { ...base, ...legit.ai_handoff, binding_version: 0 }, 'binding_version'],
    ['base NaN-like', { ...base, ...legit.resolution_draft, base: 1e300 }, 'base'],
    ['check too long', { ...base, ...legit.resolution_draft, check: 'k'.repeat(1001) }, 'check'],
    ['confirm false', { ...base, ...legit.close, confirm: false }, 'confirm'],
    ['confirm string', { ...base, ...legit.close, confirm: 'true' }, 'confirm'],
    ['field of another op', { ...base, ...legit.note, confirm: true }, 'confirm'],
  ])('rejects %s', (_name, body, expected) => { expect(field(body)).toBe(expected); });
});

describe('staffTicketVerifierConfig', () => {
  const binding = (staff: Partial<PrivateOrganizationRuntimeBinding> = {}): PrivateOrganizationRuntimeBinding => ({
    sourceInstance: 'support-1', audience: 'support-owner', keys: { 'owner-v1': 'o'.repeat(40) }, allowedKeyIds: ['owner-v1'],
    cursorSecret: 'c'.repeat(40), consumeNonce: async () => true,
    centralAuthorizer: { authorize: async () => { throw new Error('unused'); } },
    staffWorkload: { audience: 'ainok2-tickets', keys: { 'staff-v1': 's'.repeat(40) }, allowedKeyIds: ['staff-v1'] },
    staffPrincipals: { 'ainok2:alice': '7000001' }, ...staff });
  test('accepts a separate audience and key', () => {
    expect(staffTicketVerifierConfig(binding())).toMatchObject({ audience: 'ainok2-tickets', allowedKeyIds: ['staff-v1'] });
  });
  test.each([
    ['missing staff workload', { staffWorkload: undefined }],
    ['missing principals', { staffPrincipals: undefined }],
    ['empty principals', { staffPrincipals: {} }],
    ['shared audience', { staffWorkload: { audience: 'support-owner', keys: { 'staff-v1': 's'.repeat(40) }, allowedKeyIds: ['staff-v1'] } }],
    ['shared key id', { staffWorkload: { audience: 'ainok2-tickets', keys: { 'owner-v1': 's'.repeat(40) }, allowedKeyIds: ['owner-v1'] } }],
    ['reused owner key bytes', { staffWorkload: { audience: 'ainok2-tickets', keys: { 'staff-v1': 'o'.repeat(40) }, allowedKeyIds: ['staff-v1'] } }],
    ['reused cursor secret', { staffWorkload: { audience: 'ainok2-tickets', keys: { 'staff-v1': 'c'.repeat(40) }, allowedKeyIds: ['staff-v1'] } }],
    ['key id without key', { staffWorkload: { audience: 'ainok2-tickets', keys: {}, allowedKeyIds: ['staff-v1'] } }],
    ['non-numeric staff id', { staffPrincipals: { 'ainok2:alice': 'alice' } }],
    ['invalid principal', { staffPrincipals: { ' bad': '7000001' } }],
  ])('fails closed on %s', (_name, change) => {
    expect(() => staffTicketVerifierConfig(binding(change as Partial<PrivateOrganizationRuntimeBinding>))).toThrow();
  });
});

describe('per-organization AI binding map', () => {
  const ORG = '3f0e7c9a-1b2c-4d3e-8f4a-5b6c7d8e9f01', ref = { binding_id: 'synthetic-host', binding_version: 1 };
  test('absent map: no organization has AI resources', () => {
    expect(parseOrgAiBindings(undefined, 'support-it-1').size).toBe(0);
  });
  test('entries are bound to the exact OrgRef of this source instance', () => {
    const entry = parseOrgAiBindings({ [ORG]: [ref] }, 'support-it-1').get(ORG)!;
    expect(entry.org).toEqual({ authority: 'support-bot', instance: 'support-it-1', id: ORG });
    expect(entry.refs).toEqual([ref]);
  });
  test.each([
    ['array', [ref]], ['non-uuid org', { 'org-a': [ref] }], ['uppercase org', { [ORG.toUpperCase()]: [ref] }],
    ['refs not a list', { [ORG]: ref }], ['extra field', { [ORG]: [{ ...ref, display_label: 'x' }] }],
    ['bad id', { [ORG]: [{ ...ref, binding_id: 'Bad' }] }], ['bad version', { [ORG]: [{ ...ref, binding_version: 0 }] }],
    ['duplicate', { [ORG]: [ref, ref] }],
  ])('malformed map fails closed: %s', (_name, value) => {
    expect(() => parseOrgAiBindings(value, 'support-it-1')).toThrow();
  });
});
