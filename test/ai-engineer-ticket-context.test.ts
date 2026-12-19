import { randomUUID } from 'crypto';
import * as ai from '../src/ai-engineer';
import { executeBridge, summarizerProjection, BridgeDependencies } from '../src/ai-engineer-bridge';

// support-conclusion-v2: gateway task with a pinned ticket-service context and no infrastructure facts.
const now = 1_700_000_000_000;
const policy: ai.EngineerPolicy = { enabled: true, scope: 'most-support-vm3902', staff: [{ telegram_id: '1', role: 'admin' }] };
const binding: ai.Binding = { binding_id: 'canary', binding_version: 1, display_label: 'Canary', profile_id: ai.PROFILE };
const ticket = { ticketId: 42, status: 'open', assigned_to: null, ai_epoch: 0 };
const context: Omit<ai.TicketContext, 'captured_at'> = { schema: ai.TICKET_CONTEXT_SCHEMA, source: 'support-ticket-service',
  untrusted_content: true, infrastructure_checked: false, ticket_status: 'open',
  last_client_message: { at: now - 60_000, text: ai.ticketContextText('VPN down\u0007 token: abc123SECRETxyz') } };
const create = (c: typeof context | null = context) => {
  const t = ai.createTask(ticket, policy, '1', binding, ai.snapshotInput('Check VPN'), now, undefined, 1, undefined, c ?? undefined);
  return ai.acknowledge(t, t.projection_pending!.id);
};
const v1 = { deployment_scope: policy.scope, protocol: ai.CONCLUSION_PROTOCOL };
const v2 = { deployment_scope: policy.scope, protocol: ai.TICKET_CONCLUSION_PROTOCOL };

describe('pinned ticket context (support-conclusion-v2)', () => {
  it('is admitted straight to the summarizer, pinned into authority, never to a collector', () => {
    const job = create();
    expect([job.state, job.checks, job.input.history]).toEqual(['summarizing', null, '']);
    expect(job.ticket_context).toEqual({ ...context, captured_at: now });
    expect(job.ticket_context!.last_client_message!.text).toBe('VPN down  [CREDENTIAL REDACTED]');
    const plain = create(null);
    expect(plain.state).toBe('queued');
    expect(job.authority_digest).not.toBe(ai.createTask(ticket, policy, '1', binding, ai.snapshotInput('Check VPN'), now,
      { task_id: job.task_id, request_id: job.request_id }).authority_digest);
    expect(() => ai.claim(job, 'collector', randomUUID(), now)).toThrow('invalid_stage');
    const claimed = ai.claim(job, 'summarizer', randomUUID(), now, 'a'.repeat(64));
    expect(claimed.summarizer!.until).toBe(now + ai.SUMMARIZER_MS);
  });
  it('rejects a context that is not allowlisted', () => {
    for (const bad of [{ ...context, customer: 'x' }, { ...context, infrastructure_checked: true },
      { ...context, untrusted_content: false }, { ...context, last_client_message: { at: now, text: 'a\u0007' } },
      { ...context, ticket_status: 'closed' }]) {
      expect(() => create(bad as any)).toThrow(ai.EngineerError);
    }
  });
  it('the staff card says the task rests on ticket data only', () => {
    expect(ai.checksSectionText(create())).toBe('Только данные заявки');
    expect(ai.checksSectionText(create(null))).toBe('Проверки пока не получены');
  });
  it('admits no verified findings: there are no facts to reference', () => {
    const job = create();
    const base = { summary: 's', hypotheses: [], unknowns: [], recommended_next_steps: [], customer_reply_draft: 'd' };
    expect(ai.validateConclusion({ ...base, verified_findings: [] }, job).verified_findings).toEqual([]);
    expect(() => ai.validateConclusion({ ...base, verified_findings: [{ text: 't', evidence_refs: ['check-1'] }] }, job))
      .toThrow('evidence_unknown');
  });
  it('projects context with checks null, redacts known secrets again and binds it into the snapshot', () => {
    const job = create({ ...context, last_client_message: { at: now - 1, text: 'my bot is SYNTHETIC-BOT-SECRET-1' } });
    const p: any = summarizerProjection(job, now, ['SYNTHETIC-BOT-SECRET-1']);
    expect(Object.keys(p).sort()).toEqual(['checks', 'input', 'snapshot_digest', 'task', 'ticket_context']);
    expect(p.checks).toBeNull();
    expect(p.ticket_context.last_client_message.text).toBe('my bot is [REDACTED]');
    expect(p.snapshot_digest).toBe(ai.digest({ task: p.task, input: p.input, checks: null, ticket_context: p.ticket_context }));
    const legacy: any = summarizerProjection({ ...create(null), checks: { status: 'partial', facts: [{ ref: 'check-1',
      check_id: ai.PROFILE, observed_at: now, values: { reachable: true, uptime_seconds: null } }], unknowns: [], completed_at: now,
    execution_allowed: false } }, now, []);
    expect(Object.keys(legacy).sort()).toEqual(['checks', 'input', 'snapshot_digest', 'task']);
  });
  it('the bridge serves each task only under its own protocol', async () => {
    let job = create();
    const findSummarizer = jest.fn(async () => ({ ...ticket, ai_engineer: job }));
    const d: BridgeDependencies = { policy: () => policy, clock: () => now, findQueued: jest.fn(async () => null), findSummarizer,
      findClaim: jest.fn(async () => null), bindingAllowed: jest.fn(async () => undefined), publishCatalog: jest.fn(),
      orgAllowed: () => undefined,
      store: { read: jest.fn(async () => ({ ...ticket, ai_engineer: job })), repair: jest.fn(async () => null),
        claimSummarizer: jest.fn(async (_t: number, _r: string, claim: string, digest: string) =>
          (job = ai.claim(job, 'summarizer', claim, now, digest))) } as any };
    // A v1 consumer is given nothing even if a query returned the task.
    expect(await executeBridge('claim-summarizer', { ...v1, claim_id: randomUUID() }, d))
      .toEqual({ protocol: ai.CONCLUSION_PROTOCOL, status: 'idle', execution_allowed: false });
    expect(findSummarizer).toHaveBeenLastCalledWith(expect.any(Array), ai.CONCLUSION_PROTOCOL);
    const claimed: any = await executeBridge('claim-summarizer', { ...v2, claim_id: randomUUID() }, d);
    expect([claimed.status, claimed.protocol, claimed.checks]).toEqual(['claimed', ai.TICKET_CONCLUSION_PROTOCOL, null]);
    expect(findSummarizer).toHaveBeenLastCalledWith(expect.any(Array), ai.TICKET_CONCLUSION_PROTOCOL);
    const binding = { ticket_id: 42, request_id: job.request_id, claim_id: claimed.claim_id, revision: 1,
      authority_digest: job.authority_digest, policy_fingerprint: job.policy_fingerprint, snapshot_digest: claimed.snapshot_digest };
    await expect(executeBridge('summarizer-status', { ...v1, ...binding }, d)).rejects.toThrow('protocol_denied');
    await expect(executeBridge('summarizer-status', { ...v2, ...binding, protocol: 'support-conclusion-v3' }, d)).rejects.toThrow('protocol_denied');
  });
});
