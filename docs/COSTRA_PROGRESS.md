# COSTRA — Progress Tracker

> **Read this first.** Keep it short; it is a snapshot that points to the detail elsewhere:
> - [`COSTRA_PRODUCT_STATUS.md`](COSTRA_PRODUCT_STATUS.md): what exists, and the evidence for it
> - [`COSTRA_MASTER_ROADMAP.md`](COSTRA_MASTER_ROADMAP.md): phases, checklists, acceptance criteria
>
> Update this file whenever a milestone changes state, recording what was actually verified.

**Last updated:** 2026-11-30
**Branch:** `phase2-core-task-loop`, branched from `main` @ `005bd29`. It is open as draft PR #1 and **not merged**.
**Roadmap:** approved by the owner on 2026-11-30, together with the instruction to start Phase 2.

## Where we are

- **Phase 2, the core task loop, is complete** (2026-11-30): unit-tested, PostgreSQL-tested in CI, and browser-tested, with the simulated chain only.
- **Next milestone:** owner's choice between Phase 3 (user journey UI) and Phase 4 (budget enforcement). The Phase 0 public-demo decision is still open.
- **In parallel:** the remaining Phase 0 hygiene items, and Phase 1's remaining PG scenarios.

## Completed milestones (with evidence)

| Milestone | Evidence | Level |
|---|---|---|
| Persistence, ownership, migrations 0001–0012 | `tests/step2_*`, `tests/integration/phase2/3/4-*` | Unit + CI-PG |
| Exact money and exact plan persistence | `tests/step3_*`, `phase3-postgres` | Unit + CI-PG |
| API-key, browser-session and CSRF auth | `tests/step5`, `step6`, `step6_3`, `step6_11_2` | Unit |
| Guarded reservation + idempotent execution | `tests/step4_*`, `phase4-guarded-postgres` (fixture fixed; passes in CI run `46470484421`) | Unit + CI-PG |
| **Phase 2 core task loop** (guarded tasks, approve, lifecycle wiring, deterministic worker, simulated adapter) | `tests/task-loop.test.ts` (10 unit); `tests/integration/task-loop-postgres.test.ts` (10 scenarios) pass in CI on PG16, run `46470484421`; browser walk-through passed 2026-11-30 (roadmap §Phase 2); simulated chain only | Unit + CI-PG + browser |
| Durable attempts, canonical intent, ambiguous-submission safety | `tests/step6_10_2`, `step6_10_3`; committed in `42a2ef7` | Unit |
| Strict receipt verification and settlement associations | `tests/step4_3_1`, `step6_10_4` | Unit |
| Verified-success settlement on real PostgreSQL | `arc-settlement-postgres`: 25 pass / 0 fail / 97 assertions; `current_spend 1.001000`, reservation released; fake verifier, **no chain** | PG-tested (developer-reported) |
| Documentation baseline and repository hygiene | `docs/COSTRA_*.md`, `CLAUDE.md`; work committed; stale test fixed | — |

## Completed but not fully verified

- Email, Google and wallet login: these work in the UI, but email and wallet have no dedicated tests.
- The `execution-submission-attempts-postgres` opt-in test exists, but no recorded run.
- Live Arc Testnet payment: the code exists, but no tx hash or run record exists in the repo.

## Remaining milestones (in order)

0. Hygiene: gate the public demo, delete the orphan vault test, fix doc drift, merge the branch.
1. Remaining settlement PG scenarios and recovery tooling.
3. Complete user journey UI.
4. Budget enforcement across controlled spending.
5. Live Arc Testnet validation.
6. Vault design.
7. Deposits and withdrawals.
8. EIP-712 authorization.
9. Vault-authorized execution.
10. Wallet and vault UX.
11. Analytics and settings.
12. Developer tooling.
13. Production readiness.

## Current blockers and owner decisions

1. **No local disposable PostgreSQL.** The Docker engine would not start, and a local PostgreSQL binary was not permitted. CI on PR #1 is the PG verification path for now.
2. **Public demo `/api/v1/public/tasks`.** It is unauthenticated and spends 0.01 testnet USDC per call outside the guarded path. Gate it or disable it?
3. **Merge `phase2-core-task-loop` into `main`?** CI is green and the browser walk-through passed. Merging is your call.
4. A live testnet run (Phase 5) needs explicit authorization. The vault phases need a custody decision.

## Next recommended task

Owner decisions first:
1. Gate or disable the public demo (Phase 0).
2. Merge PR #1.
3. Choose between Phase 4 (budget enforcement across controlled spending) and Phase 3 (user journey UI).

Phase 4 is recommended next: it must exist before a real LLM agent is plugged into the worker, because inference costs are currently observed rather than pre-reserved.

## Last verified status

**2026-11-30, CI on PR #1, run `46470484421` (PostgreSQL 16):**
- all typechecks, lint, and fresh + idempotent migrations pass;
- `bun test`: 282 pass, 0 fail, 14 skip (opt-in suites: settlement, attempts, staging, live smoke);
- diff hygiene passes.

**Locally (`COSTRA_ENV=test bun --no-env-file test`):** 256 pass, 52 DB-gated skips. The only error is the untracked orphan vault test.

**Browser (2026-11-30):** the Phase 2 walk-through passed on a disposable local PG 17.5 with headless Edge, after fixing the TaskDetail negative-variance crash it found.

**Not run:** live chain, and the opt-in PG suites (the settlement suite was last run by the developer, as reported earlier).
