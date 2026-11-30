# COSTRA — Product Status

> **Purpose.** This is the single source of truth for *what COSTRA is* and *what actually works today*.
> It separates code that exists from behavior that has been verified.
>
> **Last reconciled:** 2026-11-30, against branch `phase2-core-task-loop` (all earlier uncommitted work is now committed; see §2.1).
> **Method:** I read the source, migrations, tests, existing docs and git history. The unit suite was later run with `bun --no-env-file test`. PostgreSQL suites were **not** run locally (no disposable database was available in this session).
> **Phase 2 update (2026-11-30):** guarded tasks, lifecycle wiring and a deterministic local worker were added (§3.8, §3.13). They are unit-tested; the PostgreSQL scenarios are written but not yet run.
>
> Companion documents: [`COSTRA_PROGRESS.md`](COSTRA_PROGRESS.md) (start here) · [`COSTRA_MASTER_ROADMAP.md`](COSTRA_MASTER_ROADMAP.md) (plan).

---

## 1. Product identity

### 1.1 What COSTRA is

COSTRA is an AI-agent spending and execution platform. A user selects an agent, describes a task, sets a budget and approves it. The agent then performs the work while COSTRA controls and records the economics of that work.

Core loop: **PLAN → BUDGET → EXECUTE → TRACK → RECONCILE**

### 1.2 The problem

Autonomous agents call paid APIs, run inference, send blockchain payments and retry failures, often all inside one task. Without a dedicated layer there is no standard way to:

- predict what a task will cost;
- enforce limits across different kinds of cost;
- see spending as it happens;
- reconcile what was planned against what was actually spent.

### 1.3 Intended users

| User | Need |
|---|---|
| Agent operator / end user | Pick an agent, approve a task and budget, see the result and what it cost |
| Agent developer | SDK/API to instrument agents with cost tracking and controlled payments |
| Platform / finance team | Spending limits, an audit trail, planned-vs-actual analytics |

### 1.4 Core product promise

An agent can do paid work on a user's behalf, but never spends beyond what the user approved. Every cost is recorded and reconciled against the plan.

### 1.5 Two scopes: V1 and the long-term vision

These must not be confused.

**Original V1 scope.** Defined in [`docs/product-spec.md`](product-spec.md) and [`docs/roadmap.md`](roadmap.md). It covers:
- task-level cost planning, a spending-control layer (observe/guarded) and an auditable event history;
- Arc-first USDC.

V1 explicitly states that COSTRA is **not** a custody or payments product.

**Long-term vision** (from the 2026-11 project handoff), on top of V1:
- a real agent runtime that performs approved work;
- a **user-controlled Arc USDC vault** with deposits and withdrawals;
- **EIP-712 bounded payment authorization** (no unlimited token approvals);
- budget enforcement across all controlled agent/API spending;
- a seamless UX in which users do not sign every payment.

The vault and EIP-712 parts of the vision **change V1's "not a custody product" constraint**. They need a deliberate design decision (see roadmap Phase 6) and must not be assumed to exist.

---

## 2. Current product reality (summary)

**In one paragraph:**
- COSTRA today is a cost-planning and spend-recording web app with PostgreSQL persistence and several browser login methods.
- It also has a narrow, configuration-gated, server-hot-key Arc Testnet USDC payment path with strong safety engineering: reservation, durable submission attempts, strict receipt verification, atomic settlement and overrun blocking.
- That guarded path is **not reachable through the normal product**, because tasks are always created in `observe` mode.
- There is **no agent runtime** for signed-in users.
- The only "agent" is an **unauthenticated public demo** (and an equivalent CLI script). Both call Groq and send a live testnet USDC payment **without** going through the guarded path.
- There is no vault, no EIP-712 authorization and no background worker.

| Area | Reality |
|---|---|
| Planning | Works. Plans are persisted, but line items come from a **hard-coded simulated estimator** |
| Tasks | Created from approved plans, as **observe or guarded** (Phase 2). Lifecycle is wired: approve → budgeted → executing → tracked → reconciled |
| Agent work | **Deterministic local worker** (`bun run worker:local`) runs approved guarded tasks with an offline scripted agent and the **simulated** chain adapter. No real LLM agent for signed-in users yet. Public demo + CLI script unchanged |
| Spending tracking | Works (events increase `current_spend`). Observe-mode events are not budget-checked. The worker blocks a guarded task whose recorded spend exceeds its budget |
| Guarded execution | Reachable through guarded tasks (API, UI form, worker). Heavily unit-tested; settlement PostgreSQL-verified; worker loop PG test written, not yet run |
| Live blockchain | Code exists. **No recorded, verifiable live Arc Testnet transaction** in the repo (see §7.3) |
| Vault / EIP-712 | **Absent** (one orphan test references a non-existent module) |
| Settings | Theme only. Every other control is a non-persisted no-op |
| Analytics | Partially live. Two charts hard-wired empty, reconciliation history a placeholder |

### 2.1 Repository state (resolved 2026-11-30)

The work described below was committed on branch `phase2-core-task-loop` (commit `42a2ef7`), not yet merged to `main`. Two files were deliberately left untracked:
- `costra-constraint-inspection.tmp.mjs`, a scratch script;
- `tests/integration/vault-owner-proof-concurrency.test.ts`, the orphan test (it fails at import).

Original note: a large share of the most important recent work was **uncommitted** on `main`. That includes:
- Phase 6.10 durable submission attempts;
- execution intent;
- receipt-verified settlement;
- the email, Google, wallet and Circle auth services;
- migrations 0013–0017;
- several new tests.

Untracked files include `server/services/execution-intent.ts`, `server/repositories/execution-submission-attempts.ts`, `db/migrations/0013`–`0017`, `tests/integration/arc-settlement-postgres.test.ts`, `tests/step6_10_*.test.ts` and others. `server/services/arc-execution.ts` has about 440 changed lines. If this work is lost, the main execution-safety milestone is lost with it. Committing it is a decision for the owner and is listed as a Phase 0 item.

---

## 3. Architecture

### 3.1 Stack

| Layer | Technology | Location |
|---|---|---|
| Frontend | Vite + React 18 + TypeScript, react-router 7, Tailwind, Recharts, Framer Motion, wagmi (injected connector only) | `src/` |
| Backend | Express 5 REST API (run via `tsx`/Bun) | `server/` |
| Database | PostgreSQL 15+/16, raw `pg`, 17 forward-only SQL migrations | `db/migrations/`, `server/db/` |
| SDK | `Costra` class (source only, **not packaged**) | `sdk/index.ts` |
| Chain | viem against Arc Testnet (chain id `5042002`, USDC is gas) | `src/lib/arc-adapter.ts` |
| LLM | `groq-sdk`, model `openai/gpt-oss-120b`, used **only** by the public demo + demo script | `server/services/public-demo-agent.ts`, `scripts/demo-agent.ts` |
| Contracts | Foundry scaffold: Create2 factory scripts only. **No COSTRA contracts** | `contracts/script/` |
| CI | GitHub Actions: typechecks, lint, fresh + idempotent migrations on PG16, `bun test` | `.github/workflows/ci.yml` |

### 3.2 Frontend (routes in `src/App.tsx`)

**Public routes:**
- `/` → `Landing`
- `/login` → `Access`: email magic link, Google, wallet signature
- `/signup` → redirects to `/login`
- `/demo` → `PublicTask` (unauthenticated agent demo)

**Authenticated routes:**
- The auth gate is `GET /auth/me` in `src/lib/auth.tsx`.
- Each page is mounted both at `/x` and `/dashboard/x`:
  - Dashboard, Plans, PlanNew, PlanDetail
  - Tasks, TaskDetail
  - Agents, AgentDetail
  - Spending, Analytics, Developer, Settings

**How data flows:**
- All authenticated pages read live data through `costraApi` (`src/lib/api-client.ts`).
- `src/lib/demo-data.ts` is imported **only by tests**.
- The API base URL is `VITE_API_BASE_URL`. Without it, the client uses `/api/v1` on localhost and `https://costra-api.onrender.com/api/v1` elsewhere.

**Dead or unused frontend code:**
- `src/pages/Signup.tsx` and `src/pages/CircleAuth.tsx` are not routed. CircleAuth also asks users to paste tokens by hand.
- `src/components/layout/AppShell.tsx` is unused.
- `src/lib/arc-adapter.ts` is not used by any page.
- `connectkit` and 7 `@circle-fin/*` packages are installed but never imported in `src/`.

### 3.3 Backend API (`server/app.ts`, `server/routes/*`)

**Public routes:**
- `GET /health`, `GET /ready`
- `/api/v1/auth/*`:
  - Google: `/google/start`, `/google/callback`
  - Email: `/email/request`, `/email/verify`
  - Wallet: `/wallet/nonce`, `/wallet/verify`
  - Circle: `/circle/otp`, `/circle/signup`, `/circle/login`
  - Password: `/login`
- `/api/v1/public/tasks` (POST, GET `:id`). **Unauthenticated, and triggers live agent work and a payment** (§7.2).

**Authenticated routes** (API key *or* browser session; CSRF applies to session mutations):

| Resource | Routes |
|---|---|
| Plans | `GET/POST /plans`, `GET /plans/:id`, `PATCH /plans/:id` (approve only), `GET /plans/:id/reconciliation` |
| Tasks | `GET/POST /tasks`, `GET /tasks/:id`, `POST /tasks/:id/events`, `PATCH /tasks/:id/result`, `POST /tasks/:id/reconcile`, `GET /tasks/:id/transactions` |
| Agents | `GET/POST /agents`, `GET /agents/:id` |
| Spending | `GET /spending` |
| Budget | `POST /budget/check` (stateless: the caller supplies current/limit) |
| Executions | `POST /executions`, `GET /executions/:id`, `GET /executions/:id/transaction`, `POST /executions/:id/track` |
| API keys | `GET/POST /api-keys`, `POST /api-keys/:id/revoke`, `POST /api-keys/:id/rotate` |

**Operational behavior:**
- Rate limiting is 120 requests/min per IP and per principal. It is backed by PostgreSQL in staging/production and held in memory in dev/test.
- Every response carries a request ID.
- Errors use a structured envelope.
- Logs are JSON with redaction.

### 3.4 Database (`db/migrations/0001`–`0017`)

| Migration | Adds |
|---|---|
| 0001 | baseline: users, api_keys, agents, budget_policies, cost_plans, cost_items, tasks, execution_events, transactions, reconciliations |
| 0002–0004 | domain constraints, ownership indexes, idempotency constraints |
| 0005 | task lifecycle: planned, budgeted, executing, tracked, reconciled, failed, blocked |
| 0006 | transactions + reconciliation |
| 0007 | `tasks.reserved_spend`, `execution_requests` (guarded, arc-testnet, USDC only) |
| 0008 | rate-limit buckets |
| 0009–0010 | browser sessions, session CSRF tokens |
| 0011 | agent wallet address |
| 0012 | `tasks.result` |
| 0013–0016 *(uncommitted)* | Circle identity, wallet sessions/nonces, email auth tokens, Google auth |
| 0017 *(uncommitted)* | `execution_submission_attempts` |

`execution_submission_attempts` holds the durable intent and submission record:
- `intent_hash` (unique), `tx_hash` (unique), and a nonce unique per sender;
- the status set prepared, broadcast_unknown, submitted, pending, confirmed, reverted, failed, manual_review.

Every amount is `NUMERIC(18,6)`. `amount_base_units` is `NUMERIC(78,0)`.

### 3.5 Authentication

| Method | State | Evidence |
|---|---|---|
| API key (Bearer, SHA-256 at rest; create/list/revoke/rotate) | Implemented, tested | `server/auth/*`, `server/routes/api-keys.ts`, `tests/step6_3.test.ts` |
| Browser session (HttpOnly cookie, 8h, CSRF header) | Implemented, tested | `server/auth/browser-session.ts`, `server/middleware/csrf.ts`, `tests/step6_11_2.test.ts` |
| Email magic link (Resend) | Implemented, wired in `/login` | `server/services/email-auth.ts`, `src/pages/Access.tsx` |
| Google OAuth/OIDC | Implemented when configured; foundation tests | `server/services/google-auth.ts`, `tests/step6_11_4.test.ts` |
| Wallet signature (EIP-191 nonce, *not* EIP-4361/SIWE) | Implemented, wired in `/login` | `server/services/wallet-auth.ts` |
| Circle user-controlled wallet identity | Backend implemented; **frontend page unrouted** | `server/services/circle-auth.ts`, `src/pages/CircleAuth.tsx` |
| Password | Backend + client exist; **no UI** | `POST /auth/login`, `costraApi.login` |

Notes:
- No API-key scopes exist. An API-key holder can manage API keys.
- Organisation-level tenancy is not implemented.

### 3.6 Agent management

- Agents can be **created only via the API** (`POST /agents`), or automatically as a default agent on Circle or wallet sign-in.
- The UI is read-only.
- The AgentDetail page has placeholders: "Active Tasks" shows "—", and the Health and Spending Policies sections are marked unavailable.

### 3.7 Planning

**Cost estimator:**
- `src/lib/cost-engine.ts` uses hard-coded providers and prices with a regex heuristic. The UI labels it "Simulated estimation".
- It is used by `/plans/new`, which sends the resulting items to `POST /plans`.

**Exact-money plan persistence** (`server/services/phase3-plan-persistence.ts`, `src/lib/money.ts`) is solid and tested.

**Policies at plan creation:**
- `per_task` and `agent` budget policies are checked at plan creation, for itemized plans only.
- **No API creates policies.**

**Plan status:** draft → approved, via `PATCH /plans/:id` from the PlanDetail page.

### 3.8 Tasks

**Creation:**
- `POST /tasks` creates a task, typically from an approved plan via the PlanDetail page.
- `spendingMode` is accepted as `observe` (default, backward-compatible) or `guarded`. A guarded task requires a `planId`.
- PlanDetail offers the choice and defaults to guarded.

**Lifecycle** (`transitionTask` in `server/services/task-lifecycle.ts`; planned→budgeted→executing→tracked→reconciled, plus →failed or →blocked from any non-final state). The wiring is:

| Transition | Triggered by |
|---|---|
| planned→budgeted | `POST /tasks/:id/approve`: guarded task, linked plan approved, owner only (TaskDetail button) |
| budgeted→executing | Local worker claims the task (conditional update; one worker wins) |
| executing→tracked | Worker, after the agent finishes and the result is written |
| tracked→reconciled | Worker, after `persistReconciliation`; `POST /tasks/:id/reconcile` also advances a tracked task |
| →blocked | Settlement overrun (existing); worker when recorded spend exceeds the budget or a payment reservation does not fit |
| →failed | Worker on a reverted payment or an agent error |

- Posting `TASK_*` events through `POST /tasks/:id/events` still **does not** change `lifecycle_status`. Those events remain plain observations.
- A guarded task in a final state (blocked, failed, reconciled) rejects new cost-bearing events (`server/services/task-events.ts`, row-locked).
- `POST /tasks/:id/reconcile` refuses guarded tasks that are budgeted or executing.

**Other task operations:**
- Results: `PATCH /tasks/:id/result` stores text in `tasks.result`, shown in the task payload. The authenticated UI never sets it.
- Reconcile: `POST /tasks/:id/reconcile` exists. The UI shows the reconciliation but never triggers it.

### 3.9 Spending and accounting

- `POST /tasks/:id/events` appends an idempotent event and adds `cost` to `current_spend` (`server/services/task-events.ts`). It performs **no budget check**: this is observe mode.
- The Money primitive (`src/lib/money.ts`) does exact 6-decimal USDC arithmetic. There are no floats on authoritative paths.
- `GET /spending` feeds the Spending, Dashboard and Analytics pages.

### 3.10 Execution: the controlled Arc Testnet path

The code is `server/services/arc-execution.ts`, `server/services/execution-intent.ts` and `server/repositories/execution-submission-attempts.ts`.

`POST /executions` (guarded only):
1. **Idempotency.** A replay with the same key returns the existing execution and transaction, or repairs the execution↔transaction link. A changed payload under the same key → `409`. An unknown prior outcome → fail closed, with manual recovery required.
2. **Atomic reservation.** In a single SQL `UPDATE … WHERE current_spend + reserved_spend + amount <= budget AND spending_mode='guarded' AND lifecycle_status IN (non-final)`, it reserves `amount + fee reserve (0.006)`. In the same DB transaction it creates the `execution_request` (approved) and the `execution_submission_attempt` (prepared, canonical `intent_hash`).
3. **Submission.** `ArcAdapter.submitUsdcTransfer`: ERC-20 `transfer` signed by the server's `ARC_TESTNET_EXECUTION_PRIVATE_KEY`, after checking the chain ID and USDC bytecode.
4. **On a thrown error:** attempt → `broadcast_unknown`. The **reservation is kept** and there is **no automatic resubmission**.
5. **On success:** transaction (pending) + attempt (submitted, tx hash) + execution (submitted) are written in one DB transaction. If that persistence fails, the API reports "manual recovery required".

`POST /executions/:id/track` (on demand; there is no background monitor):
1. Rebuilds the canonical intent from persisted rows and checks it against the stored `intent_hash` and attempt fields.
2. `verifyUsdcTransferReceipt` decodes the receipt's Transfer log strictly: token, sender, destination and exact base-unit amount.
3. Settlement is one DB transaction that locks the execution, attempt and transaction rows. It re-checks identity, association and exact amounts, then:
   - **success:** releases the reservation and adds the **actual** cost (amount + real fee) to `current_spend`, **with no clamping to the budget**;
   - **revert:** releases the reservation.
4. If the actual spend exceeds the budget, the task becomes `blocked` and an idempotent `SPEND_BLOCKED` event records the overrun.
5. Re-tracking a settled execution returns the settled state (idempotent).

### 3.11 Arc integration (`src/lib/arc-adapter.ts`)

- **Registered:** only `ArcAdapter` for `arc-testnet`. **There is no `ArcMainnetAdapter`**, despite what `AGENTS.md` claims, and `tests/step8.test.ts` asserts that mainnet is absent.
- **Live (viem)**, when configured:
  - `submitUsdcTransfer`
  - `verifyUsdcTransferReceipt`
  - `getReceipt` (unused)
- **Simulated:**
  - `estimateTransactionCost` (fixed 0.006)
  - `getTransaction` (null)
  - `getBalance` (always 0)
  - `trackTransaction` (log only)

### 3.12 SDK (`sdk/index.ts`)

**Methods:** `plan`, `planExact`, `track(taskId).event`/`.budgetCheck`, `reconcile`, `execute`, `getExecution`, `getTaskTransactions`, `getPlanReconciliation`.

**Gaps:**
- It is **not packaged**: there is no `sdk/package.json`, and `@costra/sdk` is a name only.
- **`budgetCheck` is broken.** It sends `current: 0, limit: 0`, so any non-zero spend is denied.
- There are no methods for task results or execution tracking.

### 3.13 Workers

**Local task worker (Phase 2).** It is made of three parts:
- `server/workers/task-worker.ts`: the worker loop;
- `server/agents/` (`AgentRunner` contract, `DeterministicAgent`): the agent;
- `server/services/simulated-arc-adapter.ts`: the simulated chain adapter.

It is run with `bun run worker:local` (`scripts/task-worker.ts`).

**How it works:**
- It scans budgeted guarded tasks, plus executing or tracked tasks idle for more than 5 minutes, which it resumes.
- It claims a task through the lifecycle's conditional update.
- It runs the agent through an `AgentContext`:
  - `recordCost` → `recordTaskEvent`;
  - `pay` → `executeArcUsdcTransfer` then `trackArcUsdcTransaction`.
- It appends a `SERVICE_PAYMENT` event carrying the settled cost (without incrementing spend again), writes the result, reconciles and finishes.

**Safety:**
- Every step uses the idempotency key `worker:<taskId>:<step>`.
- An ambiguous submission or a pending receipt **pauses** the task: the reservation stays held, nothing is resubmitted and the lifecycle is unchanged.
- A reverted payment → failed. An overrun → blocked.

**Simulated adapter:**
- It never signs or broadcasts, and refuses to construct when `COSTRA_ENV` is staging or production.
- Its transactions are persisted with `execution_mode='simulated'`.
- The worker script cannot construct the live `ArcAdapter`.

**Limits:**
- Single-worker resume is assumed: two workers resuming the *same* stale task are safe thanks to idempotency, but wasteful.
- Paused tasks are retried every stale interval; they need operator recovery (roadmap Phase 1) to finish.
- Non-chain costs are observed, not pre-reserved (roadmap Phase 4).

**Still absent:** queue/cron infrastructure, a background receipt monitor for UI-submitted executions, and a real LLM agent behind `AgentRunner`.
`reconcileConfirmedTransaction` and the migration-0017 recoverable index remain unused.

Some related pieces exist but are never invoked:
- `reconcileConfirmedTransaction` (`server/services/reconciliation.ts`);
- the "recoverable attempts" index from migration 0017.

### 3.14 Wallet and vault

**Wallets:**
- All payments are signed by **one server-held hot key** (Arc Testnet only).
- User and agent `wallet_address` values are stored for identity but **never used for payments**.
- Circle wallets are used **for identity only**. Developer-controlled wallets appear only in deploy scripts.

**Vault:**
- There is **no vault contract, repository, migration, route or UI**, and no EIP-712, `permit` or allowance logic.
- `tests/integration/vault-owner-proof-concurrency.test.ts` is **orphaned**. It imports `server/repositories/vault-owner-proofs`, which does not exist, and expects tables (`vault_owner_proof_challenges`, `vault_identities`) that no migration creates.

---

## 4. Feature inventory

**Status codes**

| Code | Meaning |
|---|---|
| **G** | Planned or missing |
| **F** | Partial |
| **A** | Implemented and connected |
| **B** | Implemented and tested (unit/service/contract tests) |
| **C** | Verified against real PostgreSQL |
| **D** | Verified against a real blockchain |
| **E** | User-facing and functional in the UI |

**Verification wording**
- "CI-PG" means the test is in the default `bun test` set and runs against CI's PostgreSQL 16. A passing CI run was not checked during this reconciliation.
- "Opt-in PG" means the test requires explicit env flags and a disposable DB.

| Feature | Current state | Evidence | Verification | Remaining work |
|---|---|---|---|---|
| Exact money (6-dp USDC) | B, C | `src/lib/money.ts`; `tests/step3_1`, `step6_11_3` | Unit; NUMERIC at DB | — |
| SQL migrations runner (forward-only, transactional, baseline) | B, C | `server/db/migrations.ts`, `scripts/db-migrate.ts`; `tests/step2_1` | CI runs fresh + idempotent migrate on PG16 | — |
| Ownership-scoped repositories | B, C | `server/repositories/*`; `tests/step2_2`, `step2_3`, `step7` | Unit + CI-PG (`phase2-postgres`) | — |
| API-key auth + lifecycle | B, C | `server/auth/*`, `routes/api-keys.ts`; `tests/step5`, `step6`, `step6_3` | Unit + PG-backed store tests | Key scopes; management UI |
| Browser session + CSRF | B, E | `server/auth/browser-session.ts`, `middleware/csrf.ts`; `tests/step6_11_2` | Unit | Browser E2E test |
| Email magic-link login | A, E | `services/email-auth.ts`, `pages/Access.tsx` | No dedicated test found | Tests; deliverability check |
| Google login | B (foundation), E when configured | `services/google-auth.ts`; `tests/step6_11_4` | Unit | Configured end-to-end check |
| Wallet-signature login | A, E | `services/wallet-auth.ts`, `Access.tsx` | Not verified | Tests; consider EIP-4361 |
| Circle identity login | F | `services/circle-auth.ts`; `CircleAuth.tsx` unrouted | — | Decide: finish with the Circle SDK, or remove |
| Agent listing / detail | A, E (read-only) | `routes/agents.ts`, `pages/Agents.tsx`, `AgentDetail.tsx` | Unit routes | Create/edit UI, health, policies, active-task counts |
| Agent creation | A (API only) | `POST /agents` | Unit | UI |
| Cost estimation | F (simulated heuristic) | `src/lib/cost-engine.ts`, `estimation-engine.ts`; `tests/step3_2` | Unit | Real provider pricing, history-based estimates |
| Exact plan persistence | B, C, E | `services/phase3-plan-persistence.ts`; `tests/step2_4`, `phase3-postgres`, `phase3-api` | CI-PG | — |
| Plan approval | A, E | `PATCH /plans/:id`; `PlanDetail.tsx` | Unit routes | Budget approval as a distinct step |
| Budget policies (per_task, agent) at plan time | B | `phase3-plan-persistence.ts:60-70`, `budget-persistence.ts` | Unit | Policy CRUD API/UI |
| Budget policies (per_transaction, daily, service) | G (defined, never enforced) | `src/lib/budget-engine.ts` | — | Enforce at spend time |
| Stateless budget check | A | `POST /budget/check` | Unit | Should read persisted state |
| Task creation from plan (observe / guarded) | B, C (observe), E | `POST /tasks`; `PlanDetail.tsx` mode selector; `tests/task-loop.test.ts` | Unit; guarded API path in `integration/task-loop-postgres` (**written, not yet run**) | Run PG suite |
| Task budget approval | A, E | `POST /tasks/:id/approve`; TaskDetail button | PG test written, not run | Run PG suite |
| Task lifecycle state machine | A (wired via approve/worker/reconcile), B | `services/task-lifecycle.ts`, `workers/task-worker.ts`; `tests/step2_5` | Unit + CI-PG (machine); wiring PG test not yet run | Run PG suite; cancel/stop (Phase 3) |
| Deterministic local agent worker | B | `server/workers/task-worker.ts`, `server/agents/*`, `scripts/task-worker.ts`; `tests/task-loop.test.ts` | Unit; 9 PG scenarios written (happy, idempotent re-run, concurrency, 3 block paths, ambiguous, reverted, pending→resume), **not yet run** | Run PG suite; real LLM agent behind `AgentRunner` |
| Simulated Arc adapter | B | `server/services/simulated-arc-adapter.ts` | Unit | — |
| Spend event recording (observe) | B, C | `services/task-events.ts`; `tests/step2_7`, `phase2-postgres` | CI-PG | — |
| Budget enforcement on spend events | G | `task-events.ts` (no check) | — | Phase 4 |
| Task results | A, E (display) | `PATCH /tasks/:id/result`; migration 0012; produced by the worker; shown on TaskDetail | PG test written, not run | — |
| Reconciliation | B, C (API), F (UI) | `services/reconciliation.ts`; `tests/step2_6`, `step4_4`, `phase4-reconciliation-postgres` | CI-PG | UI trigger; history; auto-reconcile |
| Guarded execution: reservation + idempotency | B, C | `arc-execution.ts`, `tasks.ts:173`; `tests/step4_3`, `step4_6`, `phase4-guarded-postgres` | CI-PG | Reachability (guarded tasks) |
| Canonical execution intent hash | B | `services/execution-intent.ts`; `tests/step6_10_3` | Unit | — |
| Durable submission attempts | B, C *(opt-in, run not evidenced)* | `repositories/execution-submission-attempts.ts`, migration 0017; `tests/step6_10_3`, `integration/execution-submission-attempts-postgres` | Unit; opt-in PG test exists, no run record found | Record an opt-in PG run |
| Ambiguous submission safety | B | `arc-execution.ts:147-170`; `tests/step6_10_2` | Unit | Operator recovery tooling |
| Strict receipt verification | B | `arc-adapter.ts:414-456`; `tests/step4_3_1` | Unit (mocked RPC) | Live verification |
| Receipt-verified atomic settlement | B, C | `arc-execution.ts:207-386`; `tests/step6_10_4`, `integration/arc-settlement-postgres` | Opt-in PG run passed, developer-reported (§6.2) | Reverted / overrun / concurrency PG scenarios |
| Overrun → `blocked` + SPEND_BLOCKED | B | `arc-execution.ts:327-367` | Unit | PG scenario; enforcement on non-execution paths |
| Controlled UI execution form | A, E (guarded tasks; needs live Arc config) | `TaskDetail.tsx`; persisted executions listed via `GET /tasks/:id/executions`, so tracking survives reload | — | Live validation (Phase 5) |
| Live Arc Testnet payment | F, **D not evidenced** | `arc-adapter.ts:373`; `integration/arc-testnet-smoke` (opt-in); `docs/phase6-2-verification.md` = blocked | No tx hash or run record in repo | Phase 5 |
| Public demo agent (Groq + live payment) | A, E (unauthenticated) | `routes/public-demo.ts`, `services/public-demo-agent.ts`, `pages/PublicTask.tsx` | — | **Security review** (§7.2) |
| CLI demo agent | A | `scripts/demo-agent.ts` | — | Same bypass issues |
| Real (LLM) agent runtime for signed-in users | G | `AgentRunner` seam exists | — | Plug a real agent into the worker after Phase 4 enforcement |
| Background receipt/recovery worker | F (worker resumes its own paused tasks; no operator recovery) | `workers/task-worker.ts` | — | Phase 1 recovery tooling |
| Spending page | A, E | `pages/Spending.tsx` | — | By-agent breakdown; correct average |
| Analytics | F | `pages/Analytics.tsx` (empty charts) | `tests/step5_5` (contract) | Phase 11 |
| Settings | F (theme only) | `pages/Settings.tsx`, `hooks/useTheme.ts` | — | Phase 11 |
| Developer page | F (partly inaccurate) | `pages/Developer.tsx` | — | Phase 12 |
| SDK | F (source only; `budgetCheck` bug) | `sdk/index.ts` | Typecheck | Phase 12 |
| Rate limiting (distributed) | B | `middleware/rateLimit.ts`; `tests/step6_5` | Unit | — |
| Observability (logs, request IDs) | B | `server/observability.ts`; `tests/step3`, `step6_6` | Unit | External metrics/alerts |
| Staging config validation | B | `server/runtime-config.ts`; `tests/step6_1` | Unit | — |
| Staging E2E journey | B (opt-in) | `integration/phase6-9-staging` | Opt-in; run not evidenced | — |
| Chain adapter registry | A (testnet only) | `arc-adapter.ts:459` | `tests/step8` | — |
| User-controlled vault | G | — (orphan test only) | — | Phases 6–10 |
| Deposits / withdrawals | G | — | — | Phase 7 |
| EIP-712 payment authorization | G | — | — | Phase 8 |
| Smart contracts | G | `contracts/script/Create2*` only | — | Phases 6–9 |

---

## 5. Established implementation decisions (must be preserved)

The code and tests support each of the following. Do not regress them.

1. **Ambiguous submissions never release reservations automatically.** A thrown submission error marks the attempt `broadcast_unknown` and keeps the reservation (`arc-execution.ts:147-170`; `tests/step6_10_2.test.ts`).
2. **No automatic resubmission after an unknown outcome.** A replay with the same idempotency key fails closed when there is no tx hash, and requires manual recovery (`arc-execution.ts:108-112`).
3. **Actual spend is never clamped to the budget.** Settlement adds the real `amount + fee` (`settleReservedSpendForUser` has no budget clause, `tasks.ts:204`). An overrun is recorded, not hidden.
4. **Overruns are recorded explicitly.** The task becomes `blocked`, and an idempotent `SPEND_BLOCKED` event (key `spend-blocked:<taskId>`) records the exact overrun amount.
5. **Blocked tasks cannot reserve or spend through the controlled path.** `reserveSpendForUser` requires a non-final lifecycle status. *(Gap: this does not yet cover observe events, results or reconciliation.)*
6. **Settlement is atomic and idempotent.** It runs in one DB transaction with row locks on the execution, attempt and transaction. A re-track of a settled row returns the settled state.
7. **Settlement re-derives the canonical intent from persisted rows** and checks the intent hash, ownership/association, network, currency, and exact base-unit amounts before writing.
8. **Receipt verification is strict.** The verifier decodes the Transfer log and matches token, sender, destination and exact amount. A bare receipt `status` is not enough.
9. **Durable attempt before broadcast.** The attempt row (with intent hash) is committed in the same transaction as the reservation, *before* the network call.
10. **Exact money everywhere.** Authoritative amounts are decimal strings / `NUMERIC(18,6)`. Base units are `bigint`/`NUMERIC(78,0)`.
11. **Arc Testnet only.** Chain id `5042002` is enforced in config, at the signing boundary, and as a DB `CHECK`. No mainnet adapter is registered.
12. **Secrets never reach the frontend.** No secrets go in `VITE_*` variables. Keys are not logged or returned.
13. **Forward-only migrations.** Never edit an applied migration.
14. **Fail closed.** If the DB or rate-limit store is unavailable, the request is rejected rather than bypassed.

---

## 6. Verification evidence

### 6.1 Automated tests (static inventory; not run during this reconciliation)

**Unit and contract tests:**
- 40 files under `tests/step*.test.ts`, about 218 test cases.
- Coverage includes money, estimation, budget planning, repositories, ownership, lifecycle, auth, API contracts, execution, intent, attempts, receipt verification, settlement associations, rate limiting and observability.

**PostgreSQL integration tests:** 10 files under `tests/integration/`.
- Runs whenever `DATABASE_URL` is set (and in CI): `phase2-postgres`, `phase3-postgres`, `phase3-api`, `phase4-guarded-postgres`, `phase4-reconciliation-postgres`.
- Opt-in, each behind its own flag and safety harness:
  - `arc-settlement-postgres` (`RUN_ARC_SETTLEMENT_POSTGRES_TEST`)
  - `execution-submission-attempts-postgres` (`RUN_EXECUTION_ATTEMPTS_POSTGRES_TEST`)
  - `phase6-9-staging` (`RUN_STAGING_E2E`)
  - `arc-testnet-smoke` (`RUN_ARC_TESTNET_SMOKE`, **live chain**)
  - `vault-owner-proof-concurrency` (**orphan; will fail to import**)

### 6.2 Milestone: receipt-verified settlement against real PostgreSQL

The test is `tests/integration/arc-settlement-postgres.test.ts`.

Developer-reported run (from the project handoff; no log is committed to the repo):
- disposable PostgreSQL database `costra_settlement_test_*` on loopback, with migrations **0001–0017** applied;
- **25 tests passed, 0 failed, 97 assertions.**

I checked the reported result against the test file. It is consistent:
- The file declares exactly 25 tests: the opt-in check, the real-DB scenario, and 23 harness/normalization tests.
- The real-DB scenario `settles a verified receipt with persisted accounting state` calls the **real** `trackArcUsdcTransaction` with an **injected deterministic fake receipt verifier**: 1.000000 USDC transfer plus a 0.001000 fee.
- It asserts persisted state:

| Field | Value |
|---|---|
| transaction | `success` |
| execution | `confirmed` |
| attempt | `confirmed`, `resolved_at` set |
| `current_spend` | `1.001000` |
| `reserved_spend` | `0.000000` (reservation released) |
| lifecycle | `budgeted` |

**What this proves:** the settlement service's SQL, locking, association checks and accounting work correctly against a real PostgreSQL schema at migration 0017.

**What this does not prove:** it involved **no blockchain transaction**. Real PostgreSQL settlement verification is not the same as real blockchain transaction verification.

Only the verified-success scenario exists. The reverted, overrun→blocked, concurrent-track and inconsistent-row scenarios are not yet PG-tested.

### 6.3 Live blockchain evidence

- `docs/phase6-2-verification.md` records the live smoke test as **blocked by missing configuration**. No transaction was attempted.
- Commit messages `6cc480f` and `cbe0a66` say "live Arc Testnet integration/execution", and `.env` now contains Arc Testnet config. But **no transaction hash, receipt, or run record exists in the repository**.
- **Status:** live Arc Testnet payment is **unverified as far as the repo shows**. If a live demo transaction happened, record its hash and receipt in `docs/` to upgrade this to D.

---

## 7. Known limitations and risks

### 7.1 Product gaps

- **The worker's agent is a deterministic simulation.** Approving a guarded task now runs the full loop through the local worker, but no real LLM agent exists for signed-in users, and the worker must be started separately (`bun run worker:local`).
- **The Phase 2 PostgreSQL scenarios have not been run yet.** Guarded tasks, lifecycle wiring and the worker are unit-tested only, until `tests/integration/task-loop-postgres.test.ts` runs against a disposable database or in CI.
- **Spending double-counts overruns.** The settlement path's `SPEND_BLOCKED` event carries the overrun as `cost`. Because `/spending` sums event costs, an overrun appears twice there; `current_spend` is correct. The worker's own block events carry no cost. UI-submitted executions write no settled-cost event, so they are missing from `/spending`. (Pre-existing; fix in Phase 11.)
- **Observe-only spending.** Events never check budget. per_transaction, daily and service policies are never enforced, and no API creates policies.
- **Estimation is simulated.** Line items come from fixed, hard-coded providers and prices.
- **Settings are no-ops** except the theme.
- **Analytics are partial.** Planned-vs-actual and cost-by-type charts are always empty. "Avg variance" is `100 − accuracy`.
- **The TaskDetail "Track receipt" action** relies on the execution ID held in page state. After a reload there is no UI path to track a pending transaction.
- **The SDK is not packaged.** `budgetCheck` is broken. The Developer page shows a fictional package and base URL.
- **No vault, deposits/withdrawals or EIP-712.** All payments come from one server hot key.
- **No background workers.** Receipt tracking and recovery are manual and on demand.

### 7.2 Security / funds risks (owner attention)

1. **The unauthenticated public demo spends live testnet USDC.**
   - `POST /api/v1/public/tasks` is mounted before auth, with no feature flag.
   - Each call creates an agent and a task, runs two Groq completions, and sends **0.01 USDC from the server execution key** via `submitUsdcTransfer`.
   - This **bypasses reservation, guarded checks, receipt verification and the `transactions` table**.
   - The only protection is the IP rate limiter (120/min).
   - It works whenever `COSTRA_PUBLIC_DEMO_USER_ID`, `GROQ_API_KEY`, the Arc config and `ARC_TESTNET_SMOKE_DESTINATION` are set.
   - Also, a missing `GROQ_API_KEY` throws outside the `try` block in `runPublicDemoAgent`, causing an unhandled promise rejection.
2. **`scripts/demo-agent.ts` has the same bypass.** It is operator-run, so the risk is lower.
3. **The local `.env` enables the live smoke test.** It sets `RUN_ARC_TESTNET_SMOKE` along with a real Arc Testnet private key and destination. Bun auto-loads `.env`, so **a plain `bun test` in this checkout can submit a live testnet transaction** and can also use the PG\* database configured in `.env`. See §8.1.
4. **Single server hot key** for all payments. No per-user custody separation.
5. **No API-key scopes.** Any key can mint or rotate keys.

### 7.3 Documentation drift found during reconciliation

| Document | Problem |
|---|---|
| `AGENTS.md` | Lists `ArcMainnetAdapter`, which does not exist |
| `db/migrations/README.md` | Says the execution service "does not create attempts". It now does; nonce allocation and recovery are still absent |
| `docs/roadmap.md` (legacy V1) | "API key management UI" and "User authentication" are unchecked, but API key management exists via API and session auth exists |
| `docs/security.md` § Replay Protection | Says route-level duplicate prevention is not implemented; it is implemented for events and executions |
| `README.md` | Points to `docs/roadmap.md`, not the master roadmap |
| `tests/integration/vault-owner-proof-concurrency.test.ts` | Orphaned |

These were **recorded, not edited**, during this documentation task.

---

## 8. Current safe testing path

### 8.1 Do not run a bare `bun test` in this checkout

`.env` contains a live Arc key and `RUN_ARC_TESTNET_SMOKE`, and Bun auto-loads `.env`.

**Use `COSTRA_ENV=test bun --no-env-file test`.** This was verified on Bun 1.4.2 on 2026-11-30: with the flag, no Arc, Groq or database variable from `.env` reaches the test process. To include the PostgreSQL suites, add `DATABASE_URL` for a **disposable** database explicitly on the command line.

### 8.2 Unit / contract tests (no DB, no chain)

```powershell
# with a clean environment (see 8.1)
bun test tests/step2_1.test.ts tests/step6_10_2.test.ts   # individual files
bun run typecheck:all
bun run lint:check
```

### 8.3 PostgreSQL integration (disposable DB only)

See [`docs/phase2-verification.md`](phase2-verification.md). In short:
1. Start a disposable `postgres:16` container.
2. Set `DATABASE_URL` to it.
3. Run `bun run db:migrate`.
4. Run `bun test tests/integration/phase2-postgres.test.ts` (and the other `phase*` files).

Opt-in settlement test:

```powershell
$env:RUN_ARC_SETTLEMENT_POSTGRES_TEST = 'true'
$env:COSTRA_SETTLEMENT_TEST_DATABASE_CONFIRM = 'costra-arc-settlement-disposable'
$env:COSTRA_SETTLEMENT_TEST_DATABASE_URL = 'postgresql://...@localhost:PORT/costra_settlement_test_<name>'
bun test tests/integration/arc-settlement-postgres.test.ts
```

The harness refuses non-loopback hosts and any database not named `costra_settlement_test_*`. It uses a fake receipt verifier, so **no chain interaction** occurs.

### 8.4 Local app without blockchain

1. Run `bun run dev` (frontend) and `bun run server` (API) against a local DB.
2. Leave `ARC_TESTNET_*`, `GROQ_API_KEY` and `COSTRA_PUBLIC_DEMO_USER_ID` **unset**.
3. You can then sign in, create a plan, approve it, create a task and view spending.

Behavior with those variables unset:
- Controlled execution fails closed with "unavailable".
- `/demo` throws, and no funds move.

**To run the full loop locally:**
1. On an approved plan, create a task with spending mode **Guarded**.
2. Click **Approve budget and queue agent**.
3. In another terminal, against the same local DB, run `bun run worker:local` (or `bun run worker:local -- --once`).
4. The task moves to reconciled with a result.

To exercise failure paths, set `COSTRA_WORKER_SIM_OUTCOME=reverted|pending|submit-ambiguous`. The worker uses only the simulated adapter and refuses staging/production.

### 8.5 Never without explicit owner authorization

- `RUN_ARC_TESTNET_SMOKE=true`
- `bun run demo:agent`
- `POST /executions` against a configured Arc RPC
- the public `/demo` page with Arc configured
- `bun run deploy:self` or `bun run compass:deploy`
- `db:migrate` against any non-disposable database
