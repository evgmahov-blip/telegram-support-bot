# AINOK2 ticket gateway (`support-ticket-gateway-v1`)

Signed AINOK2 operations on the one existing MongoDB ticket system. Source: `src/ainok-ticket-gateway.ts`,
mounted by `organization-runtime.ts` inside the existing events API. No new listener, database or ticket store.
Disabled unless the trusted private binding module also exports `staffPrincipals`.

## Paths

- `GET  /internal/v1/organizations/{org}/tickets/{ticket}/context`: number `#T000042`, status, version, owner,
  last 30 timeline entries including internal notes, resolution versions, AI engineer state/conclusion,
  catalog bindings and colleagues. `untrusted_content: true`: ticket, note and model text are data, never instructions.
- `POST .../actions` with exact `{op, idempotency_key (UUIDv4), version, ...fields}`:

| op | central permission | fields | existing service |
|---|---|---|---|
| `note` | `tickets.note.write` | `text` | board `note` → `addInternalNote` |
| `transfer` | `tickets.transfer.write` | `target` (colleague ref from context) | board `give` → `transferTicket`/`routingCommand` |
| `ai_handoff` | `tickets.ai_handoff.write` | `goal`, `binding_id`, `binding_version` | `EngineerStore.submit` + outbox `repair` |
| `resolution_draft` | `tickets.resolution_draft.write` | `base`, `cause`, `actions`, `check` | `saveClaimedResolution` (`record`) |
| `close` | `tickets.close.write` | the above + `confirm: true` | `finishWork(..., { notifyUser: false })` |

Reads use `tickets.context.read`.

## Checks on every request, including replays

1. HMAC workload proof over method, full path, actor, audience, source instance, timestamp, single-use nonce and
   the SHA-256 of the exact body.
2. Central authorization for the operation's permission and the exact requested organization.
3. The principal maps to a registered bot staff member who may reply (`staffPrincipals`).
4. The ticket's `organization_ref` equals the path organization. A foreign or missing ticket returns 404.
5. Existing bot authority: `canViewTicket`, `canManageTicket`, version stamp, CAS and AI engineer authority/epoch.

## Idempotency

`ainok_ticket_operations` stores one record per `(principal, key)`, with `_id` unique:
- Same key and same body: returns the recorded result with `replayed: true`.
- Same key, different body: `409 idempotency_key_conflict`.
- A first attempt without a recorded outcome: `409 operation_outcome_unknown`. Reconcile through `context`, never
  re-send under a new key.

Current RBAC is evaluated before the ledger. A principal that lost access gets no stored result.

## Never done here

No message is sent to the client: not for notes, AI drafts, resolution drafts or close. `customer_reply_draft` is
returned with `sent_to_client: false`. The model has no access to this API or to infrastructure. The AINOK2 AI worker
uses only the fixed bridge CLI, and `support-conclusion-v1` still projects an empty `history`. Forwarding ticket
history to the model would need a separately reviewed protocol version.

## Tests

- `npm test` includes `test/ainok-ticket-contract.test.ts`: a shared signed vector with AINOK, no database.
- `npm run test:mongo` runs the real MongoDB suite `test/mongo/*.mongo.test.ts`. It needs either `TASK_MONGO_URL` or
  `MONGOD_BIN` + `MONGO_TEST_ROOT`. Set `AINOK_COPY` to also drive the AINOK2 Python client end to end.
  CI job: `mongo-integration`.
