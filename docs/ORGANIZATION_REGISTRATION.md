# Owner-side organization registration (AINOC PR #1174, «Мост»)

`src/organization-register-cli.ts` is a small trusted operator command that
registers **one** organization in the existing owner collection
(`createOrganizationModel(<ticket collection>)` → `<ticket collection>_organizations`)
and binds the Workspace-confirmed owner `principal_ref` to it. It is compiled by
`npm run build` to `build/organization-register-cli.js`; it never starts the bot,
opens no HTTP listener and adds no endpoint.

Workspace central authorization stays the **only** source of rights. The binding
is evidence for later matching in Workspace (OrgRef + `owner_version` + owner
`principal_ref`); it grants nothing locally. Permissions, billing, routing,
tickets, staff/accounts and client profiles are not read for decisions or
modified (tickets are only *counted*: foreign `organization_ref` instances and,
for rollback, references to the created OrgRef).

## What is written

One document, inserted atomically through the existing Mongoose model:

```
org_ref        {authority:'support-bot', instance, id: issueOrgRef(instance)}
owner_version  1, status 'active', display_name, no contacts/engineers
owner_binding  binding_schema 'organization-owner-binding/v1', owner_principal_ref,
               owner_confirmation_ref, idempotency_key, name_key, plan_digest,
               receipt_digest, registered_owner_version, registered_at,
               history[{event:'registered', at, owner_version, plan_digest, operator}]
```

`owner_binding` is an additive optional subdocument of `OrganizationSchema`
(the only change to the PR37 model; all existing records stay valid). The
private read repository uses a nested allowlist projection, so the binding and
the owner principal are never fetched or returned by `/internal/v1`
(`--verify` checks this against the real repository on the real record).

Indexes (declared on the schema, `autoIndex` stays off) are created **only on
apply**, by key, without touching other indexes:

| key | options |
|---|---|
| `org_ref.authority, org_ref.instance, org_ref.id` | unique (pre-existing declaration) |
| `owner_binding.idempotency_key` | unique, partial `$type: 'string'` |
| `org_ref.instance, owner_binding.name_key` | unique, partial `$type: 'string'` |

The partial indexes only constrain records that carry an owner binding. A
same-key index with different options is never replaced: the run is refused
(`index_conflict`).

## Spec file (protected, local)

JSON, absolute path, regular file (symlinks refused via `O_NOFOLLOW`), mode with
no group/other bits (`0600`/`0400`), owned by the operator or root, in a
directory not writable by group/other. Size ≤ 16 KiB. Exactly these keys:

```json
{
  "schema": "organization-registration-spec/v1",
  "instance": "<pre-verified sourceInstance of the private binding>",
  "database": "<database name in MONGO_URI>",
  "ticket_collection": "<db.Supportee.collection.name>",
  "organization_collection": "<ticket_collection>_organizations",
  "display_name": "Мост",
  "idempotency_key": "most-org-registration-20261215-01",
  "owner_principal_ref": "<Workspace principal_ref: canonical UUIDv4>",
  "owner_confirmation_ref": "<reference to the Workspace confirmation record>"
}
```

* `owner_principal_ref` follows the Workspace contract of AINOC PR #1174
  (`web/workspace/auth.py`: `principal_ref = str(uuid.uuid4())`): exactly the
  canonical lowercase hyphenated UUIDv4, **without a namespace**. It is stored in
  `owner_binding` and returned in the receipt byte-for-byte; no prefix is added.
  Anything else is refused (`owner_principal_ref_not_workspace_uuid4`): Telegram
  IDs, names, uppercase/unhyphenated/other-version UUIDs and any `namespace:value`
  form, until another format is confirmed by contract.
* `idempotency_key` must stay stable for this registration (16–128 chars).
* `display_name` must be NFC, trimmed, without control/zero-width/bidi/line-separator code points.

## Trusted runtime binding (checked before any database call)

The CLI does not trust the spec alone. Before connecting it requires:

| Setting | Check |
|---|---|
| `MONGO_URI` | standard DSN; its path database must equal `spec.database`. The database is never overridden (no `dbName` option); after connecting the actual `databaseName` is compared again. |
| `MONGO_COLLECTION` | the bot's existing ticket binding (`db.Supportee = mongoose.model(MONGO_COLLECTION, …)`); must equal `spec.ticket_collection` exactly, and Mongoose pluralization must leave it unchanged (otherwise `ticket_collection_pluralized`). The collection must exist. |
| `ORGANIZATION_TRUSTED_INSTANCE_FILE` | absolute path to a **separate** protected file (same rules as the spec, different inode) holding the pre-verified registered instance, i.e. the `sourceInstance` of the private runtime binding: `{"schema":"organization-trusted-instance/v1","instance":"<instance>"}`. Must equal `spec.instance`; this also covers an empty database where no data can confirm the instance. |

Use the same `MONGO_URI`/`MONGO_COLLECTION` values as the running bot service
(e.g. its systemd `EnvironmentFile` or compose env). If the bot runs without
`MONGO_COLLECTION` (default `bot_<owner_id>`), registration is refused; changing
the bot binding is outside this task. Any argument containing `://` or `mongodb`
is refused; driver error texts are never printed.

## Workflow

```bash
npm run build
export MONGO_URI=… MONGO_COLLECTION=…    # same values as the bot service, from its protected env, not argv
export ORGANIZATION_TRUSTED_INSTANCE_FILE=/etc/support-bot/org-registration/trusted-instance.json
CLI="node build/organization-register-cli.js --spec /etc/support-bot/org-registration/most.json"
$CLI                                      # 1. plan: read-only, prints plan + plan_digest
$CLI --apply --plan-digest <plan_digest>  # 2. apply exactly the reviewed plan
$CLI --verify                             # 3. read-only proof: binding, receipt digest, indexes, no API leak
```

* **Plan** (default) performs only reads (`listCollections`, `find`,
  `countDocuments`, `listIndexes`) and never creates a collection or index.
  The digest covers source (instance/database/collections), intent (name, key,
  owner, confirmation), observed record state and the index definitions.
* **Apply** recomputes the plan and refuses `plan_digest_mismatch` if anything
  changed. It then creates missing indexes, inserts one record (`w: majority`)
  and re-reads it to verify the receipt.
* **Repeat** of apply (same digest, or the digest of the current no-op plan)
  returns the **same receipt** without writing. Parallel identical runs: the
  unique key index lets exactly one insert win; the other returns the winner's
  receipt only if it is the same confirmed plan, otherwise `concurrent_conflict`.

Receipt (stdout, hand over to Workspace for matching):

```
{ schema:'organization-registration-receipt/v1', source{…}, org_ref, owner_version:1,
  owner_principal_ref, idempotency_key, display_name, plan_digest, registered_at, receipt_digest }
```

`receipt_digest` = sha256 of the canonical receipt; it is stored in the record
and recomputed by every run, so tampering with the binding is detected
(`receipt_mismatch`).

## Refusals (fail closed, nothing written)

`wrong_database`, `wrong_collection`, `ticket_collection_missing`,
`foreign_source_instance` (tickets bound to another instance),
`foreign_or_invalid_source_record` (organization of another instance/authority),
preflight: `mongo_uri_database_mismatch`, `ticket_collection_binding_mismatch`,
`ticket_collection_pluralized`, `instance_not_trusted`;
`foreign_owner`, `ambiguous_name_or_legacy_record` (same normalized name: case,
quotes, whitespace, ё/е ignored), `archived_record_with_same_name`, `archived`,
`name_mismatch`, `confirmation_mismatch`, `receipt_mismatch`, `index_conflict`,
`too_many_records` (> 5000 organizations), `plan_digest_mismatch`,
`concurrent_conflict`.

Exit codes: `0` ok, `2` invalid input/spec/env, `3` refused, `4` source
unavailable/unexpected (only the driver error class name is shown).

## Rollback of own creation

```bash
$CLI --rollback                                   # read-only rollback plan + digest
$CLI --rollback --apply --plan-digest <digest>    # archive
```

Allowed only for the record with this idempotency key, this owner and this
receipt, while it is still exactly as created (`owner_version` =
`registered_owner_version`, no contacts/engineers/substitutes, single history
entry) and no ticket references its OrgRef. The update is a single conditional
`findOneAndUpdate` whose filter repeats every checked field — OrgRef, `status`,
`owner_version`, `display_name`, empty contacts/engineers/substitutes,
`updated_at`, all binding fields (owner, confirmation, key, name key, plan and
receipt digests, registered version/time), `history` size 1 and the content of
that single event (`registered`, version, plan digest, time, operator) — so the
comparison happens atomically at the moment of the change and a record modified
after the check is never archived (`concurrent_change`). The returned document
is verified (`archived`, version + 1, own history event). Effect: `status →
archived`, `owner_version + 1`, history event `archived_by_rollback`. Ticket
references live in another collection and are checked just before the update,
not atomically with it (no writer of non-null ticket OrgRefs exists today). Nothing is
deleted; indexes stay. A repeat returns the same result; any concurrent change
yields `concurrent_change`. After rollback the name and key cannot be registered
again by this tool (archived records are refused) — that needs a separate owner
decision.

## Audit

* In the record: `owner_binding.history` (event, time, owner_version,
  plan_digest, OS operator incl. `SUDO_USER`), written atomically with the change.
* One JSON line per run on stderr (`audit: organization_registration`): mode,
  outcome/refusal, operator, spec sha256, instance, database, collection, key,
  plan/receipt digests, OrgRef, owner_version. Never the DSN or owner principal.
  Keep it, e.g. `2>>/var/log/support-bot/org-registration.audit.jsonl`.

## Constraints for the real run

* Separate, explicitly approved operator task on the target server (VM). Run
  as the service operator; the bot may keep running (it does not write this
  collection). Take a `mongodump` of the organization and ticket collections first.
* The trusted instance file is written by the operator from the already verified
  `sourceInstance` of the private runtime binding, separately from the spec;
  `MONGO_URI`/`MONGO_COLLECTION` must be the bot service's own values.
* `owner_principal_ref` (UUIDv4) must be confirmed in Workspace beforehand; this
  tool cannot check Workspace and does not call any external system.
* Review the printed plan (source, owner, indexes, writes) before apply; never
  reuse a digest from another environment.
* No RBAC is granted by name or binding: access to «Мост» data through
  `/internal/v1` still requires Workspace central authorization returning this OrgRef.
* Single-document atomicity only; no multi-document transaction is used or needed.
  Index creation happens before the insert; if the insert is then refused, the
  created indexes remain (they match the model declaration and constrain only
  bound records).
* Not tested against a live replica set in this change; Jest covers logic with
  synthetic in-memory sources. Validate on a temporary MongoDB first.
