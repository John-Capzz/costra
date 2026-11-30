# COSTRA — Progress Tracker

> **Read this first.** Keep it short; it is a snapshot that points to the detail elsewhere:
> - [`COSTRA_PRODUCT_STATUS.md`](COSTRA_PRODUCT_STATUS.md): what exists, and the evidence for it
> - [`COSTRA_MASTER_ROADMAP.md`](COSTRA_MASTER_ROADMAP.md): phases, checklists, acceptance criteria
>
> Update this file whenever a milestone changes state, recording what was actually verified.

**Last updated:** 2026-11-30
**Branch:** `phase2-core-task-loop`, branched from `main` @ `005bd29`, **not merged**.
**Roadmap:** approved by the owner on 2026-11-30, together with the instruction to start Phase 2.

## Where we are

- **Current milestone:** Phase 2, the core task loop. It is implemented and unit-tested, and **waiting on its PostgreSQL acceptance run**.
- **In parallel:** the remaining Phase 0 hygiene items, and Phase 1's remaining PG scenarios.

## Completed milestones (with evidence)

| Milestone | Evidence | Level |
|---|---|---|
| Persistence, ownership, migrations 0001–0012 | `tests/step2_*`, `tests/integration/phase2/3/4-*` | Unit + CI-PG |
| Exact money and exact plan persistence | `tests/step3_*`, `phase3-postgres` | Unit + CI-PG |
| API-key, browser-session and CSRF auth | `tests/step5`, `step6`, `step6_3`, `step6_11_2` | Unit |
| Guarded reservation + idempotent execution | `tests/step4_*`, `phase4-guarded-postgres` (fixture fixed for guarded mode; not re-run) | Unit + PG |
| Durable attempts, canonical intent, ambiguous-submission safety | `tests/step6_10_2`, `step6_10_3`; committed in `42a2ef7` | Unit |
| Strict receipt verification and settlement associations | `tests/step4_3_1`, `step6_10_4` | Unit |
| Verified-success settlement on real PostgreSQL | `arc-settlement-postgres`: 25 pass / 0 fail / 97 assertions; `current_spend 1.001000`, reservation released; fake verifier, **no chain** | PG-tested (developer-reported) |
| Documentation baseline and repository hygiene | `docs/COSTRA_*.md`, `CLAUDE.md`; work committed; stale test fixed | — |

## Completed but not fully verified

- **Phase 2 core task loop** (guarded tasks, approve, lifecycle wiring, deterministic worker, simulated adapter, UI). It is unit-tested in `tests/task-loop.test.ts` (10 pass), with typecheck and lint clean. The PG acceptance test `tests/integration/task-loop-postgres.test.ts` (10 scenarios) is **written, not run**.
- Email, Google and wallet login: these work in the UI, but email and wallet have no dedicated tests.
- The `execution-submission-attempts-postgres` opt-in test exists, but no recorded run.
- Live Arc Testnet payment: the code exists, but no tx hash or run record exists in the repo.

## Remaining milestones (in order)

0. Hygiene: gate the public demo, delete the orphan vault test, fix doc drift, merge the branch.
1. Remaining settlement PG scenarios and recovery tooling.
2. **Finish Phase 2:** run the PG acceptance test and do a browser walk-through.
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

1. **No disposable PostgreSQL in this environment.** The Docker Desktop engine would not start (WSL distro stopped), and starting a local PostgreSQL binary was not permitted. To unblock, do one of the following:
   - start Docker and run the commands below;
   - push the branch so CI runs the PG suites;
   - allow a local PostgreSQL.
2. **Public demo `/api/v1/public/tasks`.** It is unauthenticated and spends 0.01 testnet USDC per call outside the guarded path. Gate it or disable it?
3. **Merge `phase2-core-task-loop` into `main`?** Only after the PG run is green.
4. A live testnet run (Phase 5) needs explicit authorization. The vault phases need a custody decision.

## Next recommended task

Run the Phase 2 PG acceptance test against a disposable database:

```powershell
docker run --name costra-pg-verify -e POSTGRES_USER=costra_verify -e POSTGRES_PASSWORD=costra_verify_password -e POSTGRES_DB=costra_verify -p 55432:5432 -d postgres:16
$env:COSTRA_ENV = 'test'
$env:DATABASE_URL = 'postgresql://costra_verify:costra_verify_password@localhost:55432/costra_verify'
$env:PGSSL = 'false'
bun --no-env-file test tests/integration/task-loop-postgres.test.ts tests/integration/phase4-guarded-postgres.test.ts
```

Then fix whatever fails, do a browser walk-through, and mark Phase 2 complete here and in the roadmap.

## Last verified status

**2026-11-30, `COSTRA_ENV=test bun --no-env-file test`:**
- 256 pass, 52 skip (DB-gated), 0 real failures.
- The only error is the import failure of the untracked orphan `vault-owner-proof-concurrency` test.
- `typecheck:all` and `lint:check` are clean.

**Not run:** any PostgreSQL suite, and any browser test.
