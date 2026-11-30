# COSTRA — Progress Tracker

> **Read this first.** Keep it short; it is a snapshot that points to the detail elsewhere:
> - [`COSTRA_PRODUCT_STATUS.md`](COSTRA_PRODUCT_STATUS.md): what exists, and the evidence for it
> - [`COSTRA_MASTER_ROADMAP.md`](COSTRA_MASTER_ROADMAP.md): phases, checklists, acceptance criteria
>
> Update this file whenever a milestone changes state, recording what was actually verified.

**Last updated:** 2026-11-30 (documentation reconciliation; no code changed)
**Branch:** `main` @ `005bd29`. A large amount of work is **uncommitted**.
**Roadmap status:** draft, **awaiting owner review**. Do not start Phase 2 until it is approved.

## Where we are

- **Overall phase:** Phase 0 (truthful baseline & hygiene) is in progress. Phase 1 (execution safety & settlement) is mostly complete.
- **Current milestone:** Phase 0, owner review of the documentation, then the commit and hazard decisions.

## Completed milestones (with evidence)

| Milestone | Evidence | Level |
|---|---|---|
| Persistence, ownership, migrations 0001–0012 | `tests/step2_*`, `tests/integration/phase2/3/4-*` | Unit + CI-PG |
| Exact money and exact plan persistence | `tests/step3_*`, `phase3-postgres` | Unit + CI-PG |
| API-key, browser-session and CSRF auth | `tests/step5`, `step6`, `step6_3`, `step6_11_2` | Unit |
| Guarded reservation + idempotent execution | `tests/step4_*`, `phase4-guarded-postgres` | Unit + CI-PG |
| Durable attempts, canonical intent, ambiguous-submission safety | `tests/step6_10_2`, `step6_10_3` | Unit *(uncommitted)* |
| Strict receipt verification and settlement associations | `tests/step4_3_1`, `step6_10_4` | Unit *(uncommitted)* |
| Verified-success settlement on real PostgreSQL | `tests/integration/arc-settlement-postgres.test.ts`: 25 pass / 0 fail / 97 assertions; `current_spend 1.001000`, reservation released; migrations 0001–0017; fake verifier, **no chain** | PG-tested (developer-reported run) |
| Product documentation baseline | `docs/COSTRA_*.md`, `CLAUDE.md` | — |

## Completed but not fully verified

- Email, Google and wallet login: they work in the UI, but email and wallet have no dedicated tests.
- The `execution-submission-attempts-postgres` opt-in test exists, but no recorded run.
- Live Arc Testnet payment: the code exists and commit messages claim it was run, but **no tx hash or run record exists in the repo**.

## Remaining milestones (in order)

0. Hygiene: commit work, gate the public demo, make test runs safe, delete the orphan vault test, fix doc drift.
1. Remaining settlement PG scenarios (reverted, overrun, concurrent) and recovery tooling.
2. **Core task loop with a deterministic local agent worker** (recommended next).
3. Complete user journey UI.
4. Budget enforcement across controlled spending.
5. Live Arc Testnet validation.
6. Vault design.
7. Vault deposits and withdrawals.
8. EIP-712 authorization.
9. Vault-authorized execution.
10. Wallet and vault UX.
11. Analytics and settings.
12. Developer tooling.
13. Production readiness.

## Current blockers and owner decisions

1. **Commit the uncommitted work?** This covers Phase 6.10/6.11, migrations 0013–0017 and the auth services.
2. **Public demo `/api/v1/public/tasks`.** It is unauthenticated and sends 0.01 testnet USDC per call from the server key, bypassing the guarded path. Gate it or disable it?
3. **Local `.env` sets `RUN_ARC_TESTNET_SMOKE` with a real testnet key.** Do not run a bare `bun test` here. See Product Status §8.1.
4. A live testnet run (Phase 5) needs explicit authorization.
5. The vault phases need a custody product decision (Phase 6).

## Next recommended task

After the roadmap is approved and the Phase 0 decisions are made, start **Phase 2: Core task loop**:
- make guarded tasks creatable;
- wire the existing lifecycle machine;
- add a deterministic local worker that pays through the existing guarded path using a simulated adapter.

No LLM, no chain, no real funds. Rationale: [roadmap § Phase 2](COSTRA_MASTER_ROADMAP.md#phase-2--core-task-loop-lifecycle-guarded-tasks-deterministic-local-agent-worker-recommended-next).

## Last verified status

- **2026-11-30:** documentation reconciliation by reading source, tests, migrations and history. **No tests were run**, to avoid the live-chain `.env` hazard.
- The latest test evidence is the developer-reported settlement PG run above.
- CI (`.github/workflows/ci.yml`) runs typechecks, lint, migrations and `bun test` on PG16. Its pass/fail state for the uncommitted tree is unknown.
