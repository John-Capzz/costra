// ============================================================
// COSTRA — Local task worker (Phase 2 core loop)
//
// Picks up approved (budgeted) guarded tasks and drives them through
//   budgeted -> executing -> tracked -> reconciled
// using only existing COSTRA services:
//   - transitionTask          (lifecycle state machine + lifecycle events)
//   - recordTaskEvent         (idempotent cost events)
//   - executeArcUsdcTransfer  (reservation, durable attempt, submission)
//   - trackArcUsdcTransaction (strict receipt verification, atomic settlement)
//   - persistReconciliation   (planned vs actual)
//
// Safety properties (see docs/COSTRA_PRODUCT_STATUS.md §5):
//   - Every step uses a deterministic idempotency key derived from the task
//     id, so re-running an interrupted task never duplicates events or payments.
//   - An ambiguous submission or an unsettled receipt PAUSES the task: the
//     reservation stays held, nothing is resubmitted, the lifecycle is unchanged.
//   - A confirmed overrun is blocked by settlement itself; the worker stops.
//   - Insufficient budget headroom before a payment blocks the task (SPEND_BLOCKED).
//   - Claiming relies on the conditional lifecycle UPDATE, so only one worker
//     can move a task from budgeted to executing.
// ============================================================

import { ConflictError, NotFoundError, UnavailableError } from '../errors'
import { ExecutionEventRepository } from '../repositories/events'
import { ReconciliationRepository } from '../repositories/reconciliations'
import { TaskRepository, type WorkerTaskCandidate } from '../repositories/tasks'
import type { DatabasePool, TaskRecord } from '../repositories/types'
import {
  executeArcUsdcTransfer,
  trackArcUsdcTransaction,
  type ArcExecutionSubmitter,
  type ArcReceiptVerifier,
} from '../services/arc-execution'
import { calculateActualExecutionCost, persistReconciliation } from '../services/reconciliation'
import { recordTaskEvent } from '../services/task-events'
import { transitionTask } from '../services/task-lifecycle'
import { Money } from '../../src/lib/money'
import type { AgentContext, AgentCostInput, AgentPaymentInput, AgentRunner } from '../agents/agent-runner'

export type TaskRunOutcome =
  | { status: 'reconciled' }
  | { status: 'blocked'; reason: string }
  | { status: 'failed'; reason: string }
  | { status: 'paused'; reason: string }
  | { status: 'skipped'; reason: string }

export interface TaskWorkerDependencies {
  pool: DatabasePool
  adapter: ArcExecutionSubmitter & ArcReceiptVerifier
  agent: AgentRunner
  /** How persisted payment transactions are labelled. Phase 2 supports only the simulated adapter. */
  transactionExecutionMode: 'simulated' | 'real'
  /** Tasks left in executing/tracked longer than this are resumed. Default 5 minutes. */
  staleAfterMs?: number
  now?: () => Date
  log?: (entry: Record<string, unknown>) => void
}

/** Thrown inside an agent run to stop work without treating it as an agent failure. */
class TaskHalt extends Error {
  constructor(readonly outcome: Exclude<TaskRunOutcome, { status: 'reconciled' | 'skipped' }>) {
    super(`Task halted: ${outcome.status} (${outcome.reason})`)
    this.name = 'TaskHalt'
  }
}

export function workerStepKey(taskId: string, step: string): string {
  return `worker:${taskId}:${step}`
}

export async function runTaskWorkerOnce(
  deps: TaskWorkerDependencies,
  options: { limit?: number } = {},
): Promise<Array<{ taskId: string; outcome: TaskRunOutcome }>> {
  const now = deps.now?.() ?? new Date()
  const staleBefore = new Date(now.getTime() - (deps.staleAfterMs ?? 5 * 60_000))
  const candidates = await new TaskRepository(deps.pool).listWorkerCandidates({ limit: options.limit ?? 5, staleBefore })
  const results: Array<{ taskId: string; outcome: TaskRunOutcome }> = []
  for (const candidate of candidates) {
    const outcome = await processTask(deps, candidate)
    deps.log?.({ event: 'task_worker_result', taskId: candidate.taskId, ...outcome })
    results.push({ taskId: candidate.taskId, outcome })
  }
  return results
}

export async function processTask(deps: TaskWorkerDependencies, candidate: WorkerTaskCandidate): Promise<TaskRunOutcome> {
  const { pool } = deps
  const { taskId, userId } = candidate
  const tasks = new TaskRepository(pool)

  if (candidate.lifecycleStatus === 'budgeted') {
    try {
      await transitionTask(pool, {
        taskId, userId, to: 'executing',
        idempotencyKey: workerStepKey(taskId, 'executing'),
        event: { description: 'Claimed by the local task worker.', executionMode: deps.transactionExecutionMode },
      })
    } catch (error) {
      // Another worker won the conditional transition, or the task moved on.
      if (error instanceof ConflictError) return { status: 'skipped', reason: 'Task was claimed or changed by another process.' }
      throw error
    }
  }

  let task = await tasks.findByIdForUser(taskId, userId)
  if (!task) return { status: 'skipped', reason: 'Task no longer exists.' }

  if (task.lifecycleStatus === 'executing') {
    try {
      const run = await deps.agent.run(createAgentContext(deps, task, userId))
      await requireExecuting(tasks, taskId, userId)
      await tasks.updateResultForUser(taskId, userId, run.result)
      await transitionTask(pool, {
        taskId, userId, to: 'tracked',
        idempotencyKey: workerStepKey(taskId, 'tracked'),
        event: { description: `Agent ${deps.agent.name} completed its work.`, executionMode: deps.transactionExecutionMode },
      })
    } catch (error) {
      if (error instanceof TaskHalt) {
        if (error.outcome.status === 'failed') await failTask(deps, taskId, userId, error.outcome.reason)
        return error.outcome
      }
      const reason = error instanceof Error ? error.message : 'Unknown agent failure.'
      await failTask(deps, taskId, userId, reason)
      return { status: 'failed', reason }
    }
    task = await tasks.findByIdForUser(taskId, userId)
    if (!task) return { status: 'skipped', reason: 'Task no longer exists.' }
  }

  if (task.lifecycleStatus === 'tracked') {
    await reconcileTask(deps, task, userId)
    return { status: 'reconciled' }
  }

  if (task.lifecycleStatus === 'reconciled') return { status: 'reconciled' }
  if (task.lifecycleStatus === 'blocked') return { status: 'blocked', reason: 'Task is blocked.' }
  if (task.lifecycleStatus === 'failed') return { status: 'failed', reason: 'Task has failed.' }
  return { status: 'skipped', reason: `Task is ${task.lifecycleStatus}.` }
}

function createAgentContext(deps: TaskWorkerDependencies, task: TaskRecord, userId: string): AgentContext {
  const { pool } = deps
  const tasks = new TaskRepository(pool)

  return {
    task: { id: task.id, description: task.description, budget: task.budget, estimated: task.estimated },

    async recordCost(input: AgentCostInput) {
      await requireExecuting(tasks, task.id, userId)
      try {
        await recordTaskEvent(pool, {
          taskId: task.id, userId,
          event: {
            type: input.type, cost: Money.from(input.cost).toString(), description: input.description,
            provider: input.provider, idempotencyKey: workerStepKey(task.id, input.step),
            executionMode: deps.transactionExecutionMode,
          },
        })
      } catch (error) {
        if (error instanceof ConflictError) await haltIfNotExecuting(tasks, task.id, userId)
        throw error
      }
      // Non-chain costs are observed, not reserved, until roadmap Phase 4.
      // An overrun is never clamped: it is recorded and the task is blocked.
      const updated = await requireExecuting(tasks, task.id, userId)
      if (Money.from(updated.currentSpend).compare(Money.from(updated.budget)) > 0) {
        await blockTask(deps, updated, userId, 'recorded spend exceeded the task budget', input.step)
      }
    },

    async pay(input: AgentPaymentInput) {
      const current = await requireExecuting(tasks, task.id, userId)
      if (!current.planId) throw new TaskHalt({ status: 'failed', reason: 'Guarded payment requires a linked plan.' })
      const idempotencyKey = workerStepKey(task.id, input.step)

      let execution
      try {
        execution = await executeArcUsdcTransfer(pool, deps.adapter, {
          userId, agentId: current.agentId, taskId: current.id, planId: current.planId,
          amount: Money.from(input.amount).toString(), destination: input.destination,
          currency: 'USDC', network: 'Arc Testnet', mode: 'guarded', idempotencyKey,
        }, { transactionExecutionMode: deps.transactionExecutionMode })
      } catch (error) {
        if (error instanceof UnavailableError) {
          // Unknown broadcast outcome or unpersisted submission: keep the
          // reservation, change nothing, and require recovery before any retry.
          throw new TaskHalt({ status: 'paused', reason: error.message })
        }
        if (error instanceof ConflictError) {
          const latest = await haltIfNotExecuting(tasks, task.id, userId)
          const required = Money.from(input.amount).add(Money.from(deps.adapter.executionFeeReserveUsdc()))
          const headroom = Money.from(latest.budget).subtract(Money.from(latest.currentSpend)).subtract(Money.from(latest.reservedSpend))
          if (required.compare(headroom) > 0) {
            await blockTask(deps, latest, userId, 'the controlled payment exceeds the remaining task budget', input.step)
          }
        }
        throw error
      }

      let transaction = execution.transaction
      if (!transaction?.txHash) throw new TaskHalt({ status: 'paused', reason: 'The execution has no persisted transaction hash.' })
      if (transaction.status === 'pending') {
        try {
          transaction = await trackArcUsdcTransaction(pool, deps.adapter, {
            userId, txHash: transaction.txHash as `0x${string}`,
          })
        } catch (error) {
          if (error instanceof UnavailableError) {
            throw new TaskHalt({ status: 'paused', reason: `Receipt not settled yet: ${error.message}` })
          }
          throw error
        }
      }

      if (transaction.status === 'failed') {
        throw new TaskHalt({ status: 'failed', reason: 'The controlled payment reverted; its reservation was released.' })
      }

      // Settlement already added amount + fee to current_spend. Record a
      // timeline/spending event with the settled cost WITHOUT incrementing
      // spend again (recordTaskEvent would double count it).
      await appendSettledPaymentEvent(deps, task.id, userId, idempotencyKey, transaction, input.description, execution.executionId)

      // Settlement blocks the task itself when the actual cost overran the budget.
      await haltIfNotExecuting(tasks, task.id, userId)
    },
  }
}

async function appendSettledPaymentEvent(
  deps: TaskWorkerDependencies,
  taskId: string,
  userId: string,
  paymentKey: string,
  transaction: { txHash: string | null; value: string | null; gasUsdc: string | null },
  description: string,
  executionId: string,
): Promise<void> {
  const events = new ExecutionEventRepository(deps.pool)
  const key = `${paymentKey}:settled`
  if (await events.findByIdempotencyKey(taskId, userId, key)) return
  // Same calculation settlement used for current_spend, so the event and the
  // task total cannot disagree. gas_usdc is NUMERIC(18,8) in PostgreSQL.
  const cost = calculateActualExecutionCost(transaction.value ?? '0', transaction.gasUsdc ?? '0')
  try {
    await events.appendForTask(taskId, userId, {
      type: 'SERVICE_PAYMENT', cost, description, provider: 'costra-guarded-execution',
      txHash: transaction.txHash, metadata: { executionId, amount: transaction.value, feeUsdc: transaction.gasUsdc },
      idempotencyKey: key, executionMode: deps.transactionExecutionMode,
    })
  } catch (error) {
    // A concurrent resume may have inserted the same event first.
    if (await events.findByIdempotencyKey(taskId, userId, key)) return
    throw error
  }
}

async function requireExecuting(tasks: TaskRepository, taskId: string, userId: string): Promise<TaskRecord> {
  return haltIfNotExecuting(tasks, taskId, userId)
}

async function haltIfNotExecuting(tasks: TaskRepository, taskId: string, userId: string): Promise<TaskRecord> {
  const task = await tasks.findByIdForUser(taskId, userId)
  if (!task) throw new NotFoundError('Task was not found.')
  if (task.lifecycleStatus === 'blocked') throw new TaskHalt({ status: 'blocked', reason: 'Task was blocked by a budget limit.' })
  if (task.lifecycleStatus === 'failed') throw new TaskHalt({ status: 'failed', reason: 'Task has failed.' })
  if (task.lifecycleStatus !== 'executing') {
    throw new TaskHalt({ status: 'paused', reason: `Task is ${task.lifecycleStatus}; work stopped.` })
  }
  return task
}

async function blockTask(
  deps: TaskWorkerDependencies,
  task: TaskRecord,
  userId: string,
  reason: string,
  step: string,
): Promise<never> {
  const overrun = Money.from(task.currentSpend).subtract(Money.from(task.budget))
  await transitionTask(deps.pool, {
    taskId: task.id, userId, to: 'blocked',
    idempotencyKey: workerStepKey(task.id, 'blocked'),
    event: {
      // No cost: the overrun is already included in current_spend and the
      // spend events; recording it again would double count it.
      description: `Task blocked: ${reason}.`,
      provider: 'costra',
      metadata: {
        step, budget: task.budget, currentSpend: task.currentSpend, reservedSpend: task.reservedSpend,
        overrun: overrun.compare(Money.zero()) > 0 ? overrun.toString() : '0.000000',
      },
      executionMode: deps.transactionExecutionMode,
    },
  }).catch(async (error: unknown) => {
    // Settlement may already have blocked the task concurrently.
    const latest = await new TaskRepository(deps.pool).findByIdForUser(task.id, userId)
    if (latest?.lifecycleStatus !== 'blocked') throw error
  })
  throw new TaskHalt({ status: 'blocked', reason })
}

async function failTask(deps: TaskWorkerDependencies, taskId: string, userId: string, reason: string): Promise<void> {
  try {
    await transitionTask(deps.pool, {
      taskId, userId, to: 'failed',
      idempotencyKey: workerStepKey(taskId, 'failed'),
      event: { description: `Task failed: ${reason}`.slice(0, 2000), executionMode: deps.transactionExecutionMode },
    })
  } catch (error) {
    // Already final (blocked/failed/reconciled): nothing to change.
    if (!(error instanceof ConflictError)) throw error
  }
}

async function reconcileTask(deps: TaskWorkerDependencies, task: TaskRecord, userId: string): Promise<void> {
  const existing = await new ReconciliationRepository(deps.pool).findForTask(task.id, userId)
  if (!existing) {
    try {
      await persistReconciliation(deps.pool, {
        taskId: task.id, userId,
        estimatedCost: task.estimated ?? '0.000000',
        budget: task.budget,
        actualCost: task.currentSpend,
      })
    } catch (error) {
      // A concurrent resume may have reconciled first.
      if (!(error instanceof ConflictError)) throw error
    }
  }
  await transitionTask(deps.pool, {
    taskId: task.id, userId, to: 'reconciled',
    idempotencyKey: workerStepKey(task.id, 'reconciled'),
    event: { description: 'Planned vs actual reconciled.', executionMode: deps.transactionExecutionMode },
  })
}
