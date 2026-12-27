import * as ai from '../src/ai-engineer';
import { executeBridge, BridgeDependencies } from '../src/ai-engineer-bridge';
import { EngineerStore, EngineerPersistence } from '../src/ai-engineer-store';
import { validateAction } from '../src/ainok-ticket-gateway';

/**
 * Opt-in support-routing-context-v1 on the existing summarizer-status operation (AINOK2 routed worker).
 * Source: staff routing attributes pinned on a gateway (v2) handoff, bound into authority_digest. Issued only after
 * the bridge's authority/binding/org/snapshot/lease checks; without the opt-in key nothing changes.
 */
const now = 1_700_000_000_000;
const binding: ai.Binding = { binding_id: 'canary', binding_version: 1, display_label: 'Canary', profile_id: ai.PROFILE };
const ticket = { ticketId: 42, status: 'open', assigned_to: null, ai_epoch: 0 };
const org = { authority: 'support-bot', instance: 'support-it-1', id: '3f0e7c9a-1b2c-4d3e-8f4a-5b6c7d8e9f01' } as any;
const context = { schema: ai.TICKET_CONTEXT_SCHEMA, source: 'support-ticket-service' as const, untrusted_content: true as const,
  infrastructure_checked: false as const, ticket_status: 'open' as const, last_client_message: null };
const RISK = { data_loss: false, security_incident: false, mass_outage: false, org_binding_error: false, transfer_forbidden: null };
const ROUTING: ai.RoutingAttributes = { category: 'network', symptom_count: 2, sufficient_data: true, dependent_components: 3,
  dependency_established: true, repeat_after_standard_step: null, source_conflict: false, plausible_explanations: 1,
  competing_bindings: false, staff_mark: 'complex', risk: RISK };
const claimId = '10000000-0000-4000-8000-000000000001';

describe('support-routing-context-v1 via opt-in summarizer-status', () => {
  let policy: ai.EngineerPolicy, clock: number, liveTicket: any, job: ai.EngineerTask, d: BridgeDependencies;
  function setup(routing?: ai.RoutingAttributes) {
    policy = { enabled: true, scope: 'most-support-vm3902', staff: [{ telegram_id: '1', role: 'admin' }] };
    clock = now;
    job = ai.createTask(ticket, policy, '1', binding, ai.snapshotInput('Draft for staff'), clock,
      { task_id: 'a0000000-0000-4000-8000-00000000000a', request_id: 'b0000000-0000-4000-8000-00000000000b' }, 1, org,
      context, routing);
    job = ai.acknowledge(job, job.projection_pending!.id);
    liveTicket = { ...ticket, organization_ref: org, ai_engineer: job };
    const persistence: EngineerPersistence = {
      read: jest.fn(async () => liveTicket),
      compareAndSet: jest.fn(async (_t, _p, next) => { job = next; liveTicket.ai_engineer = next; return liveTicket; }),
      emit: jest.fn(async () => undefined), archive: jest.fn(async () => undefined),
    };
    d = { policy: () => policy, clock: () => clock, findQueued: jest.fn(async () => null),
      findSummarizer: jest.fn(async () => liveTicket), findClaim: jest.fn(async () => null),
      bindingAllowed: jest.fn(async () => undefined), orgAllowed: jest.fn(), publishCatalog: jest.fn(),
      store: new EngineerStore(() => policy, persistence, () => clock) };
  }
  async function claimed(): Promise<any> {
    const result: any = await executeBridge('claim-summarizer', { deployment_scope: policy.scope,
      protocol: ai.TICKET_CONCLUSION_PROTOCOL, claim_id: claimId }, d);
    expect(result.status).toBe('claimed');
    return result;
  }
  const bound = (snapshot: string, extra: Record<string, unknown> = {}) => ({ deployment_scope: policy.scope,
    protocol: ai.TICKET_CONCLUSION_PROTOCOL, ticket_id: 42, request_id: job.request_id, claim_id: claimId,
    revision: job.revision, authority_digest: job.authority_digest, policy_fingerprint: job.policy_fingerprint,
    snapshot_digest: snapshot, ...extra });

  it('issues the exact record only on opt-in and leaves the plain heartbeat byte-identical', async () => {
    setup(ROUTING);
    const claim = await claimed();
    expect(claim).not.toHaveProperty('routing_context'); // claim envelope and snapshot unchanged
    const plain: any = await executeBridge('summarizer-status', bound(claim.snapshot_digest), d);
    expect(Object.keys(plain).sort()).toEqual(['eligible', 'execution_allowed', 'lease_until', 'protocol', 'snapshot_digest',
      'status', 'task']);
    const routed: any = await executeBridge('summarizer-status',
      bound(claim.snapshot_digest, { routing_context: ai.ROUTING_CONTEXT_SCHEMA }), d);
    expect(routed.routing_context).toEqual({ schema: 'support-routing-context-v1', request_id: job.request_id, revision: 1,
      ticket_epoch: 0, binding_id: 'canary', binding_version: 1, category: 'network', symptom_count: 2, sufficient_data: true,
      dependent_components: 3, dependency_established: true, repeat_after_standard_step: null, source_conflict: false,
      plausible_explanations: 1, competing_bindings: false, staff_mark: { value: 'complex', acl_verified: true, role: 'admin' },
      risk: RISK, requester_role: 'admin' });
    expect(Object.keys(routed).filter((k) => k !== 'routing_context').sort()).toEqual(Object.keys(plain).sort());
  });

  it('binds the attributes into the task authority (and so into the claim snapshot)', () => {
    setup(ROUTING);
    const withRouting = job.authority_digest;
    setup({ ...ROUTING, category: 'workspace-howto' });
    expect(job.authority_digest).not.toBe(withRouting);
    setup();
    expect(job.authority_digest).not.toBe(withRouting);
    expect(job).not.toHaveProperty('routing_attributes');
  });

  it('pins the identity and role, and refuses a different live role or requester', () => {
    setup(ROUTING);
    expect(job.routing_attributes).toMatchObject({ marked_by_id: '1', marked_by_role: 'admin' });
    expect(ai.routingContext(job, policy)).not.toHaveProperty('marked_by_id');
    expect(() => ai.routingContext(job, { ...policy, staff: [{ telegram_id: '1', role: 'supervisor' }] }))
      .toThrow('authority_changed');
    expect(() => ai.routingContext({ ...job, requested_by: '2' },
      { ...policy, staff: [{ telegram_id: '2', role: 'admin' }] })).toThrow('authority_changed');
  });

  it.each([undefined, ROUTING])('rejects a role change between access validation and admission (%p)', async (routing) => {
    setup();
    liveTicket.ai_engineer = null;
    const changed = { ...policy, staff: [{ telegram_id: '1', role: 'supervisor' }] };
    const getPolicy = jest.fn().mockReturnValueOnce(policy).mockReturnValue(changed);
    const persistence: EngineerPersistence = {
      read: jest.fn(async () => liveTicket),
      compareAndSet: jest.fn(),
      emit: jest.fn(),
      archive: jest.fn(),
    };
    const store = new EngineerStore(getPolicy, persistence, () => now);
    await expect(store.submit(ticket.ticketId, '1', binding, ai.snapshotInput('Draft'),
      { task_id: job.task_id, request_id: job.request_id }, undefined, org, context, routing))
      .rejects.toMatchObject({ code: 'authority_changed' });
    expect(persistence.compareAndSet).not.toHaveBeenCalled();
  });

  it('returns null (unknown) for a task without staff attributes', async () => {
    setup();
    const claim = await claimed();
    const routed: any = await executeBridge('summarizer-status',
      bound(claim.snapshot_digest, { routing_context: ai.ROUTING_CONTEXT_SCHEMA }), d);
    expect(routed.routing_context).toBeNull();
  });

  it('refuses a wrong schema, a stale lease, a changed revision/snapshot, a changed role or a foreign organization', async () => {
    setup(ROUTING);
    const claim = await claimed();
    const opt = { routing_context: ai.ROUTING_CONTEXT_SCHEMA };
    await expect(executeBridge('summarizer-status', bound(claim.snapshot_digest, { routing_context: 'v0' }), d))
      .rejects.toMatchObject({ code: 'routing_context_denied' });
    await expect(executeBridge('summarizer-status', bound(claim.snapshot_digest, { ...opt, revision: 2 }), d))
      .rejects.toMatchObject({ code: 'result_binding_changed' });
    await expect(executeBridge('summarizer-status', bound('0'.repeat(64), opt), d))
      .rejects.toMatchObject({ code: 'snapshot_changed' });
    d.orgAllowed = jest.fn(() => { throw new ai.EngineerError('binding_unavailable'); });
    await expect(executeBridge('summarizer-status', bound(claim.snapshot_digest, opt), d))
      .rejects.toMatchObject({ code: 'binding_unavailable' });
    d.orgAllowed = jest.fn();
    policy = { ...policy, staff: [{ telegram_id: '1', role: 'supervisor' }] };      // rights changed
    await expect(executeBridge('summarizer-status', bound(claim.snapshot_digest, opt), d))
      .rejects.toMatchObject({ code: 'authority_changed' });
    setup(ROUTING);
    const again = await claimed();
    clock += ai.SUMMARIZER_MS + 1;                                                   // lease expired
    await expect(executeBridge('summarizer-status', bound(again.snapshot_digest, opt), d)).rejects.toBeInstanceOf(ai.EngineerError);
  });

  it('accepts routing only on scoped gateway tasks and only exact, bounded values', () => {
    policy = { enabled: true, scope: 'most-support-vm3902', staff: [{ telegram_id: '1', role: 'admin' }] };
    expect(() => ai.createTask(ticket, policy, '1', binding, ai.snapshotInput('x'), now, undefined, 1, undefined, context, ROUTING))
      .toThrow('invalid_routing_context');
    for (const bad of [{ ...ROUTING, category: 'Free text from the client' }, { ...ROUTING, symptom_count: 65 },
      { ...ROUTING, risk: { ...RISK, extra: true } }, { ...ROUTING, staff_mark: 'cloud' }, { ...ROUTING, model: 'claude' }]) {
      expect(() => ai.validateRoutingAttributes(bad)).toThrow();
    }
    const base = { op: 'ai_handoff', idempotency_key: '10000000-0000-4000-8000-000000000002', version: 'v1', goal: 'g',
      binding_id: 'canary', binding_version: 1 };
    expect(validateAction({ ...base, routing: ROUTING })).toMatchObject({ routing: ROUTING });
    expect(validateAction(base)).not.toHaveProperty('routing');
    expect(() => validateAction({ ...base, routing: { ...ROUTING, category: 'Bad Category' } })).toThrow('invalid_request');
    expect(() => validateAction({ op: 'note', idempotency_key: base.idempotency_key, version: 'v1', text: 't', routing: ROUTING }))
      .toThrow('invalid_request');
  });
});
