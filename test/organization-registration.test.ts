import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { types } from 'node:util';
import mongoose from 'mongoose';
import { createOrganizationModel, OrganizationSchema } from '../src/organization-model';
import { createMongooseOrganizationRepository } from '../src/organization-repository';
import { projectOrganization } from '../src/organization-router';
import {
  applyRegistration, applyRollback, canonicalJson, checkRuntimeBinding, databaseFromMongoUri, hasUnsafeText, nameKey,
  parseRegistrationSpec, planRegistration, planRollback, readProtectedSpecFile, readTrustedInstanceFile, RegistrationError,
  SPEC_SCHEMA, TRUSTED_INSTANCE_SCHEMA, verifyRegistration,
  type ExistingIndex, type RegistrationSource, type RegistrationSpec,
} from '../src/organization-registration';
import { parseArgs, runCli, TRUSTED_INSTANCE_ENV, type CliDeps } from '../src/organization-register-cli';

// All data below is synthetic. Owners are canonical UUIDv4 values, as issued by Workspace
// (principal_ref = str(uuid.uuid4())), and must be stored and returned unchanged.
const OWNER_A = '3f2b8c1e-5d4a-4e7b-9c1d-2a6f8e0b4c11';
const OWNER_B = '7a9d0e2f-1b3c-4d5e-8f60-718293a4b5c6';
const OWNER_OTHER = 'c0ffee00-1234-4abc-a987-0123456789ab';
const OWNER_INTRUDER = 'deadbeef-0000-4000-b000-00000000beef';
const RLO = String.fromCharCode(0x202e);
const LINE_SEPARATOR = String.fromCharCode(0x2028);

const RAW_SPEC = {
  schema: SPEC_SCHEMA, instance: 'synthetic-core', database: 'synthetic_db',
  ticket_collection: 'synthetic_tickets', organization_collection: 'synthetic_tickets_organizations',
  display_name: 'Синтетика', idempotency_key: 'synthetic-registration-0001',
  owner_principal_ref: OWNER_A, owner_confirmation_ref: 'synthetic-confirmation-1',
};
const spec = (over: Partial<RegistrationSpec> = {}): RegistrationSpec => parseRegistrationSpec({ ...RAW_SPEC, ...over });
const ORG_COLLECTION = RAW_SPEC.organization_collection;
let uuidCounter = 0;
const ctx = (operator = 'synthetic-operator') => ({
  now: () => Date.parse('2026-12-15T10:00:00.000Z'),
  uuid: () => `00000000-0000-4000-8000-${String(++uuidCounter).padStart(12, '0')}`,
  operator,
});

const unopened = mongoose.createConnection();
const Model = createOrganizationModel({ collection: { name: 'synthetic_tickets' }, db: unopened } as any);

const clone = <T>(v: T): T => structuredClone(v);
function getPath(obj: any, path: string): any { return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj); }
function matches(row: any, filter: Record<string, unknown>): boolean {
  return Object.entries(filter).every(([k, v]) => {
    const got = getPath(row, k);
    if (v && typeof v === 'object' && !Array.isArray(v) && !types.isDate(v) && '$size' in (v as any)) {
      return Array.isArray(got) && got.length === (v as any).$size;
    }
    return canonicalJson(got ?? null) === canonicalJson(v);
  });
}
function copyPath(src: any, dst: any, parts: string[]): void {
  if (src == null || typeof src !== 'object') return;
  const [head, ...rest] = parts;
  if (!(head in src)) return;
  if (!rest.length) { dst[head] = clone(src[head]); return; }
  const v = src[head];
  if (Array.isArray(v)) { dst[head] = dst[head] ?? v.map(() => ({})); v.forEach((item, i) => copyPath(item, dst[head][i], rest)); }
  else if (v && typeof v === 'object') { dst[head] = dst[head] ?? {}; copyPath(v, dst[head], rest); }
}
function applyProjection(doc: any, projection: Record<string, number>): any {
  const out: any = {};
  for (const [path, on] of Object.entries(projection)) if (on === 1) copyPath(doc, out, path.split('.'));
  return out;
}

function fakeSource(init: { orgs?: any[]; tickets?: any[]; collections?: string[]; indexes?: ExistingIndex[]; database?: string } = {}) {
  const state = {
    database: init.database ?? 'synthetic_db',
    collections: new Set(init.collections ?? ['synthetic_tickets', ...(init.orgs?.length || init.indexes?.length ? [ORG_COLLECTION] : [])]),
    orgs: (init.orgs ?? []).map(clone),
    tickets: init.tickets ?? [],
    indexes: (init.indexes ?? []).map(clone) as ExistingIndex[],
    writes: [] as string[],
    beforeInsert: undefined as undefined | (() => Promise<void>),
    projections: [] as any[],
  };
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const duplicate = (doc: any) => state.indexes.filter((i) => i.unique).some((index) => {
    const paths = Object.keys(index.key);
    const partial = (index.partialFilterExpression ?? {}) as Record<string, any>;
    const applies = (d: any) => Object.entries(partial).every(([p, cond]) => cond?.$type !== 'string' || typeof getPath(d, p) === 'string');
    if (!applies(doc)) return false;
    const tuple = canonicalJson(paths.map((p) => getPath(doc, p) ?? null));
    return state.orgs.some((o) => applies(o) && canonicalJson(paths.map((p) => getPath(o, p) ?? null)) === tuple);
  });
  const organizationModel: any = {
    findOne: (query: any, projection: any) => {
      state.projections.push(projection);
      const row = state.orgs.find((o) => Object.entries(query).every(([k, v]) => getPath(o, k) === v));
      return { lean: () => ({ exec: async () => (row ? applyProjection(row, projection) : null) }) };
    },
  };
  const source: RegistrationSource = {
    databaseName: () => state.database,
    organizationCollectionName: () => ORG_COLLECTION,
    async collectionNames() { await tick(); return [...state.collections]; },
    async findOrganizations(limit) { await tick(); return state.orgs.slice(0, limit).map(clone); },
    async findByIdempotencyKey(key) { await tick(); const r = state.orgs.find((o) => o.owner_binding?.idempotency_key === key); return r ? clone(r) : null; },
    async countTicketsOutsideInstance(instance) {
      return state.tickets.filter((t) => t.organization_ref && typeof t.organization_ref === 'object' &&
        (t.organization_ref.authority !== 'support-bot' || t.organization_ref.instance !== instance)).length;
    },
    async countTicketsReferencing(ref) { return state.tickets.filter((t) => t.organization_ref?.id === ref.id).length; },
    async listOrganizationIndexes() { return state.indexes.map(clone); },
    async createOrganizationIndex(index) {
      await tick();
      state.collections.add(ORG_COLLECTION);
      if (state.indexes.some((i) => canonicalJson(Object.entries(i.key)) === canonicalJson(Object.entries(index.key)))) return;
      state.writes.push('index'); state.indexes.push(clone(index));
    },
    async insertOrganization(doc) {
      if (state.beforeInsert) await state.beforeInsert();
      await new Model(doc).validate();
      if (duplicate(doc)) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
      state.collections.add(ORG_COLLECTION); state.writes.push('insert'); state.orgs.push(clone(doc));
    },
    async archiveIfUnchanged(filter, event) {
      await tick();
      // Atomic in the fake as in MongoDB: match and change happen in one synchronous step.
      const row = state.orgs.find((o) => matches(o, filter));
      if (!row) return null;
      row.status = 'archived'; row.owner_version += 1; row.updated_at = event.at; row.owner_binding.history.push(clone(event));
      state.writes.push('archive');
      return clone(row);
    },
    async readPublicProjection(ref) {
      return createMongooseOrganizationRepository({ organizationModel, ticketModel: {} as any, registeredInstance: 'synthetic-core' }).getOrganization(ref);
    },
  };
  return { source, state };
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try { await promise; } catch (error) { if (error instanceof RegistrationError) return error.code; throw error; }
  throw new Error('expected refusal');
}
async function registered(s = spec(), fake = fakeSource()) {
  const plan = await planRegistration(s, fake.source);
  const applied = await applyRegistration(s, fake.source, plan.plan_digest, ctx());
  return { fake, plan, applied };
}
const legacyOrg = (over: any = {}) => ({
  org_ref: { authority: 'support-bot', instance: 'synthetic-core', id: '11111111-1111-4111-8111-111111111111' },
  owner_version: 3, status: 'active', display_name: 'Другая синтетика', service_contact: null, primary_engineer: null,
  backup_engineers: [], substitutes: [], ...over,
});

describe('registration spec', () => {
  it('accepts a complete synthetic spec and keeps the owner UUID unchanged', () => {
    expect(spec()).toEqual(RAW_SPEC);
    expect(spec().owner_principal_ref).toBe(OWNER_A);
  });

  it.each([
    ['123456789'],
    ['telegram:42'],
    [`workspace:${OWNER_A}`],
    [OWNER_A.toUpperCase()],
    [` ${OWNER_A}`],
    ['3f2b8c1e-5d4a-1e7b-9c1d-2a6f8e0b4c11'], // version 1
    ['3f2b8c1e-5d4a-4e7b-7c1d-2a6f8e0b4c11'], // wrong variant
    ['00000000-0000-0000-0000-000000000000'],
    ['3f2b8c1e5d4a4e7b9c1d2a6f8e0b4c11'],
    ['Синтетика'],
  ])('rejects non-Workspace owner principal %s', (owner) => {
    expect(() => parseRegistrationSpec({ ...RAW_SPEC, owner_principal_ref: owner })).toThrow('owner_principal_ref_not_workspace_uuid4');
  });

  it.each([
    [{ extra: 1 }, 'spec_fields'],
    [{ schema: 'v0' }, 'spec_schema'],
    [{ organization_collection: 'other_organizations' }, 'spec_organization_collection'],
    [{ display_name: `Синте${RLO}тика` }, 'spec_display_name'],
    [{ display_name: `Синте${LINE_SEPARATOR}тика` }, 'spec_display_name'],
    [{ display_name: ' Синтетика' }, 'spec_display_name'],
    [{ idempotency_key: 'short' }, 'spec_idempotency_key'],
    [{ database: 'db/other' }, 'spec_database'],
    [{ ticket_collection: 'system.users', organization_collection: 'system.users_organizations' }, 'spec_ticket_collection'],
  ])('rejects invalid field %#', (over, code) => {
    expect(() => parseRegistrationSpec({ ...RAW_SPEC, ...over })).toThrow(code as string);
  });

  it('canonicalizes Dates after structuredClone (possibly another realm) as ISO strings', () => {
    const original = new Date('2026-12-15T10:00:00.000Z');
    const cloned = structuredClone({ at: original, nested: [{ at: original }] });
    expect(types.isDate(cloned.at)).toBe(true);
    expect(canonicalJson(cloned)).toBe('{"at":"2026-12-15T10:00:00.000Z","nested":[{"at":"2026-12-15T10:00:00.000Z"}]}');
    expect(canonicalJson(cloned.at)).toBe(canonicalJson(original));
    expect(canonicalJson(new Date('2026-12-15T10:00:00.001Z'))).not.toBe(canonicalJson(cloned.at));
  });

  it('detects unsafe code points and normalizes names for ambiguity checks', () => {
    expect(hasUnsafeText('Мост')).toBe(false);
    expect(hasUnsafeText(`Мост${String.fromCharCode(0x2029)}`)).toBe(true);
    expect(hasUnsafeText(`Мост${String.fromCharCode(0xfeff)}`)).toBe(true);
    expect(nameKey('«Мост»')).toBe(nameKey('мост'));
    expect(nameKey('Мёст  ')).toBe(nameKey('мест'));
    expect(nameKey('Мост')).not.toBe(nameKey('Мосты'));
  });
});

describe('protected local files', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'org-reg-test-')); chmodSync(dir, 0o700); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name: string, mode: number, body: string) => {
    const file = join(dir, name); writeFileSync(file, body); chmodSync(file, mode); return file;
  };

  it('reads an owner-only spec file and returns its hash and identity', () => {
    const loaded = readProtectedSpecFile(write('spec.json', 0o600, JSON.stringify(RAW_SPEC)));
    expect(loaded.spec.owner_principal_ref).toBe(OWNER_A);
    expect(loaded.spec_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(loaded.file_id).toMatch(/^\d+:\d+$/);
  });

  it('rejects group/other readable files, symlinks, relative paths, unprotected directories and bad JSON', () => {
    expect(() => readProtectedSpecFile(write('spec.json', 0o644, JSON.stringify(RAW_SPEC)))).toThrow('spec_file_not_protected');
    const target = write('spec.json', 0o600, JSON.stringify(RAW_SPEC));
    const link = join(dir, 'link.json'); symlinkSync(target, link);
    expect(() => readProtectedSpecFile(link)).toThrow('spec_unreadable_or_symlink');
    expect(() => readProtectedSpecFile('spec.json')).toThrow('spec_path_not_absolute');
    expect(() => readProtectedSpecFile(write('bad.json', 0o600, '{oops'))).toThrow('spec_invalid_json');
    chmodSync(dir, 0o770);
    expect(() => readProtectedSpecFile(target)).toThrow('spec_directory_not_protected');
  });

  it('reads the separately trusted instance file strictly', () => {
    const good = write('trusted.json', 0o600, JSON.stringify({ schema: TRUSTED_INSTANCE_SCHEMA, instance: 'synthetic-core' }));
    expect(readTrustedInstanceFile(good)).toMatchObject({ instance: 'synthetic-core' });
    const extra = write('extra.json', 0o600, JSON.stringify({ schema: TRUSTED_INSTANCE_SCHEMA, instance: 'synthetic-core', note: 1 }));
    expect(() => readTrustedInstanceFile(extra)).toThrow('trusted_instance_invalid');
    const open = write('open.json', 0o640, JSON.stringify({ schema: TRUSTED_INSTANCE_SCHEMA, instance: 'synthetic-core' }));
    expect(() => readTrustedInstanceFile(open)).toThrow('trusted_instance_file_not_protected');
  });
});

describe('runtime binding preflight', () => {
  const ok = { mongoUri: 'mongodb://synthetic-user:synthetic-secret@synthetic-host:27017/synthetic_db?authSource=admin',
    mongoCollection: 'synthetic_tickets', trustedInstance: { instance: 'synthetic-core', file_id: '1:2' }, specFileId: '1:1',
    pluralize: (n: string) => (n.endsWith('s') ? n : `${n}s`) };

  it('parses the database from MONGO_URI without overriding it', () => {
    expect(databaseFromMongoUri(ok.mongoUri)).toBe('synthetic_db');
    expect(databaseFromMongoUri('mongodb+srv://u:p@synthetic.cluster/synthetic_db?retryWrites=true')).toBe('synthetic_db');
    expect(() => databaseFromMongoUri('mongodb://synthetic-host:27017/')).toThrow('mongo_uri_database_missing');
    expect(() => databaseFromMongoUri('mongodb://synthetic-host:27017')).toThrow('mongo_uri_database_missing');
  });

  it('accepts an exact binding', () => {
    expect(() => checkRuntimeBinding(spec(), ok)).not.toThrow();
  });

  it.each([
    [{ mongoUri: undefined }, 'mongo_uri_env_missing'],
    [{ mongoUri: 'mongodb://synthetic-host:27017/other_db' }, 'mongo_uri_database_mismatch'],
    [{ mongoUri: 'mongodb://synthetic-host:27017' }, 'mongo_uri_database_missing'],
    [{ mongoCollection: undefined }, 'mongo_collection_env_missing'],
    [{ mongoCollection: 'synthetic_ticket' }, 'ticket_collection_binding_mismatch'],
    [{ pluralize: (n: string) => `${n}x` }, 'ticket_collection_pluralized'],
    [{ trustedInstance: { instance: 'other-core', file_id: '1:2' } }, 'instance_not_trusted'],
    [{ trustedInstance: { instance: 'synthetic-core', file_id: '1:1' } }, 'trusted_instance_must_be_separate_file'],
  ])('refuses binding %#', (over, code) => {
    expect(() => checkRuntimeBinding(spec(), { ...ok, ...(over as any) })).toThrow(code);
  });
});

describe('plan and apply', () => {
  it('plans without any write and with a deterministic digest', async () => {
    const fake = fakeSource();
    const a = await planRegistration(spec(), fake.source);
    const b = await planRegistration(spec(), fake.source);
    expect(a.action).toBe('register');
    expect(a.plan_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(a.plan_digest).toBe(b.plan_digest);
    expect(a.index_status.map((i) => i.status)).toEqual(['missing', 'missing', 'missing']);
    expect(fake.state.writes).toEqual([]);
    expect(fake.state.collections.has(ORG_COLLECTION)).toBe(false);
  });

  it('digest binds the owner', async () => {
    const fake = fakeSource();
    const a = await planRegistration(spec(), fake.source);
    const b = await planRegistration(spec({ owner_principal_ref: OWNER_B }), fake.source);
    expect(a.plan_digest).not.toBe(b.plan_digest);
    expect(await refusal(applyRegistration(spec({ owner_principal_ref: OWNER_B }), fake.source, a.plan_digest, ctx())))
      .toBe('plan_digest_mismatch');
    expect(fake.state.writes).toEqual([]);
  });

  it('refuses apply without a valid confirmed digest', async () => {
    const fake = fakeSource();
    expect(await refusal(applyRegistration(spec(), fake.source, 'f'.repeat(64), ctx()))).toBe('plan_digest_mismatch');
    await expect(applyRegistration(spec(), fake.source, 'not-a-digest', ctx())).rejects.toMatchObject({ kind: 'input', code: 'plan_digest_invalid' });
    expect(fake.state.writes).toEqual([]);
  });

  it('creates indexes and one validated record with the owner UUID unchanged in binding and receipt', async () => {
    const unrelated = legacyOrg();
    const fake = fakeSource({ orgs: [unrelated] });
    const { plan, applied } = await registered(spec(), fake);
    expect(applied.outcome).toBe('registered');
    expect(fake.state.writes).toEqual(['index', 'index', 'index', 'insert']);
    expect(fake.state.orgs).toHaveLength(2);
    expect(fake.state.orgs[0]).toEqual(unrelated);
    const row = fake.state.orgs[1];
    expect(row).toMatchObject({ owner_version: 1, status: 'active', display_name: 'Синтетика',
      owner_binding: { owner_principal_ref: OWNER_A, idempotency_key: RAW_SPEC.idempotency_key,
        plan_digest: plan.plan_digest, receipt_digest: applied.receipt.receipt_digest } });
    expect(row.owner_binding.history).toEqual([expect.objectContaining({ event: 'registered', owner_version: 1, operator: 'synthetic-operator' })]);
    expect(applied.receipt.owner_principal_ref).toBe(OWNER_A);
    expect(applied.receipt).toMatchObject({ owner_version: 1, org_ref: { authority: 'support-bot', instance: 'synthetic-core' } });

    const verified = await verifyRegistration(spec(), fake.source);
    expect(verified.receipt).toEqual(applied.receipt);
    expect(fake.state.projections.at(-1)).not.toHaveProperty('owner_binding');
  });

  it('repeats safely and returns the same receipt', async () => {
    const { fake, plan, applied } = await registered();
    const again = await applyRegistration(spec(), fake.source, plan.plan_digest, ctx());
    expect(again.outcome).toBe('already_registered');
    expect(again.receipt).toEqual(applied.receipt);
    const replanned = await planRegistration(spec(), fake.source);
    expect(replanned.action).toBe('none');
    expect(replanned.writes).toEqual([]);
    expect((await applyRegistration(spec(), fake.source, replanned.plan_digest, ctx())).receipt).toEqual(applied.receipt);
    expect(await refusal(applyRegistration(spec(), fake.source, 'a'.repeat(64), ctx()))).toBe('plan_digest_mismatch');
    expect(fake.state.orgs).toHaveLength(1);
    expect(fake.state.writes.filter((w) => w === 'insert')).toHaveLength(1);
  });

  it('parallel identical applies yield one record and one receipt', async () => {
    const fake = fakeSource();
    const plan = await planRegistration(spec(), fake.source);
    let arrived = 0; let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    fake.state.beforeInsert = async () => { if (++arrived === 2) release(); await barrier; };
    const [a, b] = await Promise.all([applyRegistration(spec(), fake.source, plan.plan_digest, ctx()),
      applyRegistration(spec(), fake.source, plan.plan_digest, ctx())]);
    expect(a.receipt).toEqual(b.receipt);
    expect([a.outcome, b.outcome].sort()).toEqual(['already_registered', 'registered']);
    expect(fake.state.orgs).toHaveLength(1);
  });

  it('parallel applies with different keys for the same name: one wins, the other is refused', async () => {
    const fake = fakeSource();
    const other = spec({ idempotency_key: 'synthetic-registration-0002' });
    const [pa, pb] = [await planRegistration(spec(), fake.source), await planRegistration(other, fake.source)];
    let arrived = 0; let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    fake.state.beforeInsert = async () => { if (++arrived === 2) release(); await barrier; };
    const results = await Promise.allSettled([applyRegistration(spec(), fake.source, pa.plan_digest, ctx()),
      applyRegistration(other, fake.source, pb.plan_digest, ctx())]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: 'concurrent_conflict' });
    expect(fake.state.orgs).toHaveLength(1);
  });
});

describe('fail-closed source and conflict checks', () => {
  const binding = (over: any = {}) => ({ binding_schema: 'organization-owner-binding/v1', owner_principal_ref: OWNER_OTHER,
    owner_confirmation_ref: 'x', idempotency_key: 'synthetic-registration-9999', name_key: nameKey('Синтетика'),
    plan_digest: 'a'.repeat(64), receipt_digest: 'b'.repeat(64), registered_owner_version: 1,
    registered_at: new Date('2026-01-01T00:00:00Z'), history: [], ...over });

  it.each([
    ['legacy record with the same name', { orgs: [legacyOrg({ display_name: '«синтетика»' })] }, 'ambiguous_name_or_legacy_record'],
    ['archived record with the same name', { orgs: [legacyOrg({ display_name: 'Синтетика', status: 'archived' })] }, 'archived_record_with_same_name'],
    ['foreign owner for the same name', { orgs: [legacyOrg({ display_name: 'Синтетика', owner_binding: binding() })] }, 'foreign_owner'],
    ['same key, foreign owner', { orgs: [legacyOrg({ display_name: 'Синтетика', owner_binding: binding({ idempotency_key: RAW_SPEC.idempotency_key }) })] }, 'foreign_owner'],
    ['record of another instance', { orgs: [legacyOrg({ org_ref: { authority: 'support-bot', instance: 'other-core', id: '22222222-2222-4222-8222-222222222222' } })] }, 'foreign_or_invalid_source_record'],
    ['tickets bound to another instance', { tickets: [{ ticketId: 1, organization_ref: { authority: 'support-bot', instance: 'other-core', id: 'x' } }] }, 'foreign_source_instance'],
    ['wrong database', { database: 'production_db' }, 'wrong_database'],
    ['missing ticket collection', { collections: ['unrelated'] }, 'ticket_collection_missing'],
    ['non-unique index with the same key', { indexes: [{ key: { 'owner_binding.idempotency_key': 1 }, name: 'foreign' }] }, 'index_conflict'],
  ])('refuses: %s', async (_label, init, code) => {
    const fake = fakeSource(init as any);
    expect(await refusal(planRegistration(spec(), fake.source))).toBe(code);
    expect(await refusal(applyRegistration(spec(), fake.source, 'c'.repeat(64), ctx()))).toBe(code);
    expect(fake.state.writes).toEqual([]);
  });

  it('refuses a source whose organization collection differs from the spec', async () => {
    const fake = fakeSource();
    fake.source.organizationCollectionName = () => 'unrelated_organizations';
    expect(await refusal(planRegistration(spec(), fake.source))).toBe('wrong_collection');
  });

  it('detects tampering with the stored binding', async () => {
    const { fake } = await registered();
    fake.state.orgs[0].owner_binding.registered_at = new Date('2020-01-01T00:00:00Z');
    expect(await refusal(verifyRegistration(spec(), fake.source))).toBe('receipt_mismatch');
    const second = await registered();
    second.fake.state.orgs[0].owner_binding.owner_principal_ref = OWNER_INTRUDER;
    expect(await refusal(applyRegistration(spec(), second.fake.source, second.plan.plan_digest, ctx()))).toBe('foreign_owner');
  });

  it('verify refuses when nothing is registered', async () => {
    expect(await refusal(verifyRegistration(spec(), fakeSource().source))).toBe('not_registered');
  });
});

describe('rollback of own creation', () => {
  it('archives only the unchanged own record, keeps history and repeats safely', async () => {
    const unrelated = legacyOrg();
    const { fake, applied } = await registered(spec(), fakeSource({ orgs: [unrelated] }));
    const plan = await planRollback(spec(), fake.source);
    expect(plan.action).toBe('rollback');
    expect(fake.state.writes.filter((w) => w === 'archive')).toEqual([]);
    const done = await applyRollback(spec(), fake.source, plan.plan_digest!, ctx());
    expect(done.result).toMatchObject({ status: 'archived', owner_version: 2, receipt_digest: applied.receipt.receipt_digest });
    const row = fake.state.orgs[1];
    expect(row.owner_binding.owner_principal_ref).toBe(OWNER_A);
    expect(row.owner_binding.history.map((e: any) => e.event)).toEqual(['registered', 'archived_by_rollback']);
    expect(fake.state.orgs[0]).toEqual(unrelated);
    const again = await applyRollback(spec(), fake.source, plan.plan_digest!, ctx());
    expect(again).toMatchObject({ outcome: 'already_rolled_back', result: done.result });
    expect(fake.state.writes.filter((w) => w === 'archive')).toHaveLength(1);
    expect(await refusal(planRegistration(spec(), fake.source))).toBe('archived');
    expect(await refusal(verifyRegistration(spec(), fake.source))).toBe('archived');
  });

  it('refuses rollback of a modified, referenced or unregistered record and on digest mismatch', async () => {
    expect(await refusal(planRollback(spec(), fakeSource().source))).toBe('not_registered');

    const modified = await registered();
    modified.fake.state.orgs[0].owner_version = 2;
    expect(await refusal(planRollback(spec(), modified.fake.source))).toBe('modified_since_registration');

    const engineer = await registered();
    engineer.fake.state.orgs[0].primary_engineer = { principal_ref: OWNER_B, engineer_name: 'Synthetic' };
    expect(await refusal(planRollback(spec(), engineer.fake.source))).toBe('modified_since_registration');

    const eventChanged = await registered();
    eventChanged.fake.state.orgs[0].owner_binding.history[0].plan_digest = 'e'.repeat(64);
    expect(await refusal(planRollback(spec(), eventChanged.fake.source))).toBe('modified_since_registration');

    const used = await registered();
    used.fake.state.tickets.push({ ticketId: 7, organization_ref: used.applied.receipt.org_ref });
    expect(await refusal(planRollback(spec(), used.fake.source))).toBe('organization_in_use');

    const raced = await registered();
    const plan = await planRollback(spec(), raced.fake.source);
    raced.fake.state.orgs[0].service_contact = 'changed';
    expect(await refusal(applyRollback(spec(), raced.fake.source, plan.plan_digest!, ctx()))).toBe('modified_since_registration');
    expect(raced.fake.state.orgs[0].status).toBe('active');
    expect(await refusal(applyRollback(spec(), (await registered()).fake.source, 'd'.repeat(64), ctx()))).toBe('plan_digest_mismatch');
  });

  // The change lands between the rollback check and the atomic update: the conditional
  // filter must reject it, so a modified record is never archived.
  it.each([
    ['owner_version', (row: any) => { row.owner_version = 5; }],
    ['display_name', (row: any) => { row.display_name = 'Синтетика 2'; }],
    ['service_contact', (row: any) => { row.service_contact = 'synthetic@example.invalid'; }],
    ['backup engineer', (row: any) => { row.backup_engineers.push({ principal_ref: OWNER_B, engineer_name: 'Synthetic', priority: 1 }); }],
    ['binding history', (row: any) => { row.owner_binding.history.push({ event: 'registered', at: new Date(), owner_version: 1, plan_digest: 'e'.repeat(64), operator: 'x' }); }],
    ['history event plan_digest', (row: any) => { row.owner_binding.history[0].plan_digest = 'e'.repeat(64); }],
    ['history event at', (row: any) => { row.owner_binding.history[0].at = new Date('2020-01-01T00:00:00Z'); }],
    ['history event operator', (row: any) => { row.owner_binding.history[0].operator = 'synthetic-intruder'; }],
    ['history event kind', (row: any) => { row.owner_binding.history[0].event = 'archived_by_rollback'; }],
    ['owner principal', (row: any) => { row.owner_binding.owner_principal_ref = OWNER_INTRUDER; }],
    ['updated_at', (row: any) => { row.updated_at = new Date('2026-12-16T00:00:00Z'); }],
  ])('conditional archive fails closed on a concurrent %s change', async (_label, mutate) => {
    const { fake } = await registered();
    const plan = await planRollback(spec(), fake.source);
    const original = fake.source.archiveIfUnchanged;
    fake.source.archiveIfUnchanged = async (filter, event) => { mutate(fake.state.orgs[0]); return original(filter, event); };
    expect(await refusal(applyRollback(spec(), fake.source, plan.plan_digest!, ctx()))).toBe('concurrent_change');
    expect(fake.state.orgs[0].status).toBe('active');
    expect(fake.state.writes).not.toContain('archive');
  });
});

describe('model and private read API boundary', () => {
  it('declares the unique indexes, partial for owner bindings only', () => {
    expect(OrganizationSchema.indexes()).toEqual([
      [{ 'org_ref.authority': 1, 'org_ref.instance': 1, 'org_ref.id': 1 }, expect.objectContaining({ unique: true })],
      [{ 'owner_binding.idempotency_key': 1 }, expect.objectContaining({ unique: true,
        partialFilterExpression: { 'owner_binding.idempotency_key': { $type: 'string' } } })],
      [{ 'org_ref.instance': 1, 'owner_binding.name_key': 1 }, expect.objectContaining({ unique: true,
        partialFilterExpression: { 'owner_binding.name_key': { $type: 'string' } } })],
    ]);
  });

  it('keeps pre-existing records valid and validates owner bindings', async () => {
    await expect(new Model(legacyOrg()).validate()).resolves.toBeUndefined();
    const bad = legacyOrg({ owner_binding: { binding_schema: 'organization-owner-binding/v1', owner_principal_ref: '@bad',
      owner_confirmation_ref: 'x', idempotency_key: 'synthetic-registration-0001', name_key: 'x', plan_digest: 'a'.repeat(64),
      receipt_digest: 'b'.repeat(64), registered_owner_version: 1, registered_at: new Date(), history: [] } });
    await expect(new Model(bad).validate()).rejects.toThrow();
  });

  it('never projects the owner binding through the repository or router', async () => {
    const { fake, applied } = await registered();
    const repo = await fake.source.readPublicProjection(applied.receipt.org_ref);
    expect(canonicalJson(repo)).not.toContain(OWNER_A);
    for (const permission of ['organizations.read', 'contacts.read', 'engineer_relationships.read'] as const) {
      const projected = JSON.stringify(projectOrganization(fake.state.orgs[0], permission));
      expect(projected).not.toContain('owner_binding');
      expect(projected).not.toContain(OWNER_A);
    }
  });
});

describe('operator CLI', () => {
  it('parses modes and rejects unsafe arguments', () => {
    expect(parseArgs(['--spec', '/s.json'])).toEqual({ mode: 'plan', specPath: '/s.json', planDigest: undefined });
    expect(parseArgs(['--spec', '/s.json', '--apply', '--plan-digest', 'a'.repeat(64)])).toMatchObject({ mode: 'apply' });
    expect(parseArgs(['--spec', '/s.json', '--rollback'])).toMatchObject({ mode: 'rollback-plan' });
    expect(parseArgs(['--spec', '/s.json', '--verify'])).toMatchObject({ mode: 'verify' });
    expect(() => parseArgs(['--spec', '/s.json', '--apply'])).toThrow('apply_requires_plan_digest');
    expect(() => parseArgs(['--spec', '/s.json', '--uri', 'mongodb://synthetic'])).toThrow('dsn_in_arguments_forbidden');
    expect(() => parseArgs(['--spec', '/s.json', '--verify', '--apply', '--plan-digest', 'a'.repeat(64)])).toThrow('conflicting_arguments');
    expect(() => parseArgs(['--spec', '/s.json', '--force'])).toThrow('unknown_argument');
    expect(() => parseArgs(['--spec', '/a', '--spec', '/b'])).toThrow('duplicate_argument');
  });

  const DSN = 'mongodb://synthetic-user:synthetic-secret@synthetic-host:27017/synthetic_db';
  const ENV = { MONGO_URI: DSN, MONGO_COLLECTION: 'synthetic_tickets', [TRUSTED_INSTANCE_ENV]: '/synthetic/trusted.json' };
  function deps(fake = fakeSource(), env: Record<string, string | undefined> = ENV, trustedInstance = 'synthetic-core') {
    const out: string[] = []; const err: string[] = [];
    const closed = jest.fn(async () => undefined);
    const d: CliDeps = { env, stdout: (t) => out.push(t), stderr: (t) => err.push(t),
      readSpec: () => ({ spec: spec(), spec_sha256: 'e'.repeat(64), file_id: '1:1' }),
      readTrustedInstance: jest.fn(() => ({ instance: trustedInstance, sha256: 'f'.repeat(64), file_id: '1:2' })),
      pluralize: () => (n: string) => n,
      connect: jest.fn(async () => ({ source: fake.source, close: closed })),
      now: ctx().now, uuid: ctx().uuid, operator: () => 'synthetic-operator' };
    return { d, out, err, closed, fake };
  }

  it('runs plan, apply, verify with audit lines free of DSN and owner principal', async () => {
    const t = deps();
    expect(await runCli(['--spec', '/s.json'], t.d)).toBe(0);
    const plan = JSON.parse(t.out[0]);
    expect(t.fake.state.writes).toEqual([]);
    expect(await runCli(['--spec', '/s.json', '--apply', '--plan-digest', plan.plan_digest], t.d)).toBe(0);
    expect(JSON.parse(t.out[1]).receipt.owner_principal_ref).toBe(OWNER_A);
    expect(await runCli(['--spec', '/s.json', '--verify'], t.d)).toBe(0);
    expect(t.closed).toHaveBeenCalledTimes(3);
    expect(t.d.readTrustedInstance).toHaveBeenCalledWith('/synthetic/trusted.json');
    for (const line of t.err) {
      expect(line).not.toContain('synthetic-secret');
      expect(line).not.toContain(OWNER_A);
      expect(JSON.parse(line)).toMatchObject({ audit: 'organization_registration', operator: 'synthetic-operator',
        trusted_instance_sha256: 'f'.repeat(64) });
    }
    expect(t.out.join('\n')).not.toContain('synthetic-secret');
  });

  it.each([
    ['missing MONGO_URI', { ...ENV, MONGO_URI: undefined }, 'synthetic-core', 2, 'mongo_uri_env_missing'],
    ['missing trusted instance setting', { ...ENV, [TRUSTED_INSTANCE_ENV]: undefined }, 'synthetic-core', 2, 'trusted_instance_env_missing'],
    ['missing MONGO_COLLECTION', { ...ENV, MONGO_COLLECTION: undefined }, 'synthetic-core', 2, 'mongo_collection_env_missing'],
    ['other MONGO_COLLECTION', { ...ENV, MONGO_COLLECTION: 'bot_other' }, 'synthetic-core', 3, 'ticket_collection_binding_mismatch'],
    ['other database in MONGO_URI', { ...ENV, MONGO_URI: 'mongodb://synthetic-host:27017/production_db' }, 'synthetic-core', 3, 'mongo_uri_database_mismatch'],
    ['untrusted instance', ENV, 'other-core', 3, 'instance_not_trusted'],
  ])('preflight refuses before any source call: %s', async (_label, env, trusted, exit, code) => {
    const t = deps(fakeSource(), env as any, trusted as string);
    expect(await runCli(['--spec', '/s.json'], t.d)).toBe(exit);
    expect(JSON.parse(t.out[0])).toEqual({ ok: false, refusal: code });
    expect(t.d.connect).not.toHaveBeenCalled();
    expect([...t.out, ...t.err].join('\n')).not.toContain('synthetic-secret');
  });

  it('exits 3 on source refusal and 4 on driver errors without echoing details', async () => {
    const refused = deps(fakeSource({ database: 'production_db' }));
    expect(await runCli(['--spec', '/s.json'], refused.d)).toBe(3);
    expect(JSON.parse(refused.out[0])).toEqual({ ok: false, refusal: 'wrong_database' });

    const broken = deps();
    broken.d.connect = async () => { throw Object.assign(new Error(`failed ${DSN}`), { name: 'MongoServerSelectionError' }); };
    expect(await runCli(['--spec', '/s.json'], broken.d)).toBe(4);
    expect([...broken.out, ...broken.err].join('\n')).not.toContain('synthetic-secret');
    expect(JSON.parse(broken.out[0])).toEqual({ ok: false, refusal: 'source_unavailable', error: 'MongoServerSelectionError' });
  });
});
