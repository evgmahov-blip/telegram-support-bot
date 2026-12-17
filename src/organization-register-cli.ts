/**
 * Trusted operator CLI: register one organization and bind its Workspace-confirmed
 * owner principal_ref. Does not start the bot, open HTTP listeners or grant rights.
 *
 *   node build/organization-register-cli.js --spec /abs/protected/spec.json                 # plan (read-only, default)
 *   node build/organization-register-cli.js --spec ... --apply --plan-digest <sha256>          # write exactly the confirmed plan
 *   node build/organization-register-cli.js --spec ... --verify                                 # read-only check of the binding
 *   node build/organization-register-cli.js --spec ... --rollback                               # rollback plan (read-only)
 *   node build/organization-register-cli.js --spec ... --rollback --apply --plan-digest <sha256> # archive own unchanged record
 *
 * Environment (checked before any database call): MONGO_URI (DSN; its path is the database and
 * must equal spec.database), MONGO_COLLECTION (the bot's existing ticket binding; must equal
 * spec.ticket_collection exactly), ORGANIZATION_TRUSTED_INSTANCE_FILE (separate protected file
 * with the pre-verified registered instance; must equal spec.instance).
 * See docs/ORGANIZATION_REGISTRATION.md.
 */
import { randomUUID } from 'crypto';
import { userInfo } from 'os';
import mongoose from 'mongoose';
import {
  applyRegistration, applyRollback, checkRuntimeBinding, createMongooseRegistrationSource, planRegistration, planRollback,
  readProtectedSpecFile, readTrustedInstanceFile, RegistrationError, verifyRegistration,
  type OperatorContext, type RegistrationSource, type RegistrationSpec,
} from './organization-registration';

/** Env var naming the separate protected file with the pre-verified registered instance. */
export const TRUSTED_INSTANCE_ENV = 'ORGANIZATION_TRUSTED_INSTANCE_FILE';

export type Mode = 'plan' | 'apply' | 'verify' | 'rollback-plan' | 'rollback';
export interface CliArgs { mode: Mode; specPath: string; planDigest?: string; }
export interface CliDeps {
  env: Record<string, string | undefined>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  readSpec: (path: string) => { spec: RegistrationSpec; spec_sha256: string; file_id: string };
  readTrustedInstance: (path: string) => { instance: string; sha256: string; file_id: string };
  /** The bot's model-name to collection-name rule (mongoose.pluralize()). */
  pluralize: () => ((name: string) => string) | null;
  connect: (uri: string, spec: RegistrationSpec) => Promise<{ source: RegistrationSource; close: () => Promise<void> }>;
  now: () => number;
  uuid: () => string;
  operator: () => string;
}

const USAGE = 'usage: organization-register-cli --spec <absolute path> [--apply --plan-digest <sha256>] | --verify | --rollback [--apply --plan-digest <sha256>]';

export function parseArgs(argv: string[]): CliArgs {
  const seen = new Set<string>();
  let specPath: string | undefined; let planDigest: string | undefined;
  // Credentials/DSNs must never appear in argv (visible in ps, shell history, audit).
  if (argv.some((arg) => /:\/\/|mongodb/i.test(arg))) throw new RegistrationError('dsn_in_arguments_forbidden', 'input');
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (seen.has(arg)) throw new RegistrationError('duplicate_argument', 'input');
    if (arg.startsWith('--')) seen.add(arg);
    if (arg === '--spec' || arg === '--plan-digest') {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) throw new RegistrationError('argument_value_missing', 'input');
      if (arg === '--spec') specPath = value; else planDigest = value;
    } else if (!['--apply', '--verify', '--rollback'].includes(arg)) {
      throw new RegistrationError('unknown_argument', 'input');
    }
  }
  if (!specPath) throw new RegistrationError('spec_required', 'input');
  const apply = seen.has('--apply'); const verify = seen.has('--verify'); const rollback = seen.has('--rollback');
  if (verify && (apply || rollback || planDigest)) throw new RegistrationError('conflicting_arguments', 'input');
  if (apply !== (planDigest !== undefined)) throw new RegistrationError('apply_requires_plan_digest', 'input');
  const mode: Mode = verify ? 'verify' : rollback ? (apply ? 'rollback' : 'rollback-plan') : apply ? 'apply' : 'plan';
  return { mode, specPath, planDigest };
}

function safeOperator(): string {
  try {
    const user = userInfo().username;
    const sudo = process.env.SUDO_USER;
    return `${user}${sudo && sudo !== user ? ` (sudo:${sudo})` : ''}`.replace(/[^A-Za-z0-9._@:() -]/g, '?').slice(0, 128) || 'unknown';
  } catch { return 'unknown'; }
}

export function defaultDeps(): CliDeps {
  return {
    env: process.env,
    stdout: (text) => process.stdout.write(`${text}\n`),
    stderr: (text) => process.stderr.write(`${text}\n`),
    readSpec: (path) => readProtectedSpecFile(path),
    readTrustedInstance: (path) => readTrustedInstanceFile(path),
    pluralize: () => mongoose.pluralize(),
    async connect(uri, spec) {
      // No dbName option: the database is exactly the one encoded in MONGO_URI (checked in preflight).
      // Dedicated connection for this run only; importing this module never connects.
      const connection = mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000, autoIndex: false, autoCreate: false,
        writeConcern: { w: 'majority' } } as any);
      await connection.asPromise();
      return { source: createMongooseRegistrationSource(connection, spec), close: () => connection.close() };
    },
    now: Date.now,
    uuid: randomUUID,
    operator: safeOperator,
  };
}

/** Never echo driver messages: they may contain hosts or credentials. */
function safeErrorCode(error: any): string | undefined {
  const name = error?.codeName ?? error?.name;
  return typeof name === 'string' && /^[A-Za-z]{1,64}$/.test(name) ? name : undefined;
}

export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
  const audit: Record<string, unknown> = { audit: 'organization_registration', at: new Date(deps.now()).toISOString(), operator: deps.operator() };
  let exitCode = 0; let result: any;
  let close: (() => Promise<void>) | undefined;
  try {
    if (argv.includes('--help')) { deps.stdout(USAGE); return 0; }
    const args = parseArgs(argv);
    audit.mode = args.mode;
    const { spec, spec_sha256, file_id } = deps.readSpec(args.specPath);
    Object.assign(audit, { spec_sha256, instance: spec.instance, database: spec.database,
      organization_collection: spec.organization_collection, idempotency_key: spec.idempotency_key });
    // Preflight, strictly before any source call: existing runtime binding + trusted instance.
    const trustedPath = deps.env[TRUSTED_INSTANCE_ENV];
    if (!trustedPath) throw new RegistrationError('trusted_instance_env_missing', 'input');
    const trusted = deps.readTrustedInstance(trustedPath);
    audit.trusted_instance_sha256 = trusted.sha256;
    checkRuntimeBinding(spec, { mongoUri: deps.env.MONGO_URI, mongoCollection: deps.env.MONGO_COLLECTION,
      trustedInstance: trusted, specFileId: file_id, pluralize: deps.pluralize() });
    const connected = await deps.connect(deps.env.MONGO_URI!, spec);
    close = connected.close;
    const ctx: OperatorContext = { now: deps.now, uuid: deps.uuid, operator: String(audit.operator) };
    const source = connected.source;
    result = args.mode === 'plan' ? await planRegistration(spec, source)
      : args.mode === 'apply' ? await applyRegistration(spec, source, args.planDigest!, ctx)
      : args.mode === 'verify' ? await verifyRegistration(spec, source)
      : args.mode === 'rollback-plan' ? await planRollback(spec, source)
      : await applyRollback(spec, source, args.planDigest!, ctx);
    Object.assign(audit, { outcome: result.outcome ?? result.action, plan_digest: result.plan_digest ?? result.receipt?.plan_digest ?? result.result?.plan_digest,
      org_ref: result.receipt?.org_ref ?? result.result?.org_ref, owner_version: result.current?.owner_version ?? result.result?.owner_version,
      receipt_digest: result.receipt?.receipt_digest ?? result.result?.receipt_digest });
  } catch (error) {
    if (error instanceof RegistrationError) {
      exitCode = error.kind === 'input' ? 2 : 3;
      result = { ok: false, refusal: error.code };
    } else {
      exitCode = 4;
      result = { ok: false, refusal: 'source_unavailable', error: safeErrorCode(error) };
    }
    Object.assign(audit, { outcome: 'refused', refusal: result.refusal, error: result.error });
  } finally {
    if (close) { try { await close(); } catch { /* connection teardown is not part of the outcome */ } }
  }
  deps.stdout(JSON.stringify(result, null, 2));
  // Audit line: no DSN, no owner principal_ref (that stays in the record and the receipt).
  deps.stderr(JSON.stringify(audit));
  if (exitCode === 0 && result?.ok !== true) exitCode = 3;
  return exitCode;
}

if (require.main === module) {
  runCli(process.argv.slice(2), defaultDeps()).then((code) => { process.exitCode = code; },
    () => { process.exitCode = 4; });
}
