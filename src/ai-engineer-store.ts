import mongoose from 'mongoose';
import type { OrgRef } from './organization-domain';
import { randomUUID } from 'crypto';
import { Supportee } from './db';
import * as db from './db';
import cache from './cache';
import * as task from './ai-engineer';
import type { EngineerTask, EngineerPolicy, TicketAuthority, Binding, TaskInput, TicketContext } from './ai-engineer';

export interface EngineerTicket extends TicketAuthority { ai_engineer?: EngineerTask | null }

// Created lazily: simply importing the disabled feature adds no collections/indexes.
function archiveModel(): mongoose.Model<any> {
  if (mongoose.models.AIEngineerRevision) return mongoose.models.AIEngineerRevision;
  const schema = new mongoose.Schema({
    scope: { type: String, required: true }, ticket_id: { type: Number, required: true },
    task_id: { type: String, required: true }, revision: { type: Number, required: true },
    request_id: { type: String, required: true }, digest: { type: String, required: true },
    payload: { type: mongoose.Schema.Types.Mixed, required: true },
    continuation: { type: mongoose.Schema.Types.Mixed, required: false },
    continuation_digest: { type: String, required: false },
  });
  schema.index({ scope: 1, ticket_id: 1, task_id: 1, revision: 1 }, { unique: true });
  schema.index({ scope: 1, request_id: 1 }, { unique: true });
  return mongoose.model('AIEngineerRevision', schema);
}
export async function initializeEngineerIndexes(): Promise<void> { await archiveModel().init(); }
export async function readEngineerRevision(scope: string, ticketId: number, taskId: string, revision: number): Promise<Record<string, any> | null> {
  task.requireEngineer(Number.isSafeInteger(revision) && revision > 0, 'invalid_revision');
  const stored = await archiveModel().findOne({ scope, ticket_id: ticketId, task_id: taskId, revision }).lean() as any;
  if (!stored) return null;
  task.requireEngineer(task.digest(stored.payload) === stored.digest, 'archive_conflict');
  return stored.payload;
}
/** Read-only: true when this request id was already archived under any ticket/task/revision of the scope (spent). */
export async function engineerRequestArchived(scope: string, requestId: string): Promise<boolean> {
  return !!(await archiveModel().exists({ scope, request_id: requestId }));
}
export function knownBotSecrets(): string[] {
  const c = cache.config;
  return [c.bot_token, c.llm_api_key, c.slack_bot_token, c.discord_bot_token, c.api_token, c.mongodb_uri]
    .filter((v): v is string => typeof v === 'string' && v.length >= 8);
}
/**
 * Allowlisted, read-only ticket-service snapshot for a gateway handoff: the ticket status and the latest client
 * message (redacted, bounded). Nothing else of the ticket (ids, names, staff, notes, metadata) is read into it.
 */
export async function captureTicketContext(ticket: Pick<TicketAuthority, 'ticketId' | 'status'>,
  secrets: string[] = knownBotSecrets()): Promise<Omit<TicketContext, 'captured_at'>> {
  task.requireEngineer(task.ACTIVE_TICKETS.includes(ticket.status as typeof task.ACTIVE_TICKETS[number]), 'not_authorized');
  const last = await db.getLastClientMessage(ticket.ticketId);
  const at = last ? new Date(last.at).getTime() : NaN;
  return { schema: task.TICKET_CONTEXT_SCHEMA, source: 'support-ticket-service', untrusted_content: true,
    infrastructure_checked: false, ticket_status: ticket.status as TicketContext['ticket_status'],
    last_client_message: last && Number.isSafeInteger(at) && at > 0 ? { at, text: task.ticketContextText(last.text, secrets) } : null };
}
export interface AdmissionFence {
  owner: string | null; epoch: number; base_request: string | null;
  draft?: { token: string; version: number; compose_version: number; actor: string; chat: string; thread: number | null };
}
function checkAdmission(ticket: EngineerTicket, fence?: AdmissionFence): void {
  if (!fence) return;
  task.requireEngineer((ticket.assigned_to ?? null) === fence.owner && (ticket.ai_epoch ?? 0) === fence.epoch
    && (ticket.ai_engineer?.request_id ?? null) === fence.base_request, 'authority_changed');
}
/** Applied in the SAME atomic write that admits a task/rework, after all awaits. */
export function admissionDraftFilter(draft: NonNullable<AdmissionFence['draft']>, now = new Date()): Record<string, unknown> {
  return { pending_reply_staff_id: draft.actor, pending_reply_chat_id: draft.chat,
    pending_reply_thread_id: draft.thread, pending_reply_kind: 'note',
    pending_reply_version: draft.compose_version, pending_reply_expires_at: { $gt: now },
    'ai_engineer_draft.token': draft.token, 'ai_engineer_draft.version': draft.version,
    'ai_engineer_draft.compose_version': draft.compose_version, 'ai_engineer_draft.step': 'preview' };
}
/** Canary computational writes re-assert the admitted ticket/owner/epoch on the live document. */
export function canaryWriteFilter(admission: task.CanaryAdmission, ticket: EngineerTicket, next: EngineerTask): Record<string, unknown> {
  task.requireEngineer(ticket.ticketId === admission.ticket_id && (ticket.assigned_to ?? null) === admission.expected_owner
    && (ticket.ai_epoch ?? 0) === admission.ticket_epoch && next.request_id === admission.request_id
    && next.revision === admission.revision, 'canary_not_admitted');
  return { ticketId: admission.ticket_id, assigned_to: admission.expected_owner, $expr: { $and: [
    { $eq: [{ $ifNull: ['$ai_epoch', 0] }, ticket.ai_epoch ?? 0] },
    { $eq: [{ $ifNull: ['$ai_epoch', 0] }, admission.ticket_epoch] },
  ] } };
}

export interface EngineerPersistence {
  read(ticketId: number): Promise<EngineerTicket | null>;
  compareAndSet(ticket: EngineerTicket, previous: EngineerTask | null, next: EngineerTask, fence?: AdmissionFence,
    admission?: task.CanaryAdmission | null): Promise<EngineerTicket | null>;
  archive(snapshot: Record<string, unknown>, continuation?: task.Continuation | null): Promise<void>;
  emit(ticketId: number, pending: task.Projection, requestId: string, revision: number): Promise<void>;
}

export const mongoEngineerPersistence: EngineerPersistence = {
  async read(ticketId) {
    const ticket = await Supportee.findOne({ ticketId }).lean();
    if (!ticket) return null;
    // Unlike the legacy convenience helper, errors here propagate: admission is fail-closed.
    const banned = await db.UserBan.exists({ userid: ticket.userid, messenger: ticket.messenger });
    return { ...ticket, ai_banned: Boolean(banned) } as unknown as EngineerTicket;
  },
  async compareAndSet(ticket, previous, next, fence, admission) {
    const filter: Record<string, unknown> = { ticketId: ticket.ticketId, status: ticket.status,
      assigned_to: ticket.assigned_to ?? null,
      $expr: { $eq: [{ $ifNull: ['$ai_epoch', 0] }, ticket.ai_epoch ?? 0] } };
    if (previous) {
      filter['ai_engineer.request_id'] = previous.request_id;
      filter['ai_engineer.version'] = previous.version;
    } else filter.ai_engineer = null;
    if (fence?.draft) {
      Object.assign(filter, admissionDraftFilter(fence.draft));
    }
    if (admission) Object.assign(filter, canaryWriteFilter(admission, ticket, next));
    if (admission?.revision === 2 && previous?.revision === 1 && next.ticket_context) {
      task.requireEngineer(next.org_ref?.authority === 'support-bot', 'canary_revision_ineligible');
      Object.assign(filter, { messenger: 'manual', userid: /^MANUAL:/, linked_client_id: null, external_contact: null,
        ai_engineer_draft: null, 'ai_engineer.revision': 1, 'ai_engineer.state': 'stale',
        'ai_engineer.failure_code': 'authority_changed', 'ai_engineer.conclusion': null,
        'ai_engineer.collector_receipt': null, 'ai_engineer.summarizer_receipt': null,
        'ai_engineer.collector': null, 'ai_engineer.summarizer': null, 'ai_engineer.checks': null,
        'ai_engineer.projection_pending': null, 'ai_engineer.execution_allowed': false,
        'ai_engineer.continuation': null, 'ai_engineer.attempts': 1,
        'organization_ref.id': next.org_ref.id, 'organization_ref.instance': next.org_ref.instance,
        'organization_ref.authority': next.org_ref.authority });
    }
    return await Supportee.findOneAndUpdate(filter, { $set: { ai_engineer: next } }, { new: true }).lean() as unknown as EngineerTicket | null;
  },
  async archive(snapshot, continuation) {
    const model = archiveModel();
    const key = { scope: snapshot.scope, ticket_id: snapshot.ticket_id, task_id: snapshot.task_id, revision: snapshot.revision };
    const hash = task.digest(snapshot);
    try {
      await model.updateOne(key, { $setOnInsert: { ...key, request_id: snapshot.request_id, digest: hash, payload: snapshot } }, { upsert: true });
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
    }
    if (continuation) {
      await model.updateOne({ ...key, continuation_digest: { $exists: false } },
        { $set: { continuation, continuation_digest: task.digest(continuation) } });
    }
    const stored = await model.findOne(key).lean() as unknown as {
      digest: string; payload: unknown; continuation_digest?: string; continuation?: unknown;
    } | null;
    task.requireEngineer(stored && stored.digest === hash && task.digest(stored.payload) === hash, 'archive_conflict');
    if (continuation) task.requireEngineer(stored.continuation_digest === task.digest(continuation)
      && task.digest(stored.continuation) === task.digest(continuation), 'continuation_conflict');
  },
  async emit(ticketId, pending, requestId, revision) {
    await db.recordAIEngineerEvent(pending.event_id, pending.type, ticketId, pending.actor_id,
      { request_id: requestId, revision, projection_id: pending.id });
  },
};

/** No tool access: all side effects here are ticket state, immutable archive and audit. */
export class EngineerStore {
  constructor(private readonly policy: () => EngineerPolicy,
    private readonly persistence: EngineerPersistence = mongoEngineerPersistence,
    private readonly clock: () => number = Date.now) {}

  async read(ticketId: number): Promise<EngineerTicket> {
    task.requireEngineer(Number.isSafeInteger(ticketId) && ticketId > 0, 'invalid_ticket');
    const ticket = await this.persistence.read(ticketId);
    task.requireEngineer(ticket, 'ticket_missing');
    return ticket;
  }
  private access(ticket: EngineerTicket, actor: string) {
    task.requireEngineer(task.authorized(this.policy(), ticket, actor), 'not_authorized');
  }
  /** Computational writes (admit/claim/renew/publish) are canary-gated; human control and repair are not. */
  private async commit(ticket: EngineerTicket, previous: EngineerTask | null, next: EngineerTask, fence?: AdmissionFence,
    computational = false): Promise<EngineerTask> {
    const policy = this.policy();
    const admission = computational ? task.canaryWindow(policy, this.clock()) : null;
    if (admission) task.requireEngineer(task.canaryMatches(policy, next), 'canary_not_admitted');
    const updated = await this.persistence.compareAndSet(ticket, previous, next, fence, admission);
    task.requireEngineer(updated?.ai_engineer, 'state_changed');
    return updated.ai_engineer;
  }
  async submit(ticketId: number, actor: string, binding: Binding, input: TaskInput,
    ids?: { task_id: string; request_id: string }, fence?: AdmissionFence, orgRef?: OrgRef,
    ticketContext?: Omit<TicketContext, 'captured_at'>, routing?: task.RoutingAttributes): Promise<EngineerTask> {
    const ticket = await this.read(ticketId);
    const previous = ticket.ai_engineer ?? null;
    const policy = this.policy();
    task.requireEngineer(task.authorized(policy, ticket, actor), 'not_authorized');
    const admissionFingerprint = task.policyFingerprint(policy);
    if (ids && previous?.request_id === ids.request_id) {
      if (task.current(previous, ticket, policy)) {
        task.requireEngineer(previous.requested_by === actor
          && previous.input_digest === task.digest(task.snapshotInput(input.goal, input.history, input.feedback))
          && task.digest(previous.binding) === task.digest(binding)
          && task.digest(previous.org_ref ?? null) === task.digest(orgRef ?? null)
          && !!previous.ticket_context === !!ticketContext
          && task.digest(previous.routing_attributes ? task.staffRoutingAttributes(previous.routing_attributes) : null)
            === task.digest(routing ? task.validateRoutingAttributes(routing) : null), 'request_conflict');
        return previous;
      }
      // A stale immutable request is never reusable. In canary mode, report a changed
      // owner/epoch/admission fence before the terminal identity conflict.
      const admission = task.canaryWindow(policy, this.clock());
      if (admission) task.requireEngineer(task.canaryMatches(policy, { scope: policy.scope, ticket_id: ticket.ticketId,
        request_id: ids.request_id, revision: (previous?.revision ?? 0) + 1, expected_owner: ticket.assigned_to ?? null,
        ticket_epoch: ticket.ai_epoch ?? 0, requested_by: actor, binding }), 'canary_not_admitted');
      task.requireEngineer(false, 'request_conflict');
    }
    // Canary: the caller must carry the pre-selected request UUID; never mint one here.
    // Checked before any archive side effect; createTask and the CAS re-check it.
    if (policy.canary) {
      task.requireEngineer(ids, 'canary_identity_required');
      task.canaryWindow(policy, this.clock());
      task.requireEngineer(task.canaryMatches(policy, { scope: policy.scope, ticket_id: ticket.ticketId,
        request_id: ids.request_id, revision: (previous?.revision ?? 0) + 1, expected_owner: ticket.assigned_to ?? null,
        ticket_epoch: ticket.ai_epoch ?? 0, requested_by: actor, binding }), 'canary_not_admitted');
      // Canary v2 (ticket context): revision 1 on a fresh ticket, or exactly the owner-admitted revision 2 after one
      // expired stale v2 revision 1 that left nothing behind. Re-asserted by the CAS on previous request/version.
      if (ticketContext) task.requireEngineer(policy.canary.admission && task.canaryRevisionTwoAllowed(previous, policy.canary.admission, this.clock()),
        'canary_revision_ineligible');
      if (ticketContext && policy.canary.admission?.revision === 2) {
        task.requireEngineer(orgRef?.authority === 'support-bot' && !!previous?.org_ref
          && task.digest(previous.org_ref) === task.digest(orgRef), 'canary_revision_ineligible');
      }
    }
    checkAdmission(ticket, fence);
    task.requireEngineer(task.policyFingerprint(this.policy()) === admissionFingerprint, 'authority_changed');
    if (previous) {
      // Starting fresh uses current admission, never the old worker's authority.
      // In particular, a transferred/closed-and-reopened task must not trap its new owner.
      task.requireEngineer(task.TERMINAL.has(previous.state) && !previous.projection_pending, 'task_exists');
      task.requireEngineer(!previous.continuation || !task.current(previous, ticket, policy), 'continuation_exists');
      task.requireEngineer(!ids || ids.task_id === previous.task_id, 'task_changed');
      await this.persistence.archive(task.archiveSnapshot(previous), previous.continuation);
      task.requireEngineer(task.policyFingerprint(this.policy()) === admissionFingerprint, 'authority_changed');
    }
    const nextIds = ids ?? (previous ? { task_id: previous.task_id, request_id: randomUUID() } : undefined);
    const next = task.createTask(ticket, policy, actor, binding, input, this.clock(), nextIds,
      (previous?.revision ?? 0) + 1, orgRef, ticketContext, routing);
    return this.commit(ticket, previous, next, fence, true);
  }
  private async active(ticketId: number, requestId: string): Promise<{ ticket: EngineerTicket; job: EngineerTask }> {
    const ticket = await this.read(ticketId); const job = ticket.ai_engineer;
    task.requireEngineer(job?.request_id === requestId, 'request_changed');
    task.requireEngineer(task.current(job, ticket, this.policy()), 'authority_changed');
    return { ticket, job };
  }
  /** Canary window for new computational work; accepted-receipt replays are checked before it. */
  private window(): void { task.canaryWindow(this.policy(), this.clock()); }
  async claim(ticketId: number, requestId: string, stage: 'collector', claimId: string): Promise<EngineerTask> {
    const { ticket, job } = await this.active(ticketId, requestId); this.window();
    return this.commit(ticket, job, task.claim(job, stage, claimId, this.clock()), undefined, true);
  }
  async claimSummarizer(ticketId: number, requestId: string, claimId: string, snapshotDigest: string): Promise<EngineerTask> {
    const { ticket, job } = await this.active(ticketId, requestId); this.window();
    return this.commit(ticket, job, task.claim(job, 'summarizer', claimId, this.clock(), snapshotDigest), undefined, true);
  }
  async renewSummarizer(ticketId: number, requestId: string, claimId: string, snapshotDigest: string): Promise<EngineerTask> {
    const { ticket, job } = await this.active(ticketId, requestId); this.window();
    return this.commit(ticket, job, task.renewSummarizer(job, claimId, snapshotDigest, this.clock()), undefined, true);
  }
  async publishChecks(ticketId: number, requestId: string, claimId: string, result: unknown): Promise<EngineerTask> {
    const { ticket, job } = await this.active(ticketId, requestId);
    if (job.checks && job.collector_receipt === claimId && task.digest(job.checks) === task.digest(result) && job.collector === null) return job;
    this.window();
    return this.commit(ticket, job, task.finishChecks(job, claimId, result, this.clock()), undefined, true);
  }
  async publishConclusion(ticketId: number, requestId: string, claimId: string, result: unknown): Promise<EngineerTask> {
    const { ticket, job } = await this.active(ticketId, requestId);
    if (job.conclusion && job.summarizer_receipt === claimId && job.summarizer === null) {
      let normalized: task.Conclusion;
      try { normalized = task.validateConclusion(result, job); }
      catch { throw new task.EngineerError('result_conflict'); }
      task.requireEngineer(task.digest(job.conclusion) === task.digest(normalized), 'result_conflict');
      return job;
    }
    this.window();
    return this.commit(ticket, job, task.finishConclusion(job, claimId, result, this.clock()), undefined, true);
  }
  async failConclusion(ticketId: number, requestId: string, claimId: string,
    code: 'model_unavailable' | 'model_output_invalid'): Promise<EngineerTask> {
    const { ticket, job } = await this.active(ticketId, requestId);
    if (job.state === 'failed' && job.summarizer_receipt === claimId && job.failure_code === code
      && job.summarizer === null) return job;
    this.window();
    return this.commit(ticket, job, task.failConclusion(job, claimId, code, this.clock()), undefined, true);
  }
  async handoff(ticketId: number, requestId: string, actor: string): Promise<EngineerTask> {
    const { ticket, job } = await this.active(ticketId, requestId); this.access(ticket, actor);
    if (job.state === 'handed_off') return job;
    return this.commit(ticket, job, task.handoff(job, actor, this.clock()));
  }
  async rework(ticketId: number, requestId: string, actor: string, operationId: string, feedback: string, fence?: AdmissionFence): Promise<EngineerTask> {
    const { ticket, job } = await this.active(ticketId, requestId); this.access(ticket, actor);
    // A canary admission covers exactly one revision; a next revision needs its own admission.
    task.requireEngineer(!this.policy().canary, 'canary_rework_denied');
    checkAdmission(ticket, fence);
    if (job.continuation?.operation_id === operationId) {
      task.requireEngineer(job.continuation.actor_id === actor && job.continuation.input.feedback === task.text(feedback, 1000), 'request_conflict');
      return job;
    }
    return this.commit(ticket, job, task.rework(job, actor, operationId, feedback, this.clock()), fence);
  }
  async cancel(ticketId: number, requestId: string, actor: string): Promise<EngineerTask> {
    const { ticket, job } = await this.active(ticketId, requestId); this.access(ticket, actor);
    if (job.state === 'cancelled') return job;
    return this.commit(ticket, job, task.cancel(job, actor, this.clock()));
  }
  /** Repair must run even when disabled, before any attempt at new work. */
  async repair(ticketId: number): Promise<EngineerTask | null> {
    let ticket = await this.read(ticketId); let job = ticket.ai_engineer;
    if (!job) return null;
    if (job.projection_pending) {
      await this.persistence.emit(ticketId, job.projection_pending, job.request_id, job.revision);
      await this.commit(ticket, job, task.acknowledge(job, job.projection_pending.id));
      ticket = await this.read(ticketId); job = ticket.ai_engineer!;
    }
    if (!task.TERMINAL.has(job.state)) {
      const now = this.clock();
      const code = !task.current(job, ticket, this.policy()) ? 'authority_changed'
        : job.expires_at <= now && ['queued', 'collecting', 'summarizing'].includes(job.state) ? 'request_expired'
        : job.state === 'summarizing' && (!job.summarizer || job.summarizer.until <= now) && job.attempts >= 2 ? 'attempts_exhausted'
        : job.state === 'summarizing' && (!job.summarizer || job.summarizer.until <= now)
          && job.checks?.facts.some(f => f.observed_at < now - task.FACTS_MS) ? 'facts_stale'
        : null;
      if (code) return this.commit(ticket, job, task.invalidate(job, now, code));
    }
    if (task.TERMINAL.has(job.state)) await this.persistence.archive(task.archiveSnapshot(job), job.continuation);
    return job;
  }
  async continueRevision(ticketId: number, requestId: string): Promise<EngineerTask> {
    const { ticket, job } = await this.active(ticketId, requestId);
    task.requireEngineer(task.TERMINAL.has(job.state) && !job.projection_pending && job.continuation, 'not_ready');
    const intent = job.continuation; this.access(ticket, intent.actor_id);
    task.requireEngineer(!this.policy().canary, 'canary_rework_denied');
    await this.persistence.archive(task.archiveSnapshot(job), job.continuation);
    // A gateway task keeps its organization and takes a fresh pinned ticket context for the new revision.
    const context = job.ticket_context ? await captureTicketContext(ticket) : undefined;
    const next = task.createTask(ticket, this.policy(), intent.actor_id, job.binding, intent.input, this.clock(),
      { task_id: job.task_id, request_id: intent.request_id }, intent.revision, job.org_ref, context);
    return this.commit(ticket, job, next, undefined, true);
  }
}
