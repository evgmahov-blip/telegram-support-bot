/**
 * Offline, synthetic: an explicit owner-admitted canary v2 revision 2 after an expired stale (authority_changed)
 * first v2 revision 1. In-memory persistence only; no Mongo, Telegram, model or network is reached.
 */
jest.mock('../src/ticket-ui', () => ({ refreshStaffCard: jest.fn() }));
jest.mock('../src/middleware', () => ({ reply: jest.fn(), sendMessage: jest.fn() }));
import { randomUUID } from 'crypto';
import * as ai from '../src/ai-engineer';
import { EngineerStore, EngineerPersistence, EngineerTicket } from '../src/ai-engineer-store';
import { telegramCanaryRevisionEligible } from '../src/ainok-ticket-gateway';

const org = { authority: 'support-bot', instance: 'synthetic', id: '3f0e7c9a-1b2c-4d3e-8f4a-5b6c7d8e9f01' } as const;
const issued = 1_700_000_000_000;
const binding: ai.Binding = { binding_id: 'canary', binding_version: 1, display_label: 'Canary', profile_id: ai.PROFILE };
const base: ai.EngineerPolicy = { enabled: true, scope: 'most-support-vm3902',
  staff: [{ telegram_id: '1', role: 'admin' }, { telegram_id: '2', role: 'agent' }] };
const TASK = '50000000-0000-4000-8000-000000000001', R1 = '50000000-0000-4000-8000-000000000002';
const R2 = '50000000-0000-4000-8000-000000000003';
const input = { goal: 'Synthetic draft', history: '', feedback: '' };
const ctx = { schema: ai.TICKET_CONTEXT_SCHEMA, source: 'support-ticket-service', untrusted_content: true,
  infrastructure_checked: false, ticket_status: 'open', last_client_message: null } as Omit<ai.TicketContext, 'captured_at'>;
const admission = (patch: Partial<ai.CanaryAdmission>): ai.CanaryAdmission => ({ schema: ai.CANARY_SCHEMA,
  deployment_scope: base.scope, ticket_id: 4242, request_id: R1, revision: 1, expected_owner: '2', ticket_epoch: 3,
  requested_by: '2', binding_id: 'canary', binding_version: 1, profile_id: ai.PROFILE,
  base_policy_digest: ai.basePolicyDigest(base), issued_at: issued, expires_at: issued + ai.CANARY_MAX_MS, ...patch });
const canary = (a: ai.CanaryAdmission): ai.EngineerPolicy => ({ ...base, canary: ai.parseCanaryPolicy('canary', a, base) });

function memory(ticket: EngineerTicket) {
  const archived: Array<Record<string, unknown>> = [];
  const persistence: EngineerPersistence = {
    async read() { return structuredClone(ticket); },
    async compareAndSet(t, previous, next) {   // CAS on previous request/version, like the Mongo filter
      const cur = ticket.ai_engineer ?? null;
      if ((previous ? !cur || cur.request_id !== previous.request_id || cur.version !== previous.version : cur !== null)
        || t.ai_epoch !== ticket.ai_epoch || t.assigned_to !== ticket.assigned_to) return null;
      ticket.ai_engineer = next; return structuredClone(ticket);
    },
    async archive(snapshot) { archived.push(snapshot); },
    async emit() { /* audit outbox: no-op offline */ },
  };
  return { persistence, archived, ticket };
}
/** Synthetic first v2: admitted rev 1, one summarizer claim consumed (no receipt), then stale on authority_changed. */
async function staleFirstV2() {
  const m = memory({ ticketId: 4242, status: 'open', assigned_to: '2', ai_epoch: 3, ai_banned: false, ai_engineer: null });
  const a1 = admission({});
  let job = await new EngineerStore(() => canary(a1), m.persistence, () => issued + 1000)
    .submit(4242, '2', binding, input, { task_id: TASK, request_id: R1 }, undefined, org, ctx);
  job = ai.acknowledge(job, job.projection_pending!.id);
  job = ai.claim(job, 'summarizer', randomUUID(), issued + 2000, 'a'.repeat(64));
  job = ai.invalidate(job, issued + 3000, 'authority_changed');
  job = ai.acknowledge(job, job.projection_pending!.id);
  m.ticket.ai_engineer = job;
  const now = job.expires_at + 1;
  const a2 = admission({ revision: 2, request_id: R2, issued_at: now - 1000, expires_at: now + 3_000_000 });
  return { m, job, now, a2 };
}

describe('canary v2 revision 2 after an expired stale first v2', () => {
  it('fixture is the described state: stale, authority_changed, expired, no receipt/pending/continuation', async () => {
    const { job, now } = await staleFirstV2();
    expect([job.revision, job.state, job.failure_code, job.attempts, job.summarizer_receipt, job.projection_pending,
      job.continuation, !!job.ticket_context, job.expires_at < now]).toEqual([1, 'stale', 'authority_changed', 1, null, null, null, true, true]);
  });

  it('blocks a missing organization before archive', async () => {
    const { m, now, a2 } = await staleFirstV2();
    await expect(new EngineerStore(() => canary(a2), m.persistence, () => now)
      .submit(4242, '2', binding, input, { task_id: TASK, request_id: R2 }, undefined, undefined, ctx))
      .rejects.toMatchObject({ code: 'canary_revision_ineligible' });
    expect(m.archived).toHaveLength(0);
  });

  it('store admits exactly revision 2 under the new request id, same task, archiving revision 1 unchanged', async () => {
    const { m, job, now, a2 } = await staleFirstV2();
    const next = await new EngineerStore(() => canary(a2), m.persistence, () => now)
      .submit(4242, '2', binding, input, { task_id: TASK, request_id: R2 }, undefined, org, ctx);
    expect([next.revision, next.request_id, next.task_id, next.state, !!next.ticket_context, next.execution_allowed])
      .toEqual([2, R2, TASK, 'summarizing', true, false]);
    expect(m.archived).toEqual([ai.archiveSnapshot(job)]);
    // Same request again is an idempotent replay, never a second task.
    const again = await new EngineerStore(() => canary(a2), m.persistence, () => now)
      .submit(4242, '2', binding, input, { task_id: TASK, request_id: R2 }, undefined, org, ctx);
    expect(again).toEqual(next); expect(m.archived).toHaveLength(1);
  });

  const refused: Array<[string, (j: ai.EngineerTask) => ai.EngineerTask, string]> = [
    ['not yet expired', (j) => ({ ...j, expires_at: Number.MAX_SAFE_INTEGER }), 'canary_revision_ineligible'],
    ['failed, not stale', (j) => ({ ...j, state: 'failed', failure_code: 'request_expired' }), 'canary_revision_ineligible'],
    ['stale for another reason', (j) => ({ ...j, failure_code: 'facts_stale' }), 'canary_revision_ineligible'],
    ['v1 lineage', (j) => { const { ticket_context, ...rest } = j; void ticket_context; return rest as ai.EngineerTask; }, 'canary_revision_ineligible'],
    ['has a summarizer receipt', (j) => ({ ...j, summarizer_receipt: randomUUID() }), 'canary_revision_ineligible'],
    ['has a conclusion', (j) => ({ ...j, conclusion: { summary: 's', verified_findings: [], hypotheses: [], unknowns: [],
      recommended_next_steps: [], customer_reply_draft: '' } }), 'canary_revision_ineligible'],
    ['two inferences consumed', (j) => ({ ...j, attempts: 2 }), 'canary_revision_ineligible'],
    ['continuation present', (j) => ({ ...j, continuation: { operation_id: randomUUID(), request_id: randomUUID(), revision: 2,
      actor_id: '2', input } }), 'canary_revision_ineligible'],
    ['projection pending', (j) => ({ ...j, projection_pending: ai.projection(j.request_id, j.version, 'ai.stale', '2', 1) }), 'canary_revision_ineligible'],
    ['already revision 2', (j) => ({ ...j, revision: 2 }), 'canary_not_admitted'],
  ];
  it.each(refused)('store refuses when the previous job is %s; nothing written or archived', async (_n, mutate, code) => {
    const { m, now, a2 } = await staleFirstV2();
    m.ticket.ai_engineer = mutate(m.ticket.ai_engineer!);
    const before = structuredClone(m.ticket.ai_engineer);
    await expect(new EngineerStore(() => canary(a2), m.persistence, () => now)
      .submit(4242, '2', binding, input, { task_id: TASK, request_id: R2 }, undefined, org, ctx)).rejects.toMatchObject({ code });
    expect(m.ticket.ai_engineer).toEqual(before);
  });

  it('never reuses the spent first request id, never revision 3, never a v1 submit or a rev-1 admission on it', async () => {
    const { m, now, a2 } = await staleFirstV2();
    const before = structuredClone(m.ticket.ai_engineer);
    const reuse = admission({ ...a2, request_id: R1 });
    await expect(new EngineerStore(() => canary(reuse), m.persistence, () => now)
      .submit(4242, '2', binding, input, { task_id: TASK, request_id: R1 }, undefined, org, ctx)).rejects.toBeInstanceOf(ai.EngineerError);
    const r3 = admission({ ...a2, revision: 3, request_id: randomUUID() });
    await expect(new EngineerStore(() => canary(r3), m.persistence, () => now)
      .submit(4242, '2', binding, input, { task_id: TASK, request_id: r3.request_id }, undefined, org, ctx))
      .rejects.toMatchObject({ code: 'canary_not_admitted' });
    const r1again = admission({ ...a2, revision: 1, request_id: randomUUID() });
    await expect(new EngineerStore(() => canary(r1again), m.persistence, () => now)
      .submit(4242, '2', binding, input, { task_id: TASK, request_id: r1again.request_id }, undefined, org, ctx))
      .rejects.toMatchObject({ code: 'canary_not_admitted' });
    // A v1 (no ticket context) revision 2 under the same admission is not this path: the rule is v2-only.
    expect(ai.canaryRevisionTwoAllowed(before, a2, now)).toBe(true);
    expect(m.ticket.ai_engineer).toEqual(before);
  });

  it('actor or scope mismatch is not a successor; revision 1 still needs a ticket without any task', async () => {
    const { job, now, a2 } = await staleFirstV2();
    expect(ai.canaryRevisionTwoAllowed(job, { ...a2, requested_by: '1' }, now)).toBe(false);
    expect(ai.canaryRevisionTwoAllowed(job, { ...a2, deployment_scope: 'other' }, now)).toBe(false);
    expect(ai.canaryRevisionTwoAllowed(job, { ...a2, ticket_id: 4243 }, now)).toBe(false);
    expect(ai.canaryRevisionTwoAllowed(job, { ...a2, revision: 1 }, now)).toBe(false);
    expect(ai.canaryRevisionTwoAllowed(null, { ...a2, revision: 1 }, now)).toBe(true);
    expect(ai.canaryRevisionTwoAllowed(null, a2, now)).toBe(false);
    expect(ai.canaryRevisionTwoAllowed(job, a2, NaN)).toBe(false);
  });

  it('UI/gateway predicate: exact ticket, no AI note draft, same rule', async () => {
    const { job, now, a2 } = await staleFirstV2();
    expect(telegramCanaryRevisionEligible({ ticketId: 4242, ai_engineer: job }, a2, now)).toBe(true);
    expect(telegramCanaryRevisionEligible({ ticketId: 4242, ai_engineer: job, ai_engineer_draft: { token: 'x' } }, a2, now)).toBe(false);
    expect(telegramCanaryRevisionEligible({ ticketId: 4243, ai_engineer: job }, a2, now)).toBe(false);
    expect(telegramCanaryRevisionEligible({ ticketId: 4242, ai_engineer: job }, a2, job.expires_at - 1)).toBe(false);
    expect(telegramCanaryRevisionEligible(null, a2, now)).toBe(false);
    expect(telegramCanaryRevisionEligible({ ticketId: 4242, ai_engineer: null }, { ...a2, revision: 1 }, now)).toBe(true);
  });
});
