/**
 * Owner-side registration of one organization (e.g. «Мост») in the existing
 * organization collection, bound to a Workspace-confirmed owner principal_ref.
 *
 * Trusted operator use only (src/organization-register-cli.ts). This module never
 * grants permissions: Workspace central authorization remains the only source of
 * rights. It does not touch tickets, routing, billing, staff, accounts or client profiles.
 */
import { createHash } from 'crypto';
import { closeSync, constants, fstatSync, openSync, readSync, statSync, type Stats } from 'fs';
import { dirname, isAbsolute } from 'path';
import { types } from 'node:util';
import type { Connection } from 'mongoose';
import { ORGANIZATION_AUTHORITY, issueOrgRef, parseOrgRef, validateInstance, validatePrincipalRef, type OrgRef } from './organization-domain';
import { createOrganizationModel, OrganizationSchema, OWNER_BINDING_SCHEMA, type OrganizationRecord, type OwnerBinding } from './organization-model';
import { createMongooseOrganizationRepository } from './organization-repository';

export const SPEC_SCHEMA = 'organization-registration-spec/v1' as const;
export const TRUSTED_INSTANCE_SCHEMA = 'organization-trusted-instance/v1' as const;
export const PLAN_SCHEMA = 'organization-registration-plan/v1' as const;
export const RECEIPT_SCHEMA = 'organization-registration-receipt/v1' as const;
export const ROLLBACK_SCHEMA = 'organization-registration-rollback/v1' as const;
export const MAX_SCAN = 5000;
const MAX_FILE_BYTES = 16 * 1024;
const DIGEST = /^[0-9a-f]{64}$/;
const IDEMPOTENCY = /^[A-Za-z0-9][A-Za-z0-9._:-]{15,127}$/;
const DATABASE = /^[A-Za-z0-9_-]{1,63}$/;
const COLLECTION = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
const CONFIRMATION = /^[A-Za-z0-9][A-Za-z0-9._:@/#-]{0,255}$/;
/**
 * Workspace contract (AINOC PR #1174, web/workspace/auth.py): principal_ref = str(uuid.uuid4()),
 * i.e. the canonical lowercase hyphenated UUIDv4 without any namespace. Nothing else is accepted
 * until another format is confirmed by contract.
 */
const WORKSPACE_PRINCIPAL_UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
// Control, zero-width, line/paragraph separator, bidi override/isolate and BOM code points.
const UNSAFE_CODE_POINTS: ReadonlyArray<readonly [number, number]> = [
  [0x0000, 0x001f], [0x007f, 0x009f], [0x200b, 0x200f], [0x2028, 0x202e], [0x2066, 0x2069], [0xfeff, 0xfeff],
];

export type ErrorKind = 'input' | 'refused';
export class RegistrationError extends Error {
  constructor(readonly code: string, readonly kind: ErrorKind = 'refused') { super(code); this.name = 'RegistrationError'; }
}
function refuse(code: string): never { throw new RegistrationError(code, 'refused'); }
function invalid(code: string): never { throw new RegistrationError(code, 'input'); }

export interface RegistrationSpec {
  schema: typeof SPEC_SCHEMA;
  instance: string;
  database: string;
  ticket_collection: string;
  organization_collection: string;
  display_name: string;
  idempotency_key: string;
  owner_principal_ref: string;
  owner_confirmation_ref: string;
}
const SPEC_KEYS = ['database', 'display_name', 'idempotency_key', 'instance', 'organization_collection',
  'owner_confirmation_ref', 'owner_principal_ref', 'schema', 'ticket_collection'];

/**
 * Deterministic JSON: sorted keys, Dates as ISO strings, undefined dropped.
 * types.isDate also recognizes Dates from another realm (structuredClone, vm, Jest).
 */
export function canonicalJson(value: unknown): string {
  if (types.isDate(value)) return JSON.stringify(Date.prototype.toISOString.call(value));
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('non-finite number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const v = value as Record<string, unknown>;
  return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
}
export function sha256(text: string): string { return createHash('sha256').update(text, 'utf8').digest('hex'); }

export function hasUnsafeText(value: string): boolean {
  for (const ch of value) {
    const cp = ch.codePointAt(0) as number;
    if (UNSAFE_CODE_POINTS.some(([lo, hi]) => cp >= lo && cp <= hi)) return true;
  }
  return false;
}

/** Comparison key for ambiguity checks: case, quotes, whitespace, ё/е and compatibility forms are ignored. */
export function nameKey(value: string): string {
  return value.normalize('NFKC').replace(/["'`«»„“”‘’‹›]/g, '').replace(/\s+/g, ' ').trim()
    .toLocaleLowerCase('ru-RU').replace(/ё/g, 'е');
}

/** Accepts exactly the Workspace UUIDv4 principal_ref and returns it unchanged (never re-prefixed). */
export function assertOwnerPrincipalRef(value: unknown): string {
  if (typeof value !== 'string' || !WORKSPACE_PRINCIPAL_UUID4.test(value)) invalid('owner_principal_ref_not_workspace_uuid4');
  return validatePrincipalRef(value);
}

export function parseRegistrationSpec(raw: unknown): RegistrationSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('spec_invalid');
  const v = raw as Record<string, unknown>;
  if (Object.keys(v).sort().join(',') !== SPEC_KEYS.join(',')) invalid('spec_fields');
  if (v.schema !== SPEC_SCHEMA) invalid('spec_schema');
  let instance: string;
  try { instance = validateInstance(v.instance); } catch { return invalid('spec_instance'); }
  if (typeof v.database !== 'string' || !DATABASE.test(v.database)) invalid('spec_database');
  const ticket = v.ticket_collection;
  if (typeof ticket !== 'string' || !COLLECTION.test(ticket) || ticket.startsWith('system.')) invalid('spec_ticket_collection');
  if (v.organization_collection !== `${ticket}_organizations`) invalid('spec_organization_collection');
  const name = v.display_name;
  if (typeof name !== 'string' || name !== name.normalize('NFC') || name !== name.trim() || name.length < 1 ||
      name.length > 256 || hasUnsafeText(name) || !nameKey(name)) invalid('spec_display_name');
  if (typeof v.idempotency_key !== 'string' || !IDEMPOTENCY.test(v.idempotency_key)) invalid('spec_idempotency_key');
  if (typeof v.owner_confirmation_ref !== 'string' || !CONFIRMATION.test(v.owner_confirmation_ref)) invalid('spec_owner_confirmation_ref');
  const owner = assertOwnerPrincipalRef(v.owner_principal_ref);
  return { schema: SPEC_SCHEMA, instance, database: v.database as string, ticket_collection: ticket as string,
    organization_collection: v.organization_collection as string, display_name: name as string,
    idempotency_key: v.idempotency_key as string, owner_principal_ref: owner, owner_confirmation_ref: v.owner_confirmation_ref as string };
}

interface ProtectedJson { raw: unknown; sha256: string; file_id: string; }
/**
 * Reads JSON only from a protected local file: absolute path, not a symlink, regular
 * file owned by the operator (or root) with no group/other access, inside a directory
 * not writable by group/other.
 */
function readProtectedJson(path: string, prefix: string, expectedUid: number | undefined): ProtectedJson {
  if (typeof path !== 'string' || !isAbsolute(path)) invalid(`${prefix}_path_not_absolute`);
  const owners = new Set([0, expectedUid]);
  let dir: Stats;
  try { dir = statSync(dirname(path)); } catch { return invalid(`${prefix}_unreadable`); }
  if (!dir.isDirectory() || (dir.mode & 0o022) !== 0 || !owners.has(dir.uid)) invalid(`${prefix}_directory_not_protected`);
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); } catch { return invalid(`${prefix}_unreadable_or_symlink`); }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_FILE_BYTES || st.size < 2) invalid(`${prefix}_not_regular_file`);
    if ((st.mode & 0o077) !== 0 || !owners.has(st.uid)) invalid(`${prefix}_file_not_protected`);
    const buffer = Buffer.alloc(st.size);
    let read = 0;
    while (read < st.size) { const n = readSync(fd, buffer, read, st.size - read, read); if (n <= 0) break; read += n; }
    if (read !== st.size) invalid(`${prefix}_unreadable`);
    let raw: unknown;
    try { raw = JSON.parse(buffer.toString('utf8')); } catch { return invalid(`${prefix}_invalid_json`); }
    return { raw, sha256: createHash('sha256').update(buffer).digest('hex'), file_id: `${st.dev}:${st.ino}` };
  } finally { closeSync(fd); }
}

export function readProtectedSpecFile(path: string, expectedUid: number | undefined = process.getuid?.()):
    { spec: RegistrationSpec; spec_sha256: string; file_id: string } {
  const file = readProtectedJson(path, 'spec', expectedUid);
  return { spec: parseRegistrationSpec(file.raw), spec_sha256: file.sha256, file_id: file.file_id };
}

/**
 * Separate operator setting holding the pre-verified registered source instance
 * (the `sourceInstance` of the private runtime binding). Never taken from the spec alone.
 */
export function readTrustedInstanceFile(path: string, expectedUid: number | undefined = process.getuid?.()):
    { instance: string; sha256: string; file_id: string } {
  const file = readProtectedJson(path, 'trusted_instance', expectedUid);
  const v = file.raw as Record<string, unknown>;
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).sort().join(',') !== 'instance,schema' ||
      v.schema !== TRUSTED_INSTANCE_SCHEMA) invalid('trusted_instance_invalid');
  let instance: string;
  try { instance = validateInstance(v.instance); } catch { return invalid('trusted_instance_invalid'); }
  return { instance, sha256: file.sha256, file_id: file.file_id };
}

/** Database encoded in the DSN path. The CLI never overrides it (no dbName option). */
export function databaseFromMongoUri(uri: string): string {
  const match = /^mongodb(?:\+srv)?:\/\/[^/?#]+\/([^?#]*)(?:[?#]|$)/.exec(uri);
  if (!match || !match[1]) invalid('mongo_uri_database_missing');
  let name: string;
  try { name = decodeURIComponent(match![1]); } catch { return invalid('mongo_uri_database_invalid'); }
  if (!DATABASE.test(name)) invalid('mongo_uri_database_invalid');
  return name;
}

export interface RuntimeBindingInput {
  mongoUri: string | undefined;
  mongoCollection: string | undefined;
  trustedInstance: { instance: string; file_id: string };
  specFileId: string;
  /** mongoose.pluralize(): how the bot derives db.Supportee's collection from MONGO_COLLECTION. */
  pluralize: ((name: string) => string) | null;
}
/**
 * Preflight before any source call: the spec must match the bot's existing runtime
 * binding exactly (MONGO_URI database, MONGO_COLLECTION) and the separately trusted instance.
 */
export function checkRuntimeBinding(spec: RegistrationSpec, input: RuntimeBindingInput): void {
  if (!input.mongoUri) invalid('mongo_uri_env_missing');
  if (databaseFromMongoUri(input.mongoUri!) !== spec.database) refuse('mongo_uri_database_mismatch');
  if (!input.mongoCollection) invalid('mongo_collection_env_missing');
  if (input.mongoCollection !== spec.ticket_collection) refuse('ticket_collection_binding_mismatch');
  const effective = input.pluralize ? input.pluralize(input.mongoCollection!) : input.mongoCollection;
  // db.Supportee = mongoose.model(MONGO_COLLECTION, schema): the real collection is the pluralized name.
  if (effective !== spec.ticket_collection) refuse('ticket_collection_pluralized');
  if (input.trustedInstance.file_id === input.specFileId) invalid('trusted_instance_must_be_separate_file');
  if (input.trustedInstance.instance !== spec.instance) refuse('instance_not_trusted');
}

// ---------------------------------------------------------------------------
// Source abstraction (adapter below uses the existing Mongoose model/collection).

export interface IndexSpec { key: Record<string, number>; unique: boolean; partialFilterExpression?: Record<string, unknown>; }
export interface ExistingIndex { key: Record<string, unknown>; unique?: boolean; partialFilterExpression?: unknown; collation?: unknown; name?: string; }
export interface RegistrationSource {
  databaseName(): string;
  organizationCollectionName(): string;
  collectionNames(): Promise<string[]>;
  /** Raw stored organization rows (bounded). */
  findOrganizations(limit: number): Promise<any[]>;
  findByIdempotencyKey(key: string): Promise<any | null>;
  /** Tickets carrying an organization_ref of another authority/instance. Read-only. */
  countTicketsOutsideInstance(instance: string): Promise<number>;
  countTicketsReferencing(ref: OrgRef): Promise<number>;
  listOrganizationIndexes(): Promise<ExistingIndex[]>;
  createOrganizationIndex(index: IndexSpec): Promise<void>;
  /** Validated single-document insert; duplicate keys throw an error with code 11000. */
  insertOrganization(doc: OrganizationRecord): Promise<void>;
  /**
   * Single-document conditional update. The filter carries every observed field, so the
   * comparison happens atomically at the moment of the change; returns null when it no longer matches.
   */
  archiveIfUnchanged(filter: Record<string, unknown>, event: OwnerBinding['history'][number]): Promise<any | null>;
  /** The record exactly as the private read API repository would return it. */
  readPublicProjection(ref: OrgRef): Promise<unknown>;
}

export interface OperatorContext { now: () => number; uuid: () => string; operator: string; }

export interface Receipt {
  schema: typeof RECEIPT_SCHEMA;
  source: ReturnType<typeof sourceOf>;
  org_ref: OrgRef;
  owner_version: number;
  owner_principal_ref: string;
  idempotency_key: string;
  display_name: string;
  plan_digest: string;
  registered_at: string;
  receipt_digest: string;
}

function sourceOf(spec: RegistrationSpec) {
  return { authority: ORGANIZATION_AUTHORITY, instance: spec.instance, database: spec.database,
    ticket_collection: spec.ticket_collection, organization_collection: spec.organization_collection };
}
function intentOf(spec: RegistrationSpec) {
  return { display_name: spec.display_name, idempotency_key: spec.idempotency_key,
    owner_principal_ref: spec.owner_principal_ref, owner_confirmation_ref: spec.owner_confirmation_ref };
}

export function buildReceipt(spec: RegistrationSpec, orgRef: OrgRef, ownerVersion: number, planDigest: string, registeredAt: Date): Receipt {
  const body = { schema: RECEIPT_SCHEMA, source: sourceOf(spec), org_ref: { ...orgRef }, owner_version: ownerVersion,
    owner_principal_ref: spec.owner_principal_ref, idempotency_key: spec.idempotency_key, display_name: spec.display_name,
    plan_digest: planDigest, registered_at: registeredAt.toISOString() };
  return { ...body, receipt_digest: sha256(canonicalJson(body)) };
}

export function requiredIndexes(): IndexSpec[] {
  return OrganizationSchema.indexes().map(([key, options]: any) => ({
    key: { ...key }, unique: options?.unique === true,
    ...(options?.partialFilterExpression ? { partialFilterExpression: options.partialFilterExpression } : {}),
  }));
}
const sameKey = (a: Record<string, unknown> | undefined, b: Record<string, unknown>) =>
  JSON.stringify(Object.entries(a ?? {}).map(([k, v]) => [k, Number(v)])) === JSON.stringify(Object.entries(b));

type IndexStatus = IndexSpec & { status: 'present' | 'missing' };
async function indexStatuses(source: RegistrationSource, collectionExists: boolean): Promise<IndexStatus[]> {
  const existing = collectionExists ? await source.listOrganizationIndexes() : [];
  return requiredIndexes().map((required) => {
    const matches = existing.filter((e) => sameKey(e.key, required.key));
    if (!matches.length) return { ...required, status: 'missing' as const };
    // A same-key index with different semantics belongs to someone else: never replace it.
    if (matches.length > 1 || matches.some((e) => (e.unique === true) !== required.unique || e.collation != null ||
        canonicalJson(e.partialFilterExpression ?? null) !== canonicalJson(required.partialFilterExpression ?? null))) {
      refuse('index_conflict');
    }
    return { ...required, status: 'present' as const };
  });
}

type OwnState = 'absent' | 'active' | 'archived' | 'rolled_back';
interface Observation { own: any | null; state: OwnState; receipt?: Receipt; indexes: IndexStatus[]; }

function lastEvent(binding: any) { return Array.isArray(binding?.history) ? binding.history.at(-1) : undefined; }
function asDate(value: unknown): Date {
  const d = new Date(types.isDate(value) ? Date.prototype.getTime.call(value) : (value as any));
  if (!Number.isFinite(d.getTime())) refuse('invalid_source_data');
  return d;
}

function receiptFromRecord(spec: RegistrationSpec, row: any): Receipt {
  const b = row.owner_binding;
  if (!DIGEST.test(b?.plan_digest) || !DIGEST.test(b?.receipt_digest) || !Number.isSafeInteger(b?.registered_owner_version) ||
      b.registered_owner_version < 1) refuse('invalid_source_data');
  return buildReceipt(spec, parseOrgRef(row.org_ref, spec.instance), b.registered_owner_version, b.plan_digest, asDate(b.registered_at));
}

/** Read-only inspection of the explicitly named source. Throws a refusal on anything unexpected. */
async function observe(spec: RegistrationSpec, source: RegistrationSource): Promise<Observation> {
  if (source.databaseName() !== spec.database) refuse('wrong_database');
  if (source.organizationCollectionName() !== spec.organization_collection) refuse('wrong_collection');
  const names = await source.collectionNames();
  if (!names.includes(spec.ticket_collection)) refuse('ticket_collection_missing');
  if (await source.countTicketsOutsideInstance(spec.instance) !== 0) refuse('foreign_source_instance');
  const exists = names.includes(spec.organization_collection);
  const rows = exists ? await source.findOrganizations(MAX_SCAN + 1) : [];
  if (rows.length > MAX_SCAN) refuse('too_many_records');
  const key = nameKey(spec.display_name);
  let own: any = null;
  const sameName: any[] = [];
  for (const row of rows) {
    try { parseOrgRef(row?.org_ref, spec.instance); } catch { refuse('foreign_or_invalid_source_record'); }
    const binding = row.owner_binding;
    if (binding != null && (typeof binding !== 'object' || Array.isArray(binding))) refuse('invalid_source_data');
    if (binding?.idempotency_key === spec.idempotency_key) {
      if (own) refuse('ambiguous_idempotency_key');
      own = row; continue;
    }
    if (typeof row.display_name !== 'string') refuse('invalid_source_data');
    if (nameKey(row.display_name) === key || binding?.name_key === key) sameName.push(row);
  }
  if (sameName.length) {
    if (sameName.some((r) => r.owner_binding && r.owner_binding.owner_principal_ref !== spec.owner_principal_ref)) refuse('foreign_owner');
    if (sameName.some((r) => r.status !== 'active')) refuse('archived_record_with_same_name');
    refuse('ambiguous_name_or_legacy_record');
  }
  let state: OwnState = 'absent';
  let receipt: Receipt | undefined;
  if (own) {
    const b = own.owner_binding;
    if (b.binding_schema !== OWNER_BINDING_SCHEMA) refuse('invalid_source_data');
    if (b.owner_principal_ref !== spec.owner_principal_ref) refuse('foreign_owner');
    if (own.display_name !== spec.display_name || b.name_key !== key) refuse('name_mismatch');
    if (b.owner_confirmation_ref !== spec.owner_confirmation_ref) refuse('confirmation_mismatch');
    receipt = receiptFromRecord(spec, own);
    if (receipt.receipt_digest !== b.receipt_digest) refuse('receipt_mismatch');
    if (!Number.isSafeInteger(own.owner_version) || own.owner_version < b.registered_owner_version) refuse('invalid_source_data');
    if (own.status === 'active') state = 'active';
    else if (own.status === 'archived') state = lastEvent(b)?.event === 'archived_by_rollback' ? 'rolled_back' : 'archived';
    else refuse('invalid_source_data');
  }
  return { own, state, receipt, indexes: await indexStatuses(source, exists) };
}

function current(row: any) { return { status: row.status, owner_version: row.owner_version }; }
function publicIndexes(indexes: IndexStatus[]) {
  return indexes.map((i) => ({ key: i.key, unique: i.unique, partial: i.partialFilterExpression ?? null, status: i.status }));
}

function registerPlanBody(spec: RegistrationSpec, obs: Observation) {
  const observed = obs.state === 'active'
    ? { state: 'registered', org_ref: obs.receipt!.org_ref, owner_version: obs.receipt!.owner_version, receipt_digest: obs.receipt!.receipt_digest }
    : { state: 'absent' };
  // Index *definitions* are digested; their present/missing status is not, so a concurrent
  // identical apply that already created them does not invalidate a confirmed plan.
  return { schema: PLAN_SCHEMA, action: obs.state === 'active' ? 'none' : 'register', source: sourceOf(spec),
    intent: intentOf(spec), observed, required_indexes: requiredIndexes() };
}

export async function planRegistration(spec: RegistrationSpec, source: RegistrationSource) {
  const obs = await observe(spec, source);
  if (obs.state === 'archived' || obs.state === 'rolled_back') refuse('archived');
  const plan = registerPlanBody(spec, obs);
  const writes = obs.state === 'active' ? [] : [
    ...obs.indexes.filter((i) => i.status === 'missing').map((i) => ({ create_index: i.key })),
    { insert_one: spec.organization_collection, owner_version: 1, status: 'active' },
  ];
  return { ok: true, mode: 'plan', action: plan.action, plan_digest: sha256(canonicalJson(plan)), plan,
    index_status: publicIndexes(obs.indexes), writes,
    ...(obs.receipt ? { receipt: obs.receipt, current: current(obs.own) } : {}) };
}

function checkDigest(value: unknown): string {
  if (typeof value !== 'string' || !DIGEST.test(value)) invalid('plan_digest_invalid');
  return value as string;
}

export async function applyRegistration(spec: RegistrationSpec, source: RegistrationSource, providedDigest: string, ctx: OperatorContext) {
  const provided = checkDigest(providedDigest);
  const obs = await observe(spec, source);
  if (obs.state === 'archived' || obs.state === 'rolled_back') refuse('archived');
  const digest = sha256(canonicalJson(registerPlanBody(spec, obs)));
  if (obs.state === 'active') {
    // Safe repeat: the stored record proves this exact plan (or the current no-op plan) was confirmed.
    if (provided !== digest && provided !== obs.receipt!.plan_digest) refuse('plan_digest_mismatch');
    return { ok: true, mode: 'apply', outcome: 'already_registered', receipt: obs.receipt!, current: current(obs.own) };
  }
  if (provided !== digest) refuse('plan_digest_mismatch');

  for (const index of obs.indexes) {
    if (index.status === 'missing') {
      await source.createOrganizationIndex({ key: index.key, unique: index.unique,
        ...(index.partialFilterExpression ? { partialFilterExpression: index.partialFilterExpression } : {}) });
    }
  }
  if ((await indexStatuses(source, true)).some((i) => i.status !== 'present')) refuse('index_unavailable');

  const orgRef = issueOrgRef(spec.instance, ctx.uuid);
  const at = new Date(ctx.now());
  const receipt = buildReceipt(spec, orgRef, 1, digest, at);
  const doc: OrganizationRecord = {
    org_ref: orgRef, owner_version: 1, status: 'active', display_name: spec.display_name, service_contact: null,
    primary_engineer: null, backup_engineers: [], substitutes: [],
    owner_binding: { binding_schema: OWNER_BINDING_SCHEMA, owner_principal_ref: spec.owner_principal_ref,
      owner_confirmation_ref: spec.owner_confirmation_ref, idempotency_key: spec.idempotency_key,
      name_key: nameKey(spec.display_name), plan_digest: digest, receipt_digest: receipt.receipt_digest,
      registered_owner_version: 1, registered_at: at,
      history: [{ event: 'registered', at, owner_version: 1, plan_digest: digest, operator: ctx.operator }] },
  };
  try {
    await source.insertOrganization(doc);
  } catch (error: any) {
    if (error?.code !== 11000) throw error;
    // A parallel run won the unique index. Return its receipt only if it is the same confirmed plan.
    let again: Observation;
    try { again = await observe(spec, source); } catch { return refuse('concurrent_conflict'); }
    if (again.state === 'active' && again.receipt!.plan_digest === digest) {
      return { ok: true, mode: 'apply', outcome: 'already_registered', concurrent: true, receipt: again.receipt!, current: current(again.own) };
    }
    return refuse('concurrent_conflict');
  }
  const stored = await source.findByIdempotencyKey(spec.idempotency_key);
  if (!stored || stored.owner_binding?.receipt_digest !== receipt.receipt_digest ||
      receiptFromRecord(spec, stored).receipt_digest !== receipt.receipt_digest) refuse('post_write_verification_failed');
  return { ok: true, mode: 'apply', outcome: 'registered', receipt, current: current(stored) };
}

export async function verifyRegistration(spec: RegistrationSpec, source: RegistrationSource) {
  const obs = await observe(spec, source);
  if (obs.state === 'absent') refuse('not_registered');
  if (obs.state !== 'active') refuse('archived');
  if (obs.indexes.some((i) => i.status !== 'present')) refuse('index_missing');
  const ref = obs.receipt!.org_ref;
  let projected: any;
  try { projected = await source.readPublicProjection(ref); } catch { return refuse('public_projection_unavailable'); }
  if (!projected || projected.owner_version !== obs.own.owner_version) refuse('public_projection_mismatch');
  const text = canonicalJson(projected);
  // The private read API must never carry the owner binding or principal.
  if (text.includes('owner_binding') || text.includes(spec.owner_principal_ref) || text.includes(spec.idempotency_key)) refuse('owner_leak');
  return { ok: true, mode: 'verify', outcome: 'verified', receipt: obs.receipt!, current: current(obs.own),
    index_status: publicIndexes(obs.indexes) };
}

// ---------------------------------------------------------------------------
// Rollback: archive only our own, unmodified, unreferenced record. History is kept.

function rollbackResult(spec: RegistrationSpec, row: any) {
  const event = lastEvent(row.owner_binding);
  return { schema: ROLLBACK_SCHEMA, org_ref: parseOrgRef(row.org_ref, spec.instance), owner_version: row.owner_version,
    status: row.status, receipt_digest: row.owner_binding.receipt_digest, plan_digest: event?.plan_digest,
    archived_at: asDate(event?.at).toISOString() };
}

async function rollbackObservation(spec: RegistrationSpec, source: RegistrationSource) {
  const obs = await observe(spec, source);
  if (obs.state === 'absent') refuse('not_registered');
  if (obs.state === 'archived') refuse('archived');
  if (obs.state === 'rolled_back') return { obs, body: null as null | object };
  const own = obs.own;
  const b = own.owner_binding;
  if (own.owner_version !== b.registered_owner_version || !Array.isArray(b.history) || b.history.length !== 1 ||
      own.primary_engineer != null || own.service_contact != null ||
      (own.backup_engineers ?? []).length || (own.substitutes ?? []).length) refuse('modified_since_registration');
  // The single history entry must be exactly the registration event of this receipt.
  const first = b.history[0];
  if (first?.event !== 'registered' || first.owner_version !== b.registered_owner_version ||
      first.plan_digest !== b.plan_digest || typeof first.operator !== 'string' || !first.operator ||
      asDate(first.at).getTime() !== asDate(b.registered_at).getTime()) refuse('modified_since_registration');
  if (await source.countTicketsReferencing(obs.receipt!.org_ref) !== 0) refuse('organization_in_use');
  const body = { schema: PLAN_SCHEMA, action: 'rollback', source: sourceOf(spec), intent: intentOf(spec),
    observed: { state: 'registered', org_ref: obs.receipt!.org_ref, owner_version: own.owner_version,
      receipt_digest: obs.receipt!.receipt_digest, updated_at: own.updated_at ?? null, referencing_tickets: 0 } };
  return { obs, body };
}

/**
 * Exact state the archive is conditioned on. Every field the rollback checks is part of the
 * single-document filter, so a record changed after the check (version, name, contacts,
 * engineers, binding, history length and content of its single event, updated_at) is never archived.
 */
export function rollbackFilter(spec: RegistrationSpec, own: any, receipt: Receipt): Record<string, unknown> {
  const b = own.owner_binding;
  return {
    'org_ref.authority': receipt.org_ref.authority, 'org_ref.instance': receipt.org_ref.instance, 'org_ref.id': receipt.org_ref.id,
    status: 'active', owner_version: own.owner_version, display_name: spec.display_name,
    service_contact: null, primary_engineer: null, backup_engineers: [], substitutes: [],
    updated_at: own.updated_at ?? null,
    'owner_binding.binding_schema': OWNER_BINDING_SCHEMA,
    'owner_binding.owner_principal_ref': spec.owner_principal_ref,
    'owner_binding.owner_confirmation_ref': spec.owner_confirmation_ref,
    'owner_binding.idempotency_key': spec.idempotency_key,
    'owner_binding.name_key': nameKey(spec.display_name),
    'owner_binding.plan_digest': b.plan_digest,
    'owner_binding.receipt_digest': receipt.receipt_digest,
    'owner_binding.registered_owner_version': own.owner_version,
    'owner_binding.registered_at': asDate(b.registered_at),
    'owner_binding.history': { $size: 1 },
    // Content of that single event, compared atomically with the archive as well.
    'owner_binding.history.0.event': 'registered',
    'owner_binding.history.0.owner_version': own.owner_version,
    'owner_binding.history.0.plan_digest': b.plan_digest,
    'owner_binding.history.0.at': asDate(b.history[0].at),
    'owner_binding.history.0.operator': b.history[0].operator,
  };
}

export async function planRollback(spec: RegistrationSpec, source: RegistrationSource) {
  const { obs, body } = await rollbackObservation(spec, source);
  if (!body) return { ok: true, mode: 'rollback-plan', action: 'none', result: rollbackResult(spec, obs.own) };
  return { ok: true, mode: 'rollback-plan', action: 'rollback', plan_digest: sha256(canonicalJson(body)), plan: body,
    writes: [{ update_one: spec.organization_collection, set: { status: 'archived' }, inc: { owner_version: 1 }, push: 'owner_binding.history' }] };
}

export async function applyRollback(spec: RegistrationSpec, source: RegistrationSource, providedDigest: string, ctx: OperatorContext) {
  const provided = checkDigest(providedDigest);
  const { obs, body } = await rollbackObservation(spec, source);
  if (!body) {
    if (lastEvent(obs.own.owner_binding)?.plan_digest !== provided) refuse('plan_digest_mismatch');
    return { ok: true, mode: 'rollback', outcome: 'already_rolled_back', result: rollbackResult(spec, obs.own) };
  }
  const digest = sha256(canonicalJson(body));
  if (provided !== digest) refuse('plan_digest_mismatch');
  const version = obs.own.owner_version;
  const updated = await source.archiveIfUnchanged(rollbackFilter(spec, obs.own, obs.receipt!), { event: 'archived_by_rollback',
    at: new Date(ctx.now()), owner_version: version + 1, plan_digest: digest, operator: ctx.operator });
  if (!updated) {
    let again;
    try { again = await rollbackObservation(spec, source); } catch { return refuse('concurrent_change'); }
    if (!again.body && lastEvent(again.obs.own.owner_binding)?.plan_digest === digest) {
      return { ok: true, mode: 'rollback', outcome: 'already_rolled_back', concurrent: true, result: rollbackResult(spec, again.obs.own) };
    }
    return refuse('concurrent_change');
  }
  const event = lastEvent(updated.owner_binding);
  if (updated.status !== 'archived' || updated.owner_version !== version + 1 || event?.event !== 'archived_by_rollback' ||
      event?.plan_digest !== digest || updated.owner_binding?.history?.length !== 2) refuse('post_write_verification_failed');
  return { ok: true, mode: 'rollback', outcome: 'rolled_back', result: rollbackResult(spec, updated) };
}

// ---------------------------------------------------------------------------
// Mongoose adapter over the existing connection-scoped model (no parallel registry).

const ORG_SCAN_PROJECTION = { _id: 0, org_ref: 1, owner_version: 1, status: 1, display_name: 1, service_contact: 1,
  primary_engineer: 1, backup_engineers: 1, substitutes: 1, owner_binding: 1, updated_at: 1 } as const;

export function createMongooseRegistrationSource(connection: Connection, spec: RegistrationSpec): RegistrationSource {
  if (!connection?.db) throw new Error('connection not open');
  const db = connection.db;
  // Same handle shape as db.Supportee: the explicit ticket collection on this connection.
  const ticketHandle: any = { collection: { name: spec.ticket_collection }, db: connection };
  const model = createOrganizationModel(ticketHandle);
  // Raw driver handle on the model's own collection: reads see exactly what is stored,
  // the conditional archive keeps exact filter semantics. Inserts go through the model.
  const orgs = db.collection(model.collection.name);
  const tickets = db.collection(spec.ticket_collection);
  return {
    databaseName: () => db.databaseName,
    organizationCollectionName: () => model.collection.name,
    async collectionNames() { return (await db.listCollections({}, { nameOnly: true }).toArray()).map((c: any) => c.name); },
    async findOrganizations(limit) { return orgs.find({}, { projection: ORG_SCAN_PROJECTION }).limit(limit).toArray(); },
    async findByIdempotencyKey(key) {
      return orgs.findOne({ 'owner_binding.idempotency_key': key }, { projection: ORG_SCAN_PROJECTION });
    },
    async countTicketsOutsideInstance(instance) {
      return tickets.countDocuments({ organization_ref: { $type: 'object' },
        $or: [{ 'organization_ref.authority': { $ne: ORGANIZATION_AUTHORITY } }, { 'organization_ref.instance': { $ne: instance } }] });
    },
    async countTicketsReferencing(ref) { return tickets.countDocuments({ 'organization_ref.id': ref.id }); },
    async listOrganizationIndexes() { return (await orgs.listIndexes().toArray()) as ExistingIndex[]; },
    async createOrganizationIndex(index) {
      await orgs.createIndex(index.key as any, { unique: index.unique,
        ...(index.partialFilterExpression ? { partialFilterExpression: index.partialFilterExpression } : {}) });
    },
    async insertOrganization(doc) { await model.create(doc); },
    async archiveIfUnchanged(filter, event) {
      return orgs.findOneAndUpdate(filter, {
        $set: { status: 'archived', updated_at: event.at }, $inc: { owner_version: 1 },
        $push: { 'owner_binding.history': event },
      } as any, { returnDocument: 'after', projection: ORG_SCAN_PROJECTION });
    },
    async readPublicProjection(ref) {
      const repository = createMongooseOrganizationRepository({ organizationModel: model, ticketModel: ticketHandle,
        registeredInstance: spec.instance });
      return repository.getOrganization(ref);
    },
  };
}
