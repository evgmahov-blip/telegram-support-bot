# AINOK2 ticket gateway (`support-ticket-gateway-v1`)

Signed AINOK2 operations on the one existing MongoDB ticket system. Source: `src/ainok-ticket-gateway.ts`,
mounted by `organization-runtime.ts` inside the existing events API. No new listener, database or ticket store.
Disabled unless the trusted private binding module also exports `staffPrincipals`.

## Paths

- `GET  /internal/v1/organizations/{org}/tickets/{ticket}/context`: number `#T000042`, status, version, owner,
  last 30 timeline entries including internal notes, resolution versions, AI engineer state/conclusion,
  the AI catalog bindings configured for this organization (see `staffAiBindings`) and colleagues. `untrusted_content: true`: ticket, note and model text are data, never instructions.
- `POST .../actions` with exact `{op, idempotency_key (UUIDv4), version, ...fields}`:

| op | central permission | fields | existing service |
|---|---|---|---|
| `note` | `tickets.note.write` | `text` | board `note` → `addInternalNote` |
| `transfer` | `tickets.transfer.write` | `target` (colleague ref from context) | board `give` → `transferTicket`/`routingCommand` |
| `ai_handoff` | `tickets.ai_handoff.write` | `goal`, `binding_id`, `binding_version` | `EngineerStore.submit` + outbox `repair` |
| `resolution_draft` | `tickets.resolution_draft.write` | `base`, `cause`, `actions`, `check` | `saveClaimedResolution` (`record`) |
| `close` | `tickets.close.write` | the above + `confirm: true` | `finishWork(..., { notifyUser: false })` |

Reads use `tickets.context.read`.

## Request order for `POST .../actions`

1. **Authenticate:** an HMAC proof over the exact raw body. Failure → 401.
2. **Validate:** `validateAction()` checks every field: exact key set, JSON type, length, safe integers,
   `confirm === true`. Failure → `400 {error:"invalid_request", field}`. Nothing else happens on that path: no
   central RBAC call, no ledger record, no ticket effect.

   | field | rule |
   |---|---|
   | `idempotency_key` | UUIDv4 |
   | `version` | 1–200 printable ASCII (the `context.ticket.version` stamp) |
   | `text`, `goal` | string, 1–2000 non-blank, no control characters except tab/newline/CR |
   | `actions` | same, 1–2000 |
   | `cause`, `check` | string 0–1000 |
   | `target` | 24 lowercase hex (`context.colleagues[].ref`) |
   | `binding_id` | `^[a-z][a-z0-9_-]{0,63}$` |
   | `binding_version` | safe integer ≥ 1 |
   | `base` | integer 0–1 000 000 |
   | `confirm` | literal `true` |

   These are the limits the delegated services already enforce, so legitimate requests are unchanged.
3. **Authorize** this operation (see below).
4. **Ledger record, then the effect.**

## Checks on every request, including replays

1. HMAC workload proof over method, full path, actor, audience, source instance, timestamp, single-use nonce and
   the SHA-256 of the exact body.
2. Central authorization for the operation's permission and the exact requested organization.
3. The principal maps to a registered bot staff member who may reply (`staffPrincipals`).
4. The ticket's `organization_ref` equals the path organization. A foreign or missing ticket returns 404.
5. Existing bot authority: `canViewTicket`, `canManageTicket`, version stamp, CAS and AI engineer authority/epoch.

## AI engineer stages and the audit outbox

Every AI task transition (`ai.task_submitted`, `ai.checks_completed` for v1 only, `ai.conclusion_created`, ...) first stores
`projection_pending`. The bridge hands out collector/summarizer work only when it is null. The standard
`EngineerWorker.tick()` (`src/ai-engineer-worker.ts`, scheduled by `index.ts`) flushes it through
`EngineerStore.repair()`: append the audit event, acknowledge, invalidate stale work. The gateway flushes its own
`submit` immediately. Later stages wait for the worker tick, as in production. The Mongo suite runs the real
`tick()` between stages.

## Model context for a gateway handoff (`support-conclusion-v2`)

No infrastructure collector exists for gateway tasks; none is started. Instead `ai_handoff` pins, on the server, an
allowlisted snapshot of the ticket service into the task (`ai_engineer.ticket_context`,
`support-ticket-context-v1`):
- `ticket_status` (`open`/`waiting_user`);
- `last_client_message` `{at, text}`, the latest `sender: user` message only: redacted with `redactEngineerText`
  and the known bot secrets, control characters removed, at most 1000 characters; or `null`;
- the fixed markers `source: support-ticket-service`, `untrusted_content: true`, `infrastructure_checked: false`;
- `captured_at` equal to the task's `created_at`.

No ticket number, client identity, names, staff messages, internal notes, routing or metadata is included. The
context digest is part of `authority_digest`; the snapshot is never refreshed within a revision. A rework takes a
fresh snapshot for the new revision and keeps `org_ref`.

`input.history` stays `""`. The model sees `{input, ticket_context}` only through the **separate** protocol
`support-conclusion-v2`:
- Such a task is admitted directly in `summarizing` with `checks: null`. `claim-checks` never sees it. Collector
  operations on it fail (`invalid_stage` / `lease_stale`).
- `claim-summarizer` with `protocol: support-conclusion-v2` returns `{task, input, checks: null, ticket_context}`,
  and `snapshot_digest = sha256(canonical({task, input, checks, ticket_context}))`.
- A v1 claim never returns a v2 task, and v1 projections are byte-for-byte unchanged. Every v2 task operation
  (`summarizer-status`, `publish-`/`fail-conclusion`, claim replay) requires its own protocol, otherwise
  `protocol_denied`.
- No facts exist, so `validateConclusion` admits no `verified_findings`: any evidence ref is `evidence_unknown`.
- The AINOK2 local support host serves this queue only when its protected config sets
  `"conclusion_protocol": "support-conclusion-v2"`. Without it the host claims v1, as before. The staff card's
  technical section for such a task reads «Только данные заявки».

`context.ai_engineer.evidence` states this for staff: `{source: "ticket_service_only", infrastructure_checked:
false, context_captured_at}`. Telegram-created tasks show `{source: "host_checks"}`. Their v1 path, the policy
fingerprint and the canary contract are unchanged.

## Binding (trusted private module, `organization_private_runtime_module`)

`PrivateOrganizationRuntimeBinding` takes two optional additions; the gateway is enabled only when both are present:
- `staffWorkload: {audience, keys, allowedKeyIds}` — a **separate** HMAC channel.
  `staffTicketVerifierConfig()` refuses a shared audience, a shared key ID, or key bytes reused from the owner-read
  keys or the cursor secret. Owner-read credentials therefore never sign ticket operations, and the reverse holds too.
- `staffPrincipals: {"<AINOK2 principal_ref>": "<registered staff telegram_id>"}` — server-owned. A request or
  the model never chooses a principal or staff member.
- Optional `staffAiBindings: {"<org UUID>": [{"binding_id", "binding_version"}]}` — per-organization AI resources.
  These are exact references into the one existing AI catalog, not a second catalog, model, orchestrator or RBAC.
  - Keys are organization UUIDs of this `sourceInstance`. Each key is bound at startup to the exact OrgRef
    `{authority: "support-bot", instance: sourceInstance, id}` and compared with the request's OrgRef.
  - `context.ai_bindings` shows only catalog entries listed for that organization.
  - `ai_handoff` is refused before any task is created unless the exact `binding_id`/`binding_version` is listed for
    the organization. The refusal is `409 binding_unavailable`, the same as a missing entry, so another
    organization's resources are not disclosed.
  - Without a map, or for an organization that is not listed, the list is empty and handoff fails closed. All other
    operations are unchanged.
  - A malformed map disables only the ticket paths.
  - Tasks created through this gateway carry `ai_engineer.org_ref` (also part of `authority_digest`). The bridge
    rechecks the scope on every step where it rechecks the catalog binding: claim-checks, request-status,
    publish/cancel-checks, claim-summarizer, summarizer-status, publish-/fail-conclusion. It reads `staffAiBindings`
    fresh from the protected binding module. A scoped task fails closed with `binding_unavailable` if the ticket's
    `organization_ref` is no longer that exact OrgRef, the map no longer lists the exact binding, or the map cannot
    be loaded.
  - Exact replays of an already accepted publish/fail receipt still return only the status (no data, no new
    effect).
  - Telegram tasks have no `org_ref` and keep their behavior.

Optional `staffOnboarding` (AINOK `staff-onboarding.json`) enables «Подключить кабинет АИНОК2» in the staff private
chat, only while this gateway is mounted; see [WORKSPACE_ONBOARDING.md](WORKSPACE_ONBOARDING.md).

A missing or invalid staff part disables only the ticket paths (503); owner-read keeps working. Nonces use the
binding's `consumeNonce`, and authorization uses the binding's existing `centralAuthorizer` (one ACL source). The
production module is AINOK `deploy/organization-private.cjs`. It reads the optional protected files
`support-staff-hmac` and `staff-principals.json` (both or neither) and exports audience `ainok2-tickets`, key
`staff-v1`. The optional protected file `staff-ai-bindings.json` (only together with the staff channel) becomes
`staffAiBindings`.

## Outcomes, idempotency and UNKNOWN

`ainok_ticket_operations` stores one record per `(principal, key)`, with `_id` unique:
- Same key and same body: returns the recorded result with `replayed: true`.
- Same key, different body: `409 idempotency_key_conflict`.
- A first attempt without a recorded outcome: `409 operation_outcome_unknown`. Reconcile through `context`, never
  re-send under a new key.

Current RBAC is evaluated before the ledger. A principal that lost access gets no stored result.

| Outcome | First response | Replay with the same key | `context.operations[].outcome` |
|---|---|---|---|
| applied | 200 + result + `ledger_id` | the same 200 body + `replayed: true` | `applied` |
| deterministic refusal (stale version, CAS, AI authority) | 409 + `message`/code + `ledger_id` | the same 409 body + `replayed: true`, even after the ticket changed again | `rejected` |
| uncertain (failure after the ledger record, e.g. lost post-write step) | `503 {error:"operation_outcome_unknown", ledger_id}` | `409 {error:"operation_outcome_unknown", ledger_id}`; the effect is **never** executed again | `unknown` |

A missing response is not proof that nothing happened. An authorized engineer reconciles `unknown` with the same
`context`:
- `operations` lists only the caller's own records for this ticket in this organization (`org_id` filter):
  `ledger_id`, `op`, `outcome`, `status`, times;
- `history`, `resolution` and `ai_engineer` show what actually happened.

Bounded status recovery for `unknown` uses only an immutable receipt written under the operation's own derived key:

| op | receipt |
|---|---|
| `note` | Internal-note `delivery_key` |
| `resolution_draft` | Resolution version with this intent token |
| `close` | That closure version **and** `closure_resolution_version` equal to it |
| `ai_handoff` | The derived AI `request_id` |

`transfer` has no such receipt and stays `unknown`.

- With a proving receipt, a replay with the same key returns `200 {replayed: true, recovered: true, receipt}`.
- `context.operations[]` shows `outcome: applied, recovered: true, receipt`.
- Nothing is re-executed. The ledger record stays `pending`: there is no forced marking and no background job.
- Without proof the answer stays `operation_outcome_unknown`, and the ticket history remains visible. This is a
  deliberate safety rule.

A refused `close` (`409 conflict`) carries `resolution_saved`. It is either
`{resolution_version, closure: true, intent_token}`, when its version was already saved under this exact intent token
(the version is kept; the ticket is not closed), or `null` for a pure refusal.

If the effect is absent, the engineer may start a **new** intent with a new key. If it is present, nothing is
needed. Known partial case: `close` can refuse after saving its resolution version, when the close CAS finds the
ticket changed. The 409 is recorded and the card shows that resolution version.

## Windows diagnostics for an existing ticket (PL09)

A trusted staff application can opt in by providing `staffWindowsLink.inventory.verify` to the private binding.
With this binding, `mountOrganizationRuntime` returns an in-process function scoped to this instance.
The application supplies the authenticated staff principal, current OrgRef, numeric ticket ID and a structured request.
This operation only associates a workstation with the ticket. It cannot run commands or contact users.

The request carries the operation (`link` or `unlink`), organization UUID `org_id`, ticket `version`,
`expected_link_revision`, `org_binding_version` and `ai_epoch`. Read the version fields from the trusted ticket
store. An absent initial revision counts as zero. A link also requires the following fields.

- `asset_id` is a positive decimal Inventory ID with up to 18 digits encoded as a string without leading zeroes.
- `installation_id` matches `[A-Za-z0-9][A-Za-z0-9._:-]{0,127}` in full.
- `symptom` is one of `performance`, `storage`, `printing`, `network` or `general`.

Central authorization checks `tickets.ai_handoff.write` for the exact organization. The current bot staff
member must be able to see and manage the open or waiting ticket. For a link, the verifier must return exactly
`{org_ref, asset_id, installation_id}` for a verified Windows installation owned by that organization.
The gateway rechecks authority after the lookup. A single conditional MongoDB update checks ticket state,
assignment, visibility, organization, epoch, routing and revision, advances the revision and appends a local
audit entry. Unlinking also advances the revision. Reconcile any uncertain outcome against the ticket and audit before
retrying. The previous revision cannot overwrite a committed change.

Authenticated staff GET context only includes `windows_link` when `exposeInContext` is enabled, the reader
linked the workstation, still manages the ticket, and Inventory reconfirms the mapping. The gateway rechecks
access and the link after assembling the response. A concurrent change can reject the read. Keep exposure
off until the consuming host supports these fields and revalidates the association before dispatch.
No production Inventory adapter is enabled by this change.

The Inventory verifier must opt in to the scoped interface. It sets
`interface_version: 'pl09.inventory_verifier.principal_operation.v1'` and declares
`verify(request, context)` with exactly two parameters. The `request` stays the unchanged #74 body
`{org_ref, asset_id, installation_id}`, and so does the expected answer. `context` is a separate frozen
`{principal_ref, operation}`. `principal_ref` is the principal that `authorize()` has just admitted on that path.
`operation` is `read` for GET context and `link` for the link write. Neither field comes from the request body.
The context never contains a Telegram ID, project or rights. The bot does not retry with another principal and
does not fall back to an unscoped call. The gateway refuses construction, which closes only the ticket gateway, when the
binding is a legacy verifier without the marker or uses another marker. It also refuses a one-argument or rest-argument
`verify`, unknown (stale) binding keys and a non-boolean `exposeInContext`. The binding is copied at
construction. Without `staffWindowsLink` the feature stays disabled.

See `test/ainok-windows-link.test.ts` and the MongoDB suite in `test/mongo/ainok-ticket-gateway.mongo.test.ts`.

## Never done here

No message is sent to the client: not for notes, AI drafts, resolution drafts or close. `customer_reply_draft` is
returned with `sent_to_client: false`. The model has no access to this API or to infrastructure. The AINOK2 AI worker
uses only the fixed bridge CLI, and `support-conclusion-v1` still projects an empty `history`. Forwarding ticket
history to the model would need a separately reviewed protocol version.

## Tests

- `npm test` includes `test/ainok-ticket-contract.test.ts`: a shared signed vector with AINOK, no database.
- `npm test` also includes `test/ainok-ticket-boundary.test.ts`: the boundary and staff-binding separation rules.
  The shared vector now carries `boundary_cases` checked by both repositories.
- `scripts/ainok-cross-repo-e2e.sh <ainok> <bot-sha> <ainok-sha> <receipt.json>`: the joint exact-SHA run. It
  checks clean checkouts, the identical vector, `test:mongo` with the Python e2e **required**
  (`AINOK_E2E_REQUIRED=1`), and the AINOK client/binding tests. It writes a receipt and uses no credentials.
- `npm run test:mongo` runs the real MongoDB suite `test/mongo/*.mongo.test.ts`. It needs either `TASK_MONGO_URL` or
  `MONGOD_BIN` + `MONGO_TEST_ROOT`. Set `AINOK_COPY` to also drive the AINOK2 Python client end to end
  (async child process; the test server shares the Jest event loop).
  CI job: `mongo-integration`.
