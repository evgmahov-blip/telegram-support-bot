/**
 * Workspace «Добавить клиента» -> the existing #65 organization registration, over the private HTTP runtime.
 *
 * One fixed route, POST only: PATH. A separate workload channel (own audience and key, never the owner-read,
 * staff, pl09, cursor or callback key) signs method, path, actor, instance, timestamp, single-use nonce and the
 * SHA-256 of the exact raw body. The owner principal is ONLY the signed actor (Workspace UUIDv4); instance,
 * database, ticket and organization collections come only from this server (binding + the bot's ticket model).
 * The body carries just {op, display_name, idempotency_key, owner_confirmation_ref[, plan_digest]}.
 *
 * Effects are exactly those of planRegistration / applyRegistration / verifyRegistration on the typed Mongoose
 * source of the bot's own connection (no CLI, no second catalog). Nothing here grants rights: Workspace decides
 * who may create and grants its own ACL only after a verified receipt. One audit line per request, fixed codes
 * only: no principal, DSN, key, name or driver text.
 */
import { createHash, randomUUID } from 'crypto';
import type { Model } from 'mongoose';
import { WorkloadVerifierUnavailableError, type WorkloadVerifier } from './organization-auth';
import { validateInstance } from './organization-domain';
import {
  applyRegistration, assertOwnerPrincipalRef, createMongooseRegistrationSource, parseRegistrationSpec, planRegistration,
  RegistrationError, SPEC_SCHEMA, verifyRegistration, type RegistrationSource, type RegistrationSpec,
} from './organization-registration';
import * as log from './logger';

export const PATH = '/internal/v1/organization-registrations';
export const AUDIENCE = 'support-org-register';
export const KEY_ID = 'org-register-v1';
/** Fixed operator of the #65 history entry: the Workspace flow, never a principal. */
export const OPERATOR = 'workspace:add-client';
const MAX_BODY = '4kb';
const BASE = ['display_name', 'idempotency_key', 'owner_confirmation_ref', 'op'];
const FIELDS: Record<string, string[]> = {
  plan: [...BASE].sort(), verify: [...BASE].sort(), apply: [...BASE, 'plan_digest'].sort(),
};

export interface RegistrationRouterConfig {
  sourceInstance: string;
  workloadVerifier: WorkloadVerifier;
  /** The bot's existing ticket model (db.Supportee): its connection and collection define the spec. */
  ticketModel: Pick<Model<any>, 'collection' | 'db'>;
  /** Test seam only (fault injection); production uses the typed Mongoose source of ticketModel.db. */
  sourceFor?: (spec: RegistrationSpec) => RegistrationSource;
  now?: () => number;
  uuid?: () => string;
}

class Refused extends Error { constructor(readonly status: number, readonly code: string) { super(code); } }
const deny = (status: number, code: string): never => { throw new Refused(status, code); };

function audit(op: string, outcome: string) {
  // Fixed vocabulary only (op + outcome code); never principal, name, keys, DSN or error text.
  log.info(`organization-registration op=${/^[a-z]{4,6}$/.test(op) ? op : '-'} outcome=${/^[a-z_]{1,64}$/.test(outcome) ? outcome : 'error'}`);
}

/** Strict body: exact keys for the op, plain strings only. Values are validated by parseRegistrationSpec. */
export function parseRegistrationRequest(raw: Buffer): { op: 'plan' | 'apply' | 'verify'; fields: Record<string, string> } {
  let body: unknown;
  try { body = JSON.parse(raw.toString('utf8')); } catch { return deny(400, 'invalid_request'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) deny(400, 'invalid_request');
  const b = body as Record<string, unknown>;
  const op = b.op;
  if (typeof op !== 'string' || !Object.prototype.hasOwnProperty.call(FIELDS, op)) deny(400, 'invalid_request');
  if (Object.keys(b).sort().join(',') !== FIELDS[op as string].join(',')) deny(400, 'invalid_request');
  if (Object.values(b).some((v) => typeof v !== 'string')) deny(400, 'invalid_request');
  return { op: op as 'plan' | 'apply' | 'verify', fields: b as Record<string, string> };
}

export function createOrganizationRegistrationRouter(config: RegistrationRouterConfig) {
  const sourceInstance = validateInstance(config.sourceInstance);
  if (!config.workloadVerifier) throw new Error('registration workload verifier required');
  const model = config.ticketModel;
  if (!model?.collection?.name || !model.db) throw new Error('existing ticket model required');
  const express = require('express');
  const router = express.Router();
  router.use(express.raw({ type: () => true, limit: MAX_BODY }));

  /** Server-owned spec: instance, database and collections never come from the request. */
  function specOf(owner: string, f: Record<string, string>): RegistrationSpec {
    const database = (model.db as any).db.databaseName;
    const ticket = model.collection.name;
    return parseRegistrationSpec({ schema: SPEC_SCHEMA, instance: sourceInstance, database, ticket_collection: ticket,
      organization_collection: `${ticket}_organizations`, display_name: f.display_name,
      idempotency_key: f.idempotency_key, owner_principal_ref: owner, owner_confirmation_ref: f.owner_confirmation_ref });
  }

  router.use(async (req: any, res: any) => {
    let op = '-';
    try {
      if ((req.baseUrl || '') + req.path !== PATH) deny(404, 'not found');
      if (req.method !== 'POST') deny(405, 'method not allowed');
      if (req.originalUrl !== PATH) deny(400, 'invalid request');            // no query string, exact path bytes
      const raw: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      let actor: string;
      try {
        actor = (await config.workloadVerifier.verify({ method: req.method, path: PATH, query: '', headers: req.headers,
          bodyDigest: createHash('sha256').update(raw).digest('hex') })).principal_ref;
      } catch (error) {
        return error instanceof WorkloadVerifierUnavailableError ? deny(503, 'source unavailable') : deny(401, 'unauthorized');
      }
      // The signed actor IS the owner. Anything but the Workspace UUIDv4 principal is refused before any read.
      let owner: string;
      try { owner = assertOwnerPrincipalRef(actor); } catch { return deny(403, 'forbidden'); }
      const request = parseRegistrationRequest(raw);
      op = request.op;
      if (!(model.db as any)?.db) deny(503, 'source unavailable');      // connection not open: no partial spec
      let spec: RegistrationSpec;
      try { spec = specOf(owner, request.fields); } catch (error) {
        if (error instanceof RegistrationError) deny(400, error.code);
        throw error;
      }
      const source = config.sourceFor ? config.sourceFor(spec) : createMongooseRegistrationSource(model.db as any, spec);
      const ctx = { now: config.now ?? Date.now, uuid: config.uuid ?? randomUUID, operator: OPERATOR };
      let result: any;
      if (op === 'plan') {
        const p = await planRegistration(spec, source);
        result = { action: p.action, plan_digest: p.plan_digest, plan: p.plan, writes: p.writes, index_status: p.index_status,
          ...(p.receipt ? { receipt: p.receipt } : {}) };
      } else if (op === 'apply') {
        const a: any = await applyRegistration(spec, source, request.fields.plan_digest, ctx);
        result = { outcome: a.outcome, receipt: a.receipt };
      } else {
        const v = await verifyRegistration(spec, source);
        result = { outcome: v.outcome, receipt: v.receipt };
      }
      audit(op, result.outcome ?? `plan_${result.action}`);
      return res.status(200).json({ schema_version: 1, op, ...result });
    } catch (error) {
      if (error instanceof Refused) {
        audit(op, error.code.replace(/ /g, '_'));
        return res.status(error.status).json({ schema_version: 1, error: error.code });
      }
      if (error instanceof RegistrationError) {
        audit(op, error.code);
        return res.status(error.kind === 'input' ? 400 : 409).json({ schema_version: 1, error: error.code });
      }
      // Driver/adapter failures: outcome unknown to the caller, never forwarded.
      audit(op, 'source_unavailable');
      return res.status(503).json({ schema_version: 1, error: 'source unavailable' });
    }
  });
  // Express body-parser errors (oversized/aborted body) never reach the handler above.
  router.use((_error: unknown, _req: any, res: any, _next: any) => {
    audit('-', 'invalid_body');
    res.status(400).json({ schema_version: 1, error: 'invalid request' });
  });
  return router;
}
