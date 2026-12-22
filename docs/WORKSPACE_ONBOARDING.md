# «Подключить кабинет АИНОК2» (личный чат сотрудника)

Source: `src/workspace-onboarding.ts` (flow, no authority), `src/workspace-onboarding-telegram.ts` (Telegram glue),
`organization-runtime.ts` (binding). Server side and the security contract: AINOK `docs/staff-onboarding.md`.

- The button appears in the staff member's own private chat only when the private binding module exports a valid
  `staffOnboarding` and the AINOK2 staff ticket gateway is mounted. Malformed binding: hidden, fixed log line.
- Steps: button → status → the staff member sends the work email → the Workspace mail account sends a code → the staff
  member sends 6 digits → the cabinet link (`workspace_url` of the binding only) is shown.
- Every callback and text re-checks: own private chat, registered active staff member with `reply`, exact `org_ref`.
- The message with the address or code is deleted best effort. Neither is logged or stored; the bot keeps only a
  per-actor in-memory intent (15 min) with a random flow secret, replaced on every re-delivery.
- «Отключить кабинет» revokes what this path linked. Disabling an engineer in «Инженеры» also calls revoke; an
  unconfirmed result is shown to the admin, never assumed.
- No Workspace rights, roles or MSI access are granted by the bot or by this path.

Tests: `test/workspace-onboarding.test.ts` (scripted client, no DB/network).
