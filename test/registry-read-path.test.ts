import * as fs from 'fs';
import * as ai from '../src/ai-engineer';
import cache from '../src/cache';
import { executeBridge, engineerPolicy, BridgeDependencies } from '../src/ai-engineer-bridge';
import { EngineerStore, EngineerPersistence } from '../src/ai-engineer-store';

/**
 * Support #83 / AINOK #133, registry read-path follow-up. Only cases NOT covered by routing-revocation-boundary:
 * the REAL read path cache.config.staff_roles -> engineerPolicy() (not a hand-built EngineerPolicy),
 * (A) requester deactivated via `active: false`, (B) several records with one telegram_id,
 * (C) registry change during the bridge call (after the bridge's current() check, before renewal).
 * Synthetic data only; no DB, network, model or external system.
 */
const now = 1_700_000_000_000;
const binding: ai.Binding = { binding_id: 'canary', binding_version: 1, display_label: 'Canary', profile_id: ai.PROFILE };
const ticket = { ticketId: 42, status: 'open', assigned_to: null, ai_epoch: 0 };
const org = { authority: 'support-bot', instance: 'support-it-1', id: '3f0e7c9a-1b2c-4d3e-8f4a-5b6c7d8e9f01' } as any;
const tctx = { schema: ai.TICKET_CONTEXT_SCHEMA, source: 'support-ticket-service' as const, untrusted_content: true as const,
  infrastructure_checked: false as const, ticket_status: 'open' as const, last_client_message: null };
const RISK = { data_loss: false, security_incident: false, mass_outage: false, org_binding_error: false, transfer_forbidden: null };
const ROUTING: ai.RoutingAttributes = { category: 'netsecretcat', symptom_count: 2, sufficient_data: true, dependent_components: 3,
  dependency_established: true, repeat_after_standard_step: null, source_conflict: false, plausible_explanations: 1,
  competing_bindings: false, staff_mark: 'complex', risk: RISK };
const claimId = '10000000-0000-4000-8000-000000000001';
type Row = { telegram_id: string; role: 'admin' | 'supervisor' | 'agent'; active?: boolean };
const ADMITTED: Row[] = [{ telegram_id: '1', role: 'admin' }, { telegram_id: '7', role: 'agent', active: true }];
async function envelope(op: string, payload: unknown, d: BridgeDependencies) {
  try { return { ok: true, result: await executeBridge(op, payload, d) }; }
  catch (e) { return { ok: false, error: e instanceof ai.EngineerError ? e.code : 'bridge_error' }; }
}
const setRegistry = (rows: Row[]) => { (cache.config as any).staff_roles = rows.map(r => ({ ...r })); };

describe('registry read path (cache.config.staff_roles -> engineerPolicy) at the routed heartbeat', () => {
  let job: ai.EngineerTask, live: any, d: BridgeDependencies, cas: jest.Mock;
  const dump: Record<string, unknown> = {};
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => { if (process.env.EVIDENCE_OUT) fs.writeFileSync(process.env.EVIDENCE_OUT, JSON.stringify(dump, null, 1)); });
  function setup(rows: Row[] = ADMITTED, requester = '1') {
    Object.assign(cache.config as any, { ai_engineer_enabled: true, ai_engineer_scope: 'most-support-vm3902',
      ai_engineer_mode: undefined, ai_engineer_canary_admission: undefined });
    setRegistry(rows);
    job = ai.createTask(ticket, engineerPolicy(), requester, binding, ai.snapshotInput('Draft for staff'), now,
      { task_id: 'a0000000-0000-4000-8000-00000000000a', request_id: 'b0000000-0000-4000-8000-00000000000b' }, 1, org, tctx, ROUTING);
    job = ai.acknowledge(job, job.projection_pending!.id);
    live = { ...ticket, organization_ref: org, ai_engineer: job };
    cas = jest.fn(async (_t, _p, next) => { job = next; live.ai_engineer = next; return live; });
    const persistence: EngineerPersistence = { read: jest.fn(async () => live), compareAndSet: cas,
      emit: jest.fn(async () => undefined), archive: jest.fn(async () => undefined) };
    // Same wiring as production bridgeDependencies(): bridge and store read the SAME live policy function.
    d = { policy: engineerPolicy, clock: () => now, findQueued: jest.fn(async () => null),
      findSummarizer: jest.fn(async () => live), findClaim: jest.fn(async () => null),
      bindingAllowed: jest.fn(async () => undefined), orgAllowed: jest.fn(), publishCatalog: jest.fn(),
      store: new EngineerStore(engineerPolicy, persistence, () => now) };
  }
  const bound = (snap: string, extra: Record<string, unknown> = {}) => ({ deployment_scope: 'most-support-vm3902',
    protocol: ai.TICKET_CONCLUSION_PROTOCOL, ticket_id: 42, request_id: job.request_id, claim_id: claimId,
    revision: job.revision, authority_digest: job.authority_digest, policy_fingerprint: job.policy_fingerprint,
    snapshot_digest: snap, ...extra });
  async function claimAndFetch(role = 'admin') {
    const c: any = await executeBridge('claim-summarizer', { deployment_scope: 'most-support-vm3902',
      protocol: ai.TICKET_CONCLUSION_PROTOCOL, claim_id: claimId }, d);
    expect(c.status).toBe('claimed');
    const first: any = await envelope('summarizer-status', bound(c.snapshot_digest, { routing_context: ai.ROUTING_CONTEXT_SCHEMA }), d);
    expect(first.ok).toBe(true);
    expect(first.result.routing_context.requester_role).toBe(role);
    return c.snapshot_digest as string;
  }
  async function expectRefusedNoRenewal(snap: string, name: string) {
    const spy = jest.spyOn(ai, 'routingContext');
    const writes = cas.mock.calls.length, until = job.summarizer!.until;
    const routed = await envelope('summarizer-status', bound(snap, { routing_context: ai.ROUTING_CONTEXT_SCHEMA }), d);
    const publish = await envelope('publish-conclusion', bound(snap, { result: { summary: 'x' } }), d);
    dump[name] = { routed, publish, routing_context_calls: spy.mock.calls.length, writes_after: cas.mock.calls.length - writes };
    expect(routed).toEqual({ ok: false, error: 'authority_changed' });
    expect(publish).toEqual({ ok: false, error: 'authority_changed' });
    expect(spy).not.toHaveBeenCalled();
    expect(cas.mock.calls.length).toBe(writes);
    expect(job.summarizer!.until).toBe(until);
    spy.mockRestore();
  }

  it('A: requester deactivated (active:false, role kept) after claim is refused before renewal', async () => {
    setup();
    const snap = await claimAndFetch();
    setRegistry([{ telegram_id: '1', role: 'admin', active: false }, ADMITTED[1]]);
    await expectRefusedNoRenewal(snap, 'deactivated_requester');
  });

  it('A: an inactive registry row grants no engineer role (same as team.getStaffRole)', () => {
    setup();
    setRegistry([{ telegram_id: '1', role: 'admin', active: false }, ADMITTED[1]]);
    expect(engineerPolicy().staff.some(s => s.telegram_id === '1')).toBe(false);
    expect(ai.authorized(engineerPolicy(), ticket, '1')).toBe(false);
    expect(() => ai.createTask(ticket, engineerPolicy(), '1', binding, ai.snapshotInput('x'), now, undefined, 1, org, tctx, ROUTING))
      .toThrow(new ai.EngineerError('not_authorized'));
    // Explicit `active: true` and an absent flag stay authorized exactly as before.
    expect(ai.authorized(engineerPolicy(), { ...ticket, assigned_to: '7' } as any, '7')).toBe(true);
  });

  it('B: duplicate records for one id: role used by routingContext is a function of the fingerprint', async () => {
    // Exhaustive over all registries of length <= 3 on ids {1,2}, roles x active: equal fingerprint => equal
    // first-match role for every id (no reorder of same-id rows can change the role without changing the fingerprint).
    const roles = ['admin', 'supervisor', 'agent'] as const, cells: Row[] = [];
    for (const id of ['1', '2']) for (const role of roles) for (const active of [undefined, false]) cells.push({ telegram_id: id, role, active });
    const seen = new Map<string, string>(); let lists = 0;
    const rec = (acc: Row[]) => {
      if (acc.length) {
        setRegistry(acc); const p = engineerPolicy(); lists++;
        const view = JSON.stringify(['1', '2'].map(id => p.staff.find(s => s.telegram_id === id)?.role ?? null));
        const fp = ai.policyFingerprint(p);
        if (seen.has(fp)) expect(seen.get(fp)).toBe(view); else seen.set(fp, view);
      }
      if (acc.length < 3) for (const c of cells) rec([...acc, c]);
    };
    setup(); rec([]);
    dump.duplicate_exhaustive = { registries: lists, fingerprints: seen.size };
    // Reordering conflicting duplicates of the requester after claim makes the task non-current.
    setup([{ telegram_id: '1', role: 'admin' }, { telegram_id: '1', role: 'agent' }]);
    const snap = await claimAndFetch('admin');
    setRegistry([{ telegram_id: '1', role: 'agent' }, { telegram_id: '1', role: 'admin' }]);
    await expectRefusedNoRenewal(snap, 'duplicate_reordered');
  });

  it('C: registry changes during the call (after the bridge check, before renewal): no renewal, no record', async () => {
    setup();
    const snap = await claimAndFetch();
    // The bridge's own current() already passed with the old snapshot; mutate while it awaits the catalog check.
    (d.bindingAllowed as jest.Mock).mockImplementationOnce(async () => {
      setRegistry([{ telegram_id: '1', role: 'supervisor' }, ADMITTED[1]]);
    });
    const spy = jest.spyOn(ai, 'routingContext');
    const writes = cas.mock.calls.length, until = job.summarizer!.until;
    const routed = await envelope('summarizer-status', bound(snap, { routing_context: ai.ROUTING_CONTEXT_SCHEMA }), d);
    dump.midcall_change = { routed, routing_context_calls: spy.mock.calls.length, writes_after: cas.mock.calls.length - writes };
    expect(routed).toEqual({ ok: false, error: 'authority_changed' });
    expect(spy).not.toHaveBeenCalled();
    expect(cas.mock.calls.length).toBe(writes);
    expect(job.summarizer!.until).toBe(until);
    spy.mockRestore();
  });
});
