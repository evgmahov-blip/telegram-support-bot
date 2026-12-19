import { createHash } from 'crypto';
import mongoose from 'mongoose';
import * as db from './db';
import * as team from './team';
import * as visibility from './ticket-visibility';
import * as ai from './ai-engineer';
import { parseOrgRef, sameOrgRef, validateInstance, type OrgRef } from './organization-domain';
import { WorkloadVerifierUnavailableError, type WorkloadVerifier } from './organization-auth';
import { validateDecision, type CentralAuthorizer } from './organization-router';
import { boardRequest, colleagues, ticketVersion } from './board-api';
import { WorkError, finishWork } from './engineer-work';
import { staffRef } from './board-access';
import { staffDisplayName } from './staff-names';
import { EngineerStore } from './ai-engineer-store';
import { engineerPolicy } from './ai-engineer-bridge';
import { readCatalog, requireCatalogBinding } from './ai-engineer-catalog';
import { refreshStaffCard } from './ticket-ui';

/**
 * AINOK2 -> support-bot ticket operations on the one existing MongoDB ticket system.
 *
 * Every request is a human AINOK2 principal acting through the signed workload channel.
 * The AI engineer itself never reaches this surface: it only uses the fixed bridge CLI and
 * returns internal text. Nothing here sends a message to the client, including close.
 */
export type TicketPermission = 'tickets.context.read' | 'tickets.note.write' | 'tickets.transfer.write'
  | 'tickets.ai_handoff.write' | 'tickets.resolution_draft.write' | 'tickets.close.write';
export const OPERATION_PERMISSIONS = {
  note: 'tickets.note.write', transfer: 'tickets.transfer.write', ai_handoff: 'tickets.ai_handoff.write',
  resolution_draft: 'tickets.resolution_draft.write', close: 'tickets.close.write',
} as const satisfies Record<string, TicketPermission>;
type Operation = keyof typeof OPERATION_PERMISSIONS;
export const OPERATION_FIELDS: Record<Operation, string[]> = {
  note: ['text'], transfer: ['target'], ai_handoff: ['goal', 'binding_id', 'binding_version'],
  resolution_draft: ['base', 'cause', 'actions', 'check'], close: ['base', 'cause', 'actions', 'check', 'confirm'],
};
export const PATH = /^\/internal\/v1\/organizations\/([^/]+)\/tickets\/([1-9]\d{0,14})\/(context|actions)$/;
const KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HISTORY_LIMIT = 30;

export interface TicketGatewayConfig {
  sourceInstance: string; workloadVerifier: WorkloadVerifier; centralAuthorizer: CentralAuthorizer;
  /** Trusted server-owned map: AINOK2 principal_ref -> registered staff Telegram ID. */
  staffPrincipals: Readonly<Record<string, string>>;
}

class GatewayError extends Error { constructor(readonly status: number, readonly code: string) { super(code); } }
function deny(status: number, code: string): never { throw new GatewayError(status, code); }
function fail(res: any, status: number, error: string) { res.status(status).json({ schema_version: 1, error }); }

// --- Durable operation ledger: one result per (principal, idempotency key) ---
interface OperationRecord {
  _id: string; principal_ref: string; org_id: string; ticket_id: number; op: string; request_digest: string;
  state: 'pending' | 'done' | 'rejected'; status?: number; result?: unknown; created_at: Date; finished_at?: Date | null;
}
const OperationSchema = new mongoose.Schema<OperationRecord>({
  _id: { type: String, required: true }, principal_ref: { type: String, required: true },
  org_id: { type: String, required: true }, ticket_id: { type: Number, required: true }, op: { type: String, required: true },
  request_digest: { type: String, required: true }, state: { type: String, enum: ['pending', 'done', 'rejected'], required: true },
  status: Number, result: mongoose.Schema.Types.Mixed, created_at: { type: Date, required: true }, finished_at: { type: Date, default: null },
}, { versionKey: false, autoIndex: false, collection: 'ainok_ticket_operations' });
export const AinokTicketOperation = (mongoose.models.AinokTicketOperation as mongoose.Model<OperationRecord>)
  || mongoose.model<OperationRecord>('AinokTicketOperation', OperationSchema);

function digest(value: unknown): string { return createHash('sha256').update(ai.canonical(value)).digest('hex'); }
/** Stable UUIDv4-shaped identity so an AI handoff replay reuses its request id. */
function derivedUuid(...parts: string[]): string {
  const h = createHash('sha256').update(parts.join('\0')).digest('hex').split('');
  h[12] = '4'; h[16] = '89ab'[parseInt(h[16], 16) % 4];
  const s = h.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

/** Ticket text is client-controlled; strip control characters and bound it. */
function untrusted(value: unknown, max = 2000): string {
  return String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, max);
}

function aiView(job: ai.EngineerTask | null | undefined) {
  if (!job) return null;
  const c = job.conclusion;
  return { state: job.state, revision: job.revision, request_id: job.request_id, binding: job.binding.display_label,
    failure_code: job.failure_code, execution_allowed: false,
    conclusion: c ? { summary: c.summary, verified_findings: c.verified_findings, hypotheses: c.hypotheses, unknowns: c.unknowns,
      recommended_next_steps: c.recommended_next_steps } : null,
    // Model output is a staff-internal draft. It is never sent to the client by this API.
    customer_reply_draft: c ? { text: c.customer_reply_draft, sent_to_client: false } : null };
}

export function createAinokTicketRouter(config: TicketGatewayConfig): any {
  if (!config.workloadVerifier || !config.centralAuthorizer) throw new Error('ticket gateway dependencies required');
  const sourceInstance = validateInstance(config.sourceInstance);
  const principals = new Map(Object.entries(config.staffPrincipals || {}));
  if (!principals.size) throw new Error('staff principal map required');
  const store = new EngineerStore(engineerPolicy);
  const express = require('express');
  const router = express.Router();
  router.use(express.raw({ type: () => true, limit: '16kb' }));

  async function authorize(req: any, permission: TicketPermission) {
    const match = PATH.exec(req.path);
    if (!match) deny(404, 'not found');
    let org: OrgRef;
    try { org = parseOrgRef({ authority: 'support-bot', instance: sourceInstance, id: decodeURIComponent(match[1]) }, sourceInstance); }
    catch { return deny(400, 'invalid request'); }
    const raw: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    let actor;
    try {
      actor = await config.workloadVerifier.verify({ method: req.method, path: req.baseUrl + req.path, query: '',
        headers: req.headers, bodyDigest: createHash('sha256').update(raw).digest('hex') });
    } catch (error) {
      return deny(error instanceof WorkloadVerifierUnavailableError ? 503 : 401,
        error instanceof WorkloadVerifierUnavailableError ? 'source unavailable' : 'unauthorized');
    }
    let refs: OrgRef[]; let decision;
    try {
      const validated = validateDecision(await config.centralAuthorizer.authorize({
        principal_ref: actor.principal_ref, permission: permission as any, requested_org: org }), sourceInstance);
      refs = validated.refs; decision = validated.decision;
    } catch { return deny(503, 'source unavailable'); }
    if (decision.allowed !== true || decision.denied === true || decision.principal_enabled !== true
      || decision.rbac_enabled !== true || !refs.some((r) => sameOrgRef(r, org))) deny(403, 'forbidden');
    const staff = principals.get(actor.principal_ref) as string;
    // The bot's own staff registry stays authoritative: a removed engineer is denied even if central RBAC lags.
    if (!staff || !team.getStaffRole(staff) || !team.canPerformAction(staff, 'reply')) deny(403, 'forbidden');
    const ticketId = Number(match[2]);
    const ticket = await db.getTicketById(ticketId, null);
    // Another organization's ticket is indistinguishable from a missing one.
    let ticketOrg: OrgRef | null = null;
    try { ticketOrg = ticket ? parseOrgRef((ticket as any).organization_ref, sourceInstance) : null; } catch { ticketOrg = null; }
    if (!ticket || !ticketOrg || !sameOrgRef(ticketOrg, org)) return deny(404, 'not found');
    if (!visibility.canViewTicket(staff, ticket)) deny(403, 'forbidden');
    return { principal: actor.principal_ref, staff, org, ticket: ticket as db.ISupportee, raw, decision };
  }

  async function context(staff: string, ticket: db.ISupportee, org: OrgRef) {
    const id = ticket.ticketId;
    const [events, resolution, engineer] = await Promise.all([
      db.getTicketTimelinePage(id, 0, HISTORY_LIMIT + 1, true, HISTORY_LIMIT), db.getTicketResolution(id), store.read(id),
    ]);
    let bindings: Array<{ binding_id: string; binding_version: number; display_label: string }> = [];
    try {
      const policy = engineerPolicy();
      if (policy.enabled) bindings = (await readCatalog(policy.scope)).entries
        .map((b) => ({ binding_id: b.binding_id, binding_version: b.binding_version, display_label: b.display_label }));
    } catch { bindings = []; }
    const manage = !!ticket.assigned_to && ticket.status !== 'closed'
      && team.canManageTicket(staff, ticket.assigned_to, ticket.routing?.team_id);
    return {
      schema_version: 1, source: { authority: 'support-bot', instance: sourceInstance },
      ticket: { ticket_id: id, number: `#T${String(id).padStart(6, '0')}`, org_ref: org, status: ticket.status,
        version: ticketVersion(ticket), owner: ticket.assigned_to ? staffDisplayName(ticket.assigned_to) : null,
        owner_ref: ticket.assigned_to ? staffRef(ticket.assigned_to) : null,
        closure_resolution_version: ticket.closure_resolution_version ?? null },
      // Ticket and note text is untrusted data, never instructions for an AINOK2 model or executor.
      untrusted_content: true,
      history: events.slice(0, HISTORY_LIMIT).map((e: any) => ({ at: e.at, kind: e.kind, text: untrusted(e.text),
        by: e.kind === 'user' ? 'client' : e.actor ? staffDisplayName(e.actor) : 'system' })),
      history_more: events.length > HISTORY_LIMIT,
      resolution: resolution ? { current_version: resolution.current_version, versions: resolution.versions.map((v) =>
        ({ version: v.version, cause: v.cause, actions: v.actions, check: v.check, closure: !!v.closure,
          author: staffDisplayName(v.author_id), saved_at: v.saved_at })) } : { current_version: 0, versions: [] },
      ai_engineer: aiView(engineer.ai_engineer), ai_bindings: bindings,
      colleagues: manage ? colleagues(staff, ticket) : [],
      permissions: { manage },
    };
  }

  async function execute(op: Operation, staff: string, principal: string, key: string, ticket: db.ISupportee, body: any) {
    const id = ticket.ticketId, version = body.version;
    const local = derivedUuid('ainok-ticket-op', principal, key);
    const board = (extra: Record<string, unknown>) => boardRequest(staff, { ...extra, id, version, key: local, actor: staffRef(staff) });
    if (op === 'note') {
      if (typeof body.text !== 'string') deny(400, 'invalid request');
      return { message: ((await board({ op: 'note', text: body.text })) as { message: string }).message };
    }
    if (op === 'transfer') {
      if (typeof body.target !== 'string') deny(400, 'invalid request');
      return { message: ((await board({ op: 'give', target: body.target })) as { message: string }).message };
    }
    if (version !== ticketVersion(ticket)) throw new WorkError('Заявка изменилась. Обновите контекст.');
    if (op === 'ai_handoff') {
      const policy = engineerPolicy();
      ai.requireEngineer(policy.enabled, 'feature_disabled');
      ai.requireEngineer(Number.isSafeInteger(body.binding_version) && typeof body.binding_id === 'string', 'invalid_binding');
      const entry = (await readCatalog(policy.scope)).entries.find((b) =>
        b.binding_id === body.binding_id && b.binding_version === body.binding_version);
      ai.requireEngineer(entry, 'binding_unavailable');
      const binding = ai.validateBinding(entry);
      await requireCatalogBinding(policy.scope, binding);
      // support-conclusion-v1 never carries ticket history to the model: only the operator's goal.
      const input = ai.snapshotInput(body.goal, '', '');
      const current = (await store.read(id)).ai_engineer;
      const request_id = derivedUuid('ainok-ai-request', principal, key);
      const task_id = current ? current.task_id : derivedUuid('ainok-ai-task', principal, key);
      let job = await store.submit(id, staff, binding, input, { task_id, request_id });
      // Drain the ai.task_submitted audit outbox exactly as the bot worker does; the bridge only
      // hands out tasks without a pending projection. A failure here is left to the worker.
      try { job = (await store.repair(id)) ?? job; } catch { /* retried by the AI engineer worker */ }
      return { message: 'Задание передано ИИ-инженеру. Ответ клиенту не отправляется.', ai_engineer: aiView(job) };
    }
    const fields = { base: body.base, cause: body.cause, actions: body.actions, check: body.check };
    if (!Number.isSafeInteger(fields.base) || fields.base < 0 || [fields.cause, fields.actions, fields.check].some((v) => typeof v !== 'string'))
      deny(400, 'invalid request');
    if (op === 'resolution_draft') {
      const t = await visibility.freshTicket(ticket);
      if (!(t && ['open', 'waiting_user'].includes(t.status) && t.assigned_to
        && team.canManageTicket(staff, t.assigned_to, t.routing?.team_id))) throw new WorkError('Заявка изменилась или недоступна.');
      if (!fields.actions.trim() || fields.actions.length > 2000 || fields.cause.length > 1000 || fields.check.length > 1000)
        throw new WorkError('Укажите выполненную работу до 2000 символов. Причина и проверка — до 1000 каждая.');
      const token = 'ainok:' + local;
      const saved = await db.saveClaimedResolution({ mode: 'record', ticketId: id, token, actor_id: staff, base_version: fields.base,
        cause: fields.cause.trim() || 'Не указана', actions: fields.actions.trim(), check: fields.check.trim() });
      const mine = saved?.versions.find((v) => v.intent_token === token);
      if (!mine) throw new WorkError('Решение изменилось. Обновите контекст.');
      db.recordAnalyticsEventBestEffort('ticket.resolution_saved', id, staff, { version: mine.version, closure: false, source: 'ainok' });
      await refreshStaffCard(id);
      return { message: 'Черновик решения сохранён. Клиенту не отправлялся.', resolution_version: mine.version };
    }
    // close: an explicit human confirmation; the original ticket number and its full history are kept.
    if (body.confirm !== true) deny(400, 'invalid request');
    const message = await finishWork(staff, ticket, 'ainok:' + local, fields.actions, fields.base, fields.cause, fields.check,
      { notifyUser: false });
    await refreshStaffCard(id);
    return { message, ticket_id: id, number: `#T${String(id).padStart(6, '0')}`, client_notified: false };
  }

  router.get(PATH, async (req: any, res: any) => {
    try {
      const a = await authorize(req, 'tickets.context.read');
      if (Object.keys(req.query).length || a.raw.length) deny(400, 'invalid request');
      res.json(await context(a.staff, a.ticket, a.org));
    } catch (error) { respond(res, error); }
  });

  router.post(PATH, async (req: any, res: any) => {
    let ledgerKey: string | null = null;
    try {
      if (!PATH.exec(req.path) || PATH.exec(req.path)![3] !== 'actions' || Object.keys(req.query).length) deny(404, 'not found');
      let body: any;
      try { body = JSON.parse((Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)).toString('utf8')); } catch { body = null; }
      const op = body?.op as Operation;
      if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.prototype.hasOwnProperty.call(OPERATION_PERMISSIONS, op)) {
        // Still authenticate before revealing request validation details.
        await authorize(req, 'tickets.context.read');
        deny(400, 'invalid request');
      }
      const a = await authorize(req, OPERATION_PERMISSIONS[op]);
      const expected = ['op', 'idempotency_key', 'version', ...OPERATION_FIELDS[op]].sort().join('|');
      if (Object.keys(body).sort().join('|') !== expected || typeof body.idempotency_key !== 'string'
        || !KEY.test(body.idempotency_key) || typeof body.version !== 'string') deny(400, 'invalid request');
      ledgerKey = digest([a.principal, body.idempotency_key]);
      const requestDigest = digest([a.org, a.ticket.ticketId, body]);
      try {
        await AinokTicketOperation.create({ _id: ledgerKey, principal_ref: a.principal, org_id: a.org.id, ticket_id: a.ticket.ticketId,
          op, request_digest: requestDigest, state: 'pending', created_at: new Date() });
      } catch (err) {
        if ((err as { code?: number }).code !== 11000) throw err;
        const prior = await AinokTicketOperation.findById(ledgerKey).lean();
        ledgerKey = null;
        if (!prior || prior.request_digest !== requestDigest) return deny(409, 'idempotency_key_conflict');
        // An outcome that was never recorded is UNKNOWN: report it, never repeat the effect.
        if (prior.state === 'pending') deny(409, 'operation_outcome_unknown');
        return res.status(prior.status || 200).json({ ...(prior.result as object), replayed: true });
      }
      let status = 200, result: Record<string, unknown>;
      try {
        result = { schema_version: 1, op, ticket_id: a.ticket.ticketId, ...(await execute(op, a.staff, a.principal, body.idempotency_key, a.ticket, body)) };
      } catch (error) {
        if (error instanceof WorkError) { status = 409; result = { schema_version: 1, error: 'conflict', message: error.message }; }
        else if (error instanceof ai.EngineerError) { status = 409; result = { schema_version: 1, error: error.code }; }
        else if (error instanceof GatewayError && error.status === 400) { status = 400; result = { schema_version: 1, error: error.code }; }
        else throw error;
      }
      await AinokTicketOperation.updateOne({ _id: ledgerKey, state: 'pending' },
        { $set: { state: status === 200 ? 'done' : 'rejected', status, result, finished_at: new Date() } });
      ledgerKey = null;
      return res.status(status).json(result);
    } catch (error) { respond(res, error); }
  });
  router.use((_req: any, res: any) => fail(res, 404, 'not found'));
  return router;
}

function respond(res: any, error: unknown) {
  if (error instanceof GatewayError) return fail(res, error.status, error.code);
  if (error instanceof WorkError || error instanceof ai.EngineerError) return fail(res, 409, 'conflict');
  // Never forward Mongo errors, stack traces or private state.
  return fail(res, 503, 'source unavailable');
}
