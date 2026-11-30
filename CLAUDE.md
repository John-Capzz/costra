# CLAUDE.md — COSTRA

COSTRA is an AI-agent spending and execution platform: **PLAN → BUDGET → EXECUTE → TRACK → RECONCILE**.

## Read first, in this order

1. `docs/COSTRA_PROGRESS.md`: current phase, blockers, next task
2. `docs/COSTRA_PRODUCT_STATUS.md`: what actually exists and works, with evidence and verification level
3. `docs/COSTRA_MASTER_ROADMAP.md`: phased plan, checklists, acceptance criteria

Together these hold the current product truth and the development plan. `AGENTS.md` (routes, packages) and `docs/roadmap.md` (legacy V1 checklist) are older context. Where they conflict with the three documents above, the documents above win. Example: `AGENTS.md` lists an `ArcMainnetAdapter` that does not exist.

## Safety rules (non-negotiable)

- **Never trigger real blockchain transactions or use funds without explicit owner authorization.** This includes:
  - `RUN_ARC_TESTNET_SMOKE`
  - `bun run demo:agent`
  - `POST /executions` or `/demo` with Arc configured
  - the deploy scripts
- **Do not run a bare `bun test` in this checkout.** Bun auto-loads `.env`, which contains a live Arc Testnet key and `RUN_ARC_TESTNET_SMOKE`. Use `COSTRA_ENV=test bun --no-env-file test`; see Product Status §8.
- Run migrations and integration tests only against **disposable** databases. Never touch shared or production DB records.
- Never reset, clean or stash the working tree, or delete untracked files without asking.
- Preserve the execution-safety decisions in Product Status §5:
  - no release or resubmit on an ambiguous submission;
  - never clamp actual spend;
  - atomic, idempotent settlement;
  - blocked tasks cannot spend;
  - exact money;
  - Arc Testnet only.

## Working discipline

- **Inspect before implementing.** For any substantial change, first state:
  - what already exists;
  - what changes;
  - which files are involved;
  - the risks;
  - the test plan.
- **No duplicate systems.** Reuse the existing lifecycle machine, guarded execution path, Money primitive, repositories and adapter.
- **Keep scope focused.** No unrequested rewrites.
- **Verify honestly.** Say which level applies: unit-tested, service-tested, PostgreSQL-tested, blockchain-tested or browser-tested. Code being present is not verification.
- **Keep the docs current.** When a milestone changes, update `COSTRA_PROGRESS.md` and the roadmap checkboxes, but only when the evidence supports it.

## Useful commands

```text
bun run dev | bun run server          # frontend :5173, API :3001
bun run typecheck:all && bun run lint:check
bun run db:migrate                    # disposable/local DB only
bun run worker:local [-- --once]      # local task worker: deterministic agent + simulated chain only
COSTRA_ENV=test bun --no-env-file test
```
