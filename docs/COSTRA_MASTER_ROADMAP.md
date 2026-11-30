# COSTRA — Master Roadmap

> **Purpose.** The central development plan from today's implementation to the intended COSTRA product.
> **Source of current truth:** [`COSTRA_PRODUCT_STATUS.md`](COSTRA_PRODUCT_STATUS.md). **Progress snapshot:** [`COSTRA_PROGRESS.md`](COSTRA_PROGRESS.md).
> **Supersedes** the legacy V1 checklist in [`docs/roadmap.md`](roadmap.md), which is kept for history.
> **Last reconciled:** 2026-11-30. **Status:** *Draft, awaiting owner review.* No roadmap work starts until it is approved.

## How to use this roadmap

- Phases are ordered by **dependency first, then product value**. A phase may start only when its dependencies are met.
- Mark an item `[x]` **only** with evidence: a passing test, a recorded run, or a tx hash. Write "(PG-tested)", "(chain-verified)" and so on when the verification level matters.
- Every milestone uses the same verification vocabulary: **unit-tested · service-tested · PostgreSQL-tested · blockchain-tested · browser-tested**.
- When a milestone completes, update this file **and** `COSTRA_PROGRESS.md` with the actual result.
- Real funds are only ever **Arc Testnet** funds unless a later phase explicitly says otherwise and the owner approves it.

### Status legend

| Label | Meaning |
|---|---|
| ✅ Completed | Implemented, with sufficient evidence |
| 🟨 Completed, not fully verified | Exists; specific verification still owed |
| 🔄 In progress | Started, not complete |
| ⬜ Remaining | Not implemented |
| ⛔ Blocked | Waiting on a decision, external config, or another milestone |

### Phase overview

| # | Phase | Status | Depends on | Real funds |
|---|---|---|---|---|
| 0 | Truthful baseline & repository hygiene | 🔄 (work committed; demo gate and doc drift remain) | — | No |
| 1 | Execution safety & settlement foundation | 🟨 (mostly done) | 0 | No |
| 2 | **Core task loop: lifecycle, guarded tasks, deterministic local agent worker** ← *current* | ✅ complete (unit, CI-PostgreSQL, browser-tested; simulated chain) | 0, (1) | No |
| 3 | Task progress, results & complete user journey | ⬜ | 2 | No |
| 4 | Budget enforcement across controlled spending | ⬜ | 2 | No |
| 5 | Controlled live Arc Testnet validation | ⛔ owner authorization + funded testnet key | 1, 2, 4 | Testnet only |
| 6 | User-controlled vault: design & threat model | ⛔ product decision on custody | 5 | No |
| 7 | Vault contract: deposits & withdrawals | ⬜ | 6 | Testnet only |
| 8 | EIP-712 bounded payment authorization | ⬜ | 6, 7 | Testnet only |
| 9 | Vault-authorized payment execution | ⬜ | 1, 4, 7, 8 | Testnet only |
| 10 | User-facing wallet / vault experience | ⬜ | 7–9 | Testnet only |
| 11 | Analytics & settings completion | ⬜ | 3 (partly 4) | No |
| 12 | Developer tooling (SDK, docs, API) | ⬜ | 2–4 | No |
| 13 | Production readiness | ⬜ | all prior in-scope phases | Decision required |

```
0 ─► 1 ─► 2 ─► 3 ─► 11
          │    └──► 12
          └─► 4 ─► 5 ─► 6 ─► 7 ─► 8 ─► 9 ─► 10 ─► 13
```

**Why this order:**
- **Agent work comes first.** The core promise is "an agent does paid work, bounded by an approved budget". Today no agent works for a signed-in user (Phase 2).
- **The task loop is the foundation.** Budget enforcement (4) and live validation (5) are only meaningful once there is a real task loop that spends.
- **The vault comes last.** Phases 6–10 replace the *funding source* of a payment path that already works. Building them before the loop exists would add blockchain complexity with no user-visible product.

---

## Phase 0 — Truthful baseline & repository hygiene

**Objective:**
- Establish an accurate, persistent record of the product.
- Remove hazards that could lose work or move funds by accident.

**Why it matters:**
- The most valuable recent work is uncommitted.
- Several docs contradict the code.
- A plain `bun test` in this checkout can trigger a live testnet payment.

**Reusable:** the existing `docs/` set and the CI workflow.

**Completed:**
- [x] Product status, master roadmap and progress tracker created (`docs/COSTRA_*.md`, 2026-11-30).
- [x] Root `CLAUDE.md` handoff created.
- [x] Documentation drift recorded (Product Status §7.3).

**Remaining:**
- [x] Uncommitted Phase 6.10/6.11 and auth work committed (`42a2ef7`, branch `phase2-core-task-loop`, owner-approved 2026-11-30). `costra-constraint-inspection.tmp.mjs` was left untracked.
- [x] Stale `tests/step5_1.test.ts` fixed (`d1907d9`). It had failed since `11d3469` renamed `VITE_API_BASE_URL`.
- [x] Safe local test command verified: `COSTRA_ENV=test bun --no-env-file test` keeps `.env` (Arc key, `RUN_ARC_TESTNET_SMOKE`) out of the test process.
- [ ] Merge `phase2-core-task-loop` into `main` (owner decision).
- [ ] ⛔ *Owner decision:* gate or disable the unauthenticated public demo (`/api/v1/public/tasks`). It spends testnet USDC outside the guarded path (Product Status §7.2). Minimum option: a feature flag, off by default.
- [ ] Remove the live-chain test trigger from the default local test environment (`RUN_ARC_TESTNET_SMOKE` in `.env`), or document a clean `.env.test` workflow.
- [ ] Resolve the orphan `tests/integration/vault-owner-proof-concurrency.test.ts`: delete it, or move it to a vault branch until Phase 7.
- [ ] Fix documentation drift:
  - `AGENTS.md` mainnet adapter claim;
  - the `db/migrations/README.md` attempts sentence;
  - the `docs/security.md` replay section;
  - the README roadmap link.
- [ ] Record a full green test run (unit + CI-PG) at the committed HEAD.
  - The unit suite is green locally (2026-11-30): 256 pass, 52 DB-gated skips.
  - The only error is the untracked orphan vault test.
  - The PG suites have not been run.

**Dependencies:** none.

**Acceptance criteria:**
- The working tree is clean or intentionally staged.
- The default local `bun test` cannot touch a live chain or a non-disposable DB.
- No doc claims a capability that does not exist.

**Testing:** a full `bun test` with a clean env and the CI run green on the committed HEAD.

**Database / blockchain / real funds:** none / none / **no**.

**Definition of done:** the owner has reviewed the documentation, the work is committed, the hazards are removed, and CI is green.

---

## Phase 1 — Execution safety & settlement foundation

**Objective:** a provably safe controlled payment path: reserve → durable intent → submit → verify receipt → settle atomically.

**Why it matters:**
- This is the trust core of COSTRA.
- Every later funding model (hot key today, vault later) must flow through it.

**Reusable:** everything listed below. This phase is largely complete.

**Completed** (evidence in Product Status §3.10, §5, §6):
- [x] Guarded execution with atomic SQL reservation (`tasks.ts:173`). PG-tested in CI (`phase4-guarded-postgres`).
- [x] Idempotent execution requests, with link repair on replay (`arc-execution.ts:79-117`). Unit-tested.
- [x] Canonical execution intent and `intent_hash` (`execution-intent.ts`). Unit-tested (`step6_10_3`).
- [x] Durable submission-attempt persistence, migration 0017. Unit-tested (`step6_10_3`).
- [x] Ambiguous submission safety: `broadcast_unknown`, reservation held, no resubmission. Unit-tested (`step6_10_2`).
- [x] Strict USDC Transfer-log receipt verification (`arc-adapter.ts:414`). Unit-tested with a mocked RPC (`step4_3_1`).
- [x] Persisted-intent receipt expectations and settlement association checks. Unit-tested (`step6_10_4`).
- [x] Atomic, idempotent settlement; actual spend not clamped; overrun → `blocked` + `SPEND_BLOCKED`. Unit-tested.
- [x] Verified-success settlement scenario **PostgreSQL-tested**: disposable DB, migrations 0001–0017, fake receipt verifier, 25/25 tests and 97 assertions; `current_spend 1.001000`, reservation released. Developer-reported; consistent with the test file.

**Completed, not fully verified:**
- [ ] 🟨 `execution-submission-attempts-postgres` opt-in test: it exists, but no run is recorded.
- [ ] 🟨 Work is uncommitted (see Phase 0).

**Remaining:**
- [ ] Reverted-receipt settlement, PG scenario: reservation released, attempt `reverted`, spend unchanged.
- [ ] Overrun settlement, PG scenario: `blocked`, a single `SPEND_BLOCKED` event, exact overrun amount.
- [ ] Concurrent double-track, PG scenario: exactly one settlement.
- [ ] Inconsistent persisted-row PG scenarios: amount, destination or hash mismatch → fails closed.
- [ ] Operator recovery tooling for `broadcast_unknown` and "submitted but not persisted": a read-only inspection script first, then an approved repair procedure. Uses the existing recoverable index.
- [ ] Decide nonce allocation (the `nonce` column exists and is unused). Required before any concurrent live submission.
- [ ] *(Optional, can move to Phase 2/5)* Background receipt tracker for `submitted`/`pending` attempts, calling the existing `trackArcUsdcTransaction`.

**Dependencies:** Phase 0 commit.

**Acceptance criteria:** every settlement outcome (verified, reverted, invalid, pending, ambiguous) has a PG-tested scenario asserting the persisted state.

**Testing:** opt-in PG harness (`arc-settlement-postgres` pattern) with injected fake verifiers. **No chain.**

**Database:** none beyond 0017, unless recovery needs a `manual_review` workflow table.

**Blockchain / real funds:** none / **no**.

**Definition of done:** all remaining checkboxes are PG-tested and the recovery procedure is documented in `docs/failure-recovery.md`.

---

## Phase 2 — Core task loop: lifecycle, guarded tasks, deterministic local agent worker *(recommended next)*

**Objective:**
- An approved task actually runs.
- A deterministic, local, offline "agent worker" picks it up and moves it through `budgeted → executing → tracked → reconciled`.
- The worker emits cost events and makes controlled payments through the **existing** guarded execution path, using a **simulated chain adapter**.
- It produces a result.
- The full PLAN → BUDGET → EXECUTE → TRACK → RECONCILE loop runs end-to-end without network, LLM or chain.

**Why it matters:**
- Today a signed-in user can plan, approve and create a task, and then nothing happens.
- The guarded path is unreachable (`POST /tasks` hard-codes `observe`).
- The lifecycle machine is unwired.
- The only working "agent" is the unauthenticated demo that bypasses every guard.

This phase connects the product's existing pieces into the core promise, safely and testably.

**Reusable:**

| Piece | Source |
|---|---|
| Lifecycle machine | `transitionTask` in `server/services/task-lifecycle.ts` (tested, unwired) |
| Event recording and idempotency | `server/services/task-events.ts` |
| Guarded execution, settlement and blocking | `server/services/arc-execution.ts` |
| Adapter seam for a simulated adapter | `ArcReceiptVerifier` / `ArcAdapter` |
| Results | `PATCH /tasks/:id/result` + `tasks.result` |
| Reconciliation | `server/services/reconciliation.ts` |
| Agent work structure to copy (not its payment code) | Groq demo flow in `server/services/public-demo-agent.ts` |

**Status:** 🟨 Implemented, unit-tested and **PostgreSQL-tested in CI** (2026-11-30, branch `phase2-core-task-loop`, PR #1, run `46470484421`). **Browser-tested on 2026-11-30. Phase 2 is complete** (simulated chain only; no LLM, no live chain).

**Implemented** (unit-tested and CI-PostgreSQL-tested):
- [x] Guarded task creation: `spendingMode` on `POST /tasks` (default `observe`; `guarded` requires `planId`), with a selector in PlanDetail.
- [x] Lifecycle wired through the existing `transitionTask`. No second state machine.
  - `POST /tasks/:id/approve`: planned→budgeted
  - Worker claim: →executing
  - Agent done: →tracked
  - Reconcile, worker or route: →reconciled
  - Revert or error: →failed
  - Overrun or no headroom: →blocked
- [x] Guarded tasks in a final state reject new cost-bearing events (row-locked).
  - *Deviation from plan:* observe-mode events are still accepted. They report spend that already happened outside COSTRA, so rejecting them would make the audit trail inaccurate.
  - Results are not restricted. Reconcile is refused while a guarded task is budgeted or executing.
- [x] Deterministic local worker: `server/workers/task-worker.ts`, `scripts/task-worker.ts`, `bun run worker:local`.
  - It uses a pluggable `AgentRunner`, with `DeterministicAgent` as the implementation.
  - *Deviation from plan:* claiming uses the lifecycle's conditional `UPDATE` instead of `FOR UPDATE SKIP LOCKED`. One worker wins, so no new claim column or migration was needed.
- [x] Simulated chain adapter (`server/services/simulated-arc-adapter.ts`).
  - Outcomes are scripted: verified, reverted, pending, submit-ambiguous.
  - It refuses staging/production, and its transactions are persisted as `execution_mode='simulated'` (new optional parameter on `executeArcUsdcTransfer`, default `real`).
- [x] Execution references persisted for the UI: `GET /tasks/:id/executions`, and TaskDetail lists them, so tracking survives a reload.
- [x] TaskDetail shows lifecycle progress (polling every 3 seconds while running), the approve action and the result.

**Remaining:**
- [x] **PostgreSQL acceptance passed in CI** on PostgreSQL 16 (PR #1, run `46470484421`, 2026-11-30). All 10 scenarios in `tests/integration/task-loop-postgres.test.ts` passed, plus `phase4-guarded-postgres`. Totals: 282 pass, 0 fail, 14 opt-in skips. The scenarios cover:
  - happy path with idempotent re-run;
  - worker discovery;
  - concurrent claim;
  - block on recorded overrun;
  - block on reservation headroom;
  - settlement overrun;
  - ambiguous submission (no resubmit);
  - revert;
  - pending then resume;
  - API create/approve.

  The first CI run (`46469856149`) found a real bug, fixed in `8e08ac3`: `gas_usdc` is `NUMERIC(18,8)`, and the worker's payment event rejected its 8-decimal value. The same run exposed a stale migration-list assertion, also fixed.
- [x] **Browser walk-through passed** (2026-11-30). Environment: disposable local PostgreSQL 17.5 on loopback, API and Vite dev server with no `.env`, headless Microsoft Edge via Playwright, and the real `bun run worker:local -- --once`. The flow, with screenshots at each step:
  1. Sign in: through the real `POST /auth/login`, because no password UI exists. The agent was created via `POST /agents`, because no agent UI exists.
  2. Plan: create, generate, approve.
  3. Task: select **Guarded** (the default), then create the task.
  4. Approve the budget: the task shows **Queued**.
  5. The worker runs.
  6. TaskDetail shows **Reconciled**, with the result, a confirmed `simulated` payment, Planned vs Actual, and a 7-event timeline.
  
  The walk-through found a real crash: TaskDetail went blank for any task that came in under its estimate, because the negative reconciliation variance was parsed without `allowNegative`. It is fixed in the commit after `b8bfffd`.
- [ ] *(Phase 3 polish, found in the walk-through)*
  - Hide the manual payment form on final-state tasks.
  - Show no explorer-link icon for simulated transactions.
  - `formatUsd` truncates instead of rounding (0.014 shows as $0.01, and 4.986 as $4.98).
- [ ] ⛔ Replace the public demo payment with the guarded path, or disable it. This is still an owner decision (Phase 0).

**Dependencies:** Phase 0 (commit, demo gate). Phase 1 is complete enough to rely on; its remaining PG scenarios can run in parallel.

**Acceptance criteria:**
- A signed-in user creates a guarded task from an approved plan and it is processed automatically to `reconciled`, with a result.
- A scripted overrun ends in `blocked` with `SPEND_BLOCKED`, and the worker stops spending.
- A scripted ambiguous submission leaves the reservation held and the task paused, not failed-and-released.
- Re-running the worker is idempotent: no duplicate events or payments.

**Testing:**
- Unit: lifecycle wiring, worker step logic.
- Service: worker + guarded execution with the simulated adapter.
- **PostgreSQL-tested:** full loop on a disposable DB.
- Browser: a manual run-through of the plan → task → result screen.

**Database:**
- Probably a worker claim/lease column or table (for example `tasks.claimed_at` / `worker_id`) as a new forward migration.
- Possibly `tasks.spending_mode` defaults.

**Blockchain / real funds:** none (simulated adapter only) / **no**.

**Definition of done:** the acceptance criteria pass in a PG-tested end-to-end test, and the loop is demonstrable locally with no external credentials.

---

## Phase 3 — Task progress, results & complete user journey

**Objective:** the whole journey is usable in the UI: select or create agent → describe task → estimate → set budget → approve → watch progress → see result and cost → reconciliation.

**Why it matters:** the backend loop (Phase 2) must be visible and controllable by the end user.

**Reusable:** `PlanNew`, `PlanDetail` and `TaskDetail` pages; `costraApi`; event timeline; reconciliation endpoint.

**Remaining:**
- [ ] Agent create/edit UI (`POST /agents` exists; add update).
- [ ] Explicit budget step distinct from plan approval (task budget, spending mode).
- [ ] Live task progress: polling first, consistent with the existing `/demo` polling; WebSocket/SSE only if needed.
- [ ] Result display on TaskDetail; a reconcile action, or auto-reconcile on `tracked`.
- [ ] Cancel / stop a running task (lifecycle → `failed`/`blocked`, release unused reservations safely).
- [ ] Fill AgentDetail placeholders: active tasks and health, from real data.
- [ ] Decide on and route or remove `CircleAuth.tsx` and `Signup.tsx`; decide whether password login gets a UI.

**Dependencies:** Phase 2.

**Acceptance criteria:** a new user can complete the journey in the browser without using the API directly.

**Testing:** contract tests for new endpoints, plus **browser-tested** E2E (introduce Playwright, or document a manual script).

**Database:** an agent update column set, if needed.

**Blockchain / real funds:** none / no.

**Definition of done:** browser-tested journey recorded in `docs/`.

---

## Phase 4 — Budget enforcement across controlled spending

**Objective:** every spend that passes through COSTRA is checked against persisted budgets and policies *before* it happens, not only controlled Arc payments.

**Why it matters:**
- Inference and API costs (the bulk of agent spending) are observe-only today.
- per_transaction, daily and service policies exist as types but are never enforced.

**Reusable:**

| Piece | Source |
|---|---|
| Policy evaluation | `checkPolicies` / `checkPersistedPolicies` (`src/lib/budget-engine.ts`, `server/services/budget-persistence.ts`, currently unused) |
| Policy storage | `BudgetPolicyRepository` |
| Atomic budget guard | Reservation SQL pattern from `reserveSpendForUser` |

**Remaining:**
- [ ] Policy CRUD API (and later UI) per agent.
- [ ] Guarded pre-spend reservation for non-chain costs, used by the worker: reserve → perform → settle actual, mirroring the execution path without chain.
- [ ] Enforce per_transaction, daily, agent-lifetime and service policies at reservation time; fix `service` falling through in `checkPolicies`.
- [ ] Make `POST /budget/check` read persisted state (task, policies) instead of caller-supplied numbers; fix the SDK `budgetCheck`.
- [ ] Clearly keep observe mode for externally executed spend (by design, COSTRA cannot block external wallets).

**Dependencies:** Phase 2 (the worker is the controlled spender).

**Acceptance criteria:**
- A guarded task cannot exceed any applicable limit through COSTRA-controlled paths, under concurrency.
- Overruns from actual-vs-reserved differences are still recorded, not clamped.

**Testing:**
- Unit: policy evaluation.
- **PostgreSQL-tested:** concurrency (parallel reservations), daily-window boundaries.

**Database:** possibly a generic `spend_reservations` table, or reuse of the execution-request pattern. Decide during planning; avoid a duplicate system.

**Blockchain / real funds:** none / no.

**Definition of done:** policy enforcement is PG-tested under concurrency, and docs are updated.

---

## Phase 5 — Controlled live Arc Testnet validation

**Objective:** prove the real chain path end-to-end on Arc Testnet: submit → receipt → strict verification → settlement → reconciliation, with recorded evidence.

**Why it matters:**
- Today there is **no recorded live transaction** (Product Status §6.3).
- All chain behavior is verified with mocks or fakes.

**Reusable:** `tests/integration/arc-testnet-smoke.test.ts`, `docs/phase6-2-verification.md`, staging config validation, the Phase 2 worker (swap the simulated adapter for `ArcAdapter`).

**Remaining:**
- [ ] ⛔ Owner authorization, plus a dedicated, minimally funded Arc Testnet key in a secret-managed environment.
- [ ] Run the smoke test and record the tx hash, receipt status, fee and settlement result in `docs/phase6-2-verification.md`.
- [ ] Run one guarded worker task end-to-end on testnet and record the evidence.
- [ ] Deliberate failure cases on testnet, where safe: insufficient balance, wrong chain.
- [ ] Nonce strategy decided (Phase 1) before any concurrent live submission.

**Dependencies:** Phases 1, 2 and 4.

**Acceptance criteria:** at least one recorded **blockchain-tested** guarded payment whose persisted settlement matches the on-chain receipt exactly.

**Testing:** opt-in live tests only, run manually by the owner. Never in default CI.

**Database:** none.

**Blockchain / real funds:** Arc Testnet / **testnet funds only, owner-authorized.**

**Definition of done:** evidence is recorded in the repo, and the Product Status feature table is upgraded to **D** where earned.

---

## Phase 6 — User-controlled vault: design & threat model

**Objective:** decide *whether* and *how* COSTRA holds user funds. Produce a reviewed design before writing any contract.

**Why it matters:**
- This reverses the V1 "not a custody product" constraint.
- It moves funds from a server hot key to user-owned, bounded authority.
- Design errors here are irreversible on-chain.

**Reusable:**
- The canonical intent and `intent_hash` model (`execution-intent.ts`) maps naturally onto an EIP-712 struct.
- The durable attempts, settlement and recovery model.
- Wallet-signature identity (`wallet-auth.ts`).
- The Foundry scaffold (`contracts/`, `foundry.toml`, forge-std).

**Remaining (design deliverables in `docs/`):**
- [ ] ⛔ Product decision: user-controlled vault vs Circle wallets/policies vs both. The installed but unused `@circle-fin/*` packages suggest that Circle was being considered.
- [ ] Vault model: per-user vault vs shared vault with per-user balances; owner/withdraw rights; who can trigger payments (COSTRA executor) and under which bounds.
- [ ] Authorization model: EIP-712 typed data (domain, struct, nonce, deadline, max amount, payee/allowed destinations, task binding). No unlimited approvals.
- [ ] Threat model: compromised executor key, replay, front-running, griefing, reentrancy, pausing, upgradeability (prefer none or minimal).
- [ ] Decide the fate of the orphan `vault-owner-proof` test concept (owner-proof challenges).

**Dependencies:** Phase 5 (a proven live payment path) and an owner decision.

**Acceptance criteria:** a written, owner-approved design and threat model.

**Testing:** n/a (design).

**Database:** design only (vault identities, deposits, authorizations).

**Blockchain / real funds:** design only / no.

**Definition of done:** the design document is approved.

---

## Phase 7 — Vault contract: deposits & withdrawals

**Objective:** a user-owned Arc Testnet USDC vault where users can deposit, see their balance, and withdraw at any time.

**Why it matters:** this gives users control over the funds that agents spend.

**Reusable:** the Foundry scaffold; viem; wagmi (already configured for Arc Testnet with an injected connector); the Create2 deploy scripts.

**Remaining:**
- [ ] Solidity vault with deposit, withdraw (owner only), balance, and events.
- [ ] Foundry unit and fuzz tests; consider an external review before any value goes in.
- [ ] Testnet deployment via the existing deploy scripts; record the addresses in `AGENTS.md` § Deployed Contracts.
- [ ] Backend indexing of deposit/withdraw events (or on-demand reads), plus migrations for vault identities and balances.
- [ ] Live balance reads (replacing the simulated `getBalance`).

**Dependencies:** Phase 6.

**Acceptance criteria:** a user can deposit and withdraw on testnet, and COSTRA's displayed balance matches the chain.

**Testing:** Foundry (unit/fuzz), PG-tested indexing, **blockchain-tested** on testnet.

**Database:** new forward migrations (vault identities, deposits, withdrawals).

**Blockchain / real funds:** Arc Testnet deployment / testnet only.

**Definition of done:** contract tests pass, the testnet deployment is recorded, and deposit/withdraw is chain-verified.

---

## Phase 8 — EIP-712 bounded payment authorization

**Objective:** users sign bounded, expiring, task-scoped spending authorizations instead of approving every payment or granting unlimited allowances.

**Why it matters:** this is the "seamless but safe" UX promise: no wallet popup per payment, and no unlimited approvals.

**Reusable:** the canonical intent / `intent_hash`; idempotency; the attempts model.

**Remaining:**
- [ ] EIP-712 domain and struct (per the Phase 6 design) in both the contract and TypeScript.
- [ ] Contract verification of the signature, nonce, deadline, cap and destination constraints.
- [ ] Backend storage of authorizations (task-bound, cap, used amount, revocation).
- [ ] Revocation by the user, on-chain and/or off-chain per the design.

**Dependencies:** Phases 6 and 7.

**Acceptance criteria:**
- Payments beyond the signed cap, after the deadline, or to non-authorized destinations are rejected **on-chain**.
- Replay is impossible.

**Testing:** Foundry signature tests, unit tests for TypeScript typed-data encoding, a blockchain-tested happy path plus rejection paths.

**Database:** an authorizations table.

**Blockchain / real funds:** yes / testnet only.

**Definition of done:** the on-chain bound is enforced and tested, and the TypeScript and Solidity encodings match.

---

## Phase 9 — Vault-authorized payment execution

**Objective:** the guarded execution path pays from the user's vault under an EIP-712 authorization, instead of the server hot key.

**Why it matters:** this completes the trust model. COSTRA's executor can spend only what the user authorized, from the user's own funds.

**Reusable:** the entire Phase 1 pipeline. Only the adapter's submit/verify target changes (vault `pay` call and event instead of an ERC-20 `transfer` from the hot key).

**Remaining:**
- [ ] A vault-aware adapter method, plus receipt verification of the vault payment event (strict, as today).
- [ ] Extend the canonical intent with the vault and authorization references (versioned intent: `execution-intent-v2`).
- [ ] Reservation must respect both the task budget and the remaining authorization.
- [ ] Migrate or retire the hot-key path (keep it testnet-only, behind config, for operator testing).

**Dependencies:** Phases 1, 4, 7 and 8.

**Acceptance criteria:** the same safety properties as §5 of Product Status, now with vault funding. A PG-tested settlement and a blockchain-tested payment.

**Testing:** PG-tested settlement with fake verifiers, and a blockchain-tested testnet run.

**Database:** links from attempts to authorizations.

**Blockchain / real funds:** yes / testnet only.

**Definition of done:** a worker task paid from a user vault is recorded end-to-end with evidence.

---

## Phase 10 — User-facing wallet / vault experience

**Objective:** UI for connecting a wallet, depositing, viewing balance, signing and revoking authorizations, and withdrawing.

**Reusable:** wagmi config (`src/config.ts`), the `Access.tsx` wallet connect flow, TaskDetail.

**Remaining:**
- [ ] Wallet page: deposit, withdraw, balance, history.
- [ ] An authorization step in the task-approval flow (sign once per task/budget).
- [ ] Revocation UI.
- [ ] Clear testnet labeling everywhere.

**Dependencies:** Phases 7–9.

**Acceptance criteria:** browser-tested deposit → authorize → agent pays → withdraw remainder.

**Testing:** browser E2E on testnet (manual, owner-run).

**Database / blockchain / real funds:** none new / yes / testnet only.

**Definition of done:** the browser-tested journey is recorded.

---

## Phase 11 — Analytics & settings completion

**Objective:** make Analytics and Settings real.

**Reusable:** `GET /spending`, the reconciliations table, Recharts components already laid out.

**Remaining:**
- [ ] Planned-vs-actual and cost-by-type charts from reconciliation and event data (currently hard-coded empty arrays).
- [ ] Accuracy trend as a real time series; variance computed from reconciliations.
- [ ] Spending: by-agent breakdown; fix average-daily for the selected range.
- [ ] Settings persistence API (notifications, default limits, safety buffer, default spending mode). Each setting must be actually enforced, or removed.
- [ ] API-key management UI (the API already exists).

**Dependencies:** Phase 3; enforced settings depend on Phase 4.

**Acceptance criteria:** no UI control is a silent no-op, and every chart is backed by data.

**Testing:** contract tests, PG-tested aggregation queries, browser check.

**Database:** a `user_settings` table.

**Blockchain / real funds:** none / no.

**Definition of done:** the acceptance criteria are met.

---

## Phase 12 — Developer tooling

**Objective:** a usable SDK and accurate developer documentation.

**Reusable:** `sdk/index.ts`, `tsconfig.sdk.json`, the Developer page.

**Remaining:**
- [ ] Package the SDK (`sdk/package.json`, build, versioning). Publishing is an owner decision.
- [ ] Fix `budgetCheck`; add task-result, execution-track and policy methods.
- [ ] Developer page: real base URL, real endpoints, string monetary values; remove the fictional package.
- [ ] API-key scopes (for example read-only, execute, admin).
- [ ] Optional: webhooks for budget events (HMAC-signed).

**Dependencies:** API stabilized by Phases 2–4.

**Acceptance criteria:** an external developer can follow the docs and run a task through the SDK against a local server.

**Testing:** SDK contract tests against the API, and an example script.

**Database:** key scopes column.

**Blockchain / real funds:** none / no.

**Definition of done:** the SDK is packaged and the docs are verified by running the example.

---

## Phase 13 — Production readiness

**Objective:** make COSTRA safe to operate for real users.

**Remaining:**
- [ ] Secret manager for execution keys; key rotation.
- [ ] External metrics, alerts and dashboards (logs exist; no exporter).
- [ ] Automated backups and a tested restore (procedure documented in `docs/database-operations.md`, not automated).
- [ ] Organisation/tenancy model, if required.
- [ ] Security review / audit, including the vault contracts.
- [ ] Load and concurrency testing.
- [ ] ⛔ Mainnet decision. Out of scope until explicitly approved; requires a new adapter and an audit.

**Dependencies:** all phases in scope for launch.

**Acceptance criteria:** a documented go-live checklist, signed off by the owner.

**Real funds:** **only after an explicit owner decision.**

---

## Explicitly out of scope (unless the owner decides otherwise)

- Multi-chain support, Arc mainnet, tokens or a DAO, trading.
- A second execution pipeline, state machine, or budget system parallel to the existing ones.
- Speculative infrastructure (message queues, microservices) before the PostgreSQL-backed worker is shown to be insufficient.
