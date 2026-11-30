// Roadmap Phase 2 — core task loop against real PostgreSQL.
// Uses the deterministic agent and the SIMULATED Arc adapter: no LLM, no
// network, no blockchain, no funds. Runs whenever DATABASE_URL is set (CI).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import type { Server } from 'node:http'
import { createApp } from '../../server/app'
import { createAuthMiddleware } from '../../server/middleware/auth'
import { PostgresApiKeyStore } from '../../server/auth/postgres-store'
import { hashApiKey } from '../../server/auth/service'
import { createDatabasePool } from '../../server/db/pool'
import { runMigrations } from '../../server/db/migrations'
import { AgentRepository } from '../../server/repositories/agents'
import { PlanRepository } from '../../server/repositories/plans'
import { TaskRepository } from '../../server/repositories/tasks'
import { transitionTask } from '../../server/services/task-lifecycle'
import { recordTaskEvent } from '../../server/services/task-events'
import { DeterministicAgent } from '../../server/agents/deterministic-agent'
import { SimulatedArcAdapter, type SimulatedSettlementOutcome } from '../../server/services/simulated-arc-adapter'
import { processTask, runTaskWorkerOnce, type TaskWorkerDependencies } from '../../server/workers/task-worker'

const integration = process.env.DATABASE_URL ? describe : describe.skip
const DESTINATION = `0x${'4'.repeat(40)}`
const apiKey = `task-loop-${randomUUID()}`

let pool: ReturnType<typeof createDatabasePool>
let userId = ''
let agentId = ''
let planId = ''

function deps(outcome: SimulatedSettlementOutcome, extra: { feeUsdc?: string } = {}) {
  const adapter = new SimulatedArcAdapter({ environment: 'test', outcome, feeUsdc: extra.feeUsdc })
  const dependencies: TaskWorkerDependencies = {
    pool,
    adapter,
    agent: new DeterministicAgent({ paymentDestination: DESTINATION }),
    transactionExecutionMode: 'simulated',
  }
  return { adapter, dependencies }
}

async function createGuardedTask(budget: string, status: 'planned' | 'budgeted' = 'budgeted') {
  const task = await new TaskRepository(pool).createForUser(userId, {
    agentId, planId, description: `Task loop ${randomUUID()}`, budget, estimated: '0.014000', spendingMode: 'guarded',
  })
  if (!task) throw new Error('Expected task')
  if (status === 'budgeted') {
    await transitionTask(pool, { taskId: task.id, userId, to: 'budgeted', idempotencyKey: `approve:${task.id}` })
  }
  return task.id
}

async function state(taskId: string) {
  const task = await new TaskRepository(pool).findByIdForUser(taskId, userId)
  const events = await pool.query<{ type: string; cost: string | null; idempotency_key: string | null }>(
    'SELECT type, cost::text AS cost, idempotency_key FROM execution_events WHERE task_id = $1 ORDER BY timestamp, id', [taskId],
  )
  const executions = await pool.query<{ status: string; attempt_status: string | null }>(
    `SELECT er.status, sa.status AS attempt_status
       FROM execution_requests AS er
       LEFT JOIN execution_submission_attempts AS sa ON sa.execution_request_id = er.id
      WHERE er.task_id = $1`, [taskId],
  )
  const transactions = await pool.query<{ status: string; execution_mode: string }>(
    'SELECT status, execution_mode FROM transactions WHERE task_id = $1', [taskId],
  )
  const reconciliations = await pool.query<{ actual_cost: string }>(
    'SELECT actual_cost::text AS actual_cost FROM reconciliations WHERE task_id = $1', [taskId],
  )
  return { task: task!, events: events.rows, executions: executions.rows, transactions: transactions.rows, reconciliations: reconciliations.rows }
}

integration('Phase 2 core task loop (PostgreSQL, simulated chain)', () => {
  beforeAll(async () => {
    pool = createDatabasePool()
    await runMigrations(pool)
    const user = await pool.query<{ id: string }>(
      'INSERT INTO users (email, name) VALUES ($1, $2) RETURNING id',
      [`task-loop-${randomUUID()}@costra.test`, 'Task Loop User'],
    )
    userId = user.rows[0].id
    await pool.query('INSERT INTO api_keys (user_id, key_hash, label) VALUES ($1, $2, $3)', [userId, hashApiKey(apiKey), 'task loop key'])
    agentId = (await new AgentRepository(pool).createForUser(userId, {
      name: 'Task Loop Agent', budgetLimit: '100.000000', status: 'active',
    })).id
    const plan = await new PlanRepository(pool).createForUser(userId, {
      agentId, taskDescription: 'Task loop plan', maxBudget: '1.000000',
      estimatedCost: '0.014000', safetyBuffer: '0.000000', recommendedBudget: '0.014000', confidence: '0.9000',
    })
    if (!plan) throw new Error('Expected plan')
    planId = plan.id
    await pool.query(`UPDATE cost_plans SET status = 'approved' WHERE id = $1`, [planId])
  })

  afterAll(async () => {
    if (userId) {
      const taskIds = `SELECT id FROM tasks WHERE agent_id = $1`
      await pool.query(`DELETE FROM execution_requests WHERE task_id IN (${taskIds})`, [agentId])
      await pool.query(`DELETE FROM transactions WHERE task_id IN (${taskIds})`, [agentId])
      await pool.query(`DELETE FROM reconciliations WHERE task_id IN (${taskIds})`, [agentId])
      await pool.query('DELETE FROM tasks WHERE agent_id = $1', [agentId])
      await pool.query('DELETE FROM cost_items WHERE plan_id IN (SELECT id FROM cost_plans WHERE agent_id = $1)', [agentId])
      await pool.query('DELETE FROM cost_plans WHERE agent_id = $1', [agentId])
      await pool.query('DELETE FROM users WHERE id = $1', [userId])
    }
    await pool.end()
  })

  test('runs an approved guarded task end-to-end to reconciled, idempotently', async () => {
    const taskId = await createGuardedTask('1.000000')
    const { adapter, dependencies } = deps('verified')

    const outcome = await processTask(dependencies, { taskId, userId, lifecycleStatus: 'budgeted' })
    expect(outcome).toEqual({ status: 'reconciled' })

    const after = await state(taskId)
    expect(after.task.lifecycleStatus).toBe('reconciled')
    expect(after.task.result).toContain('Deterministic agent result')
    // 0.002 + 0.001 inference + 0.010 payment + 0.001 simulated fee, never clamped.
    expect(after.task.currentSpend).toBe('0.014000')
    expect(after.task.reservedSpend).toBe('0.000000')
    expect(after.transactions).toEqual([{ status: 'success', execution_mode: 'simulated' }])
    expect(after.executions).toEqual([{ status: 'confirmed', attempt_status: 'confirmed' }])
    expect(after.reconciliations).toEqual([{ actual_cost: '0.014000' }])
    expect(after.events.map((event) => event.type)).toEqual([
      'TASK_BUDGETED', 'TASK_EXECUTING', 'API_CALL', 'API_CALL', 'SERVICE_PAYMENT', 'TASK_TRACKED', 'TASK_RECONCILED',
    ])
    // Spending (sum of event costs) agrees with the task's settled spend.
    const eventTotal = after.events.reduce((sum, event) => sum + Number(event.cost ?? 0), 0)
    expect(eventTotal.toFixed(6)).toBe('0.014000')
    expect(adapter.submissions).toHaveLength(1)

    // Re-processing a reconciled task changes nothing.
    expect(await processTask(dependencies, { taskId, userId, lifecycleStatus: 'executing' })).toEqual({ status: 'reconciled' })
    expect((await state(taskId)).events).toHaveLength(after.events.length)
    expect(adapter.submissions).toHaveLength(1)
  })

  test('runTaskWorkerOnce discovers budgeted guarded tasks and ignores planned ones', async () => {
    const queued = await createGuardedTask('1.000000')
    const notApproved = await createGuardedTask('1.000000', 'planned')
    const { dependencies } = deps('verified')
    const results = await runTaskWorkerOnce(dependencies, { limit: 50 })
    expect(results.find((entry) => entry.taskId === queued)?.outcome).toEqual({ status: 'reconciled' })
    expect(results.find((entry) => entry.taskId === notApproved)).toBeUndefined()
    expect((await state(notApproved)).task.lifecycleStatus).toBe('planned')
  })

  test('only one of two concurrent workers claims a task', async () => {
    const taskId = await createGuardedTask('1.000000')
    const first = deps('verified')
    const second = deps('verified')
    const outcomes = await Promise.all([
      processTask(first.dependencies, { taskId, userId, lifecycleStatus: 'budgeted' }),
      processTask(second.dependencies, { taskId, userId, lifecycleStatus: 'budgeted' }),
    ])
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['reconciled', 'skipped'])
    expect(first.adapter.submissions.length + second.adapter.submissions.length).toBe(1)
    const after = await state(taskId)
    expect(after.executions).toHaveLength(1)
    expect(after.task.currentSpend).toBe('0.014000')
  })

  test('blocks before paying when recorded spend exceeds the budget, without clamping', async () => {
    const taskId = await createGuardedTask('0.002500')
    const { adapter, dependencies } = deps('verified')
    const outcome = await processTask(dependencies, { taskId, userId, lifecycleStatus: 'budgeted' })
    expect(outcome.status).toBe('blocked')
    const after = await state(taskId)
    expect(after.task.lifecycleStatus).toBe('blocked')
    expect(after.task.currentSpend).toBe('0.003000')
    expect(after.events.filter((event) => event.type === 'SPEND_BLOCKED')).toHaveLength(1)
    expect(after.executions).toHaveLength(0)
    expect(adapter.submissions).toHaveLength(0)
    // A blocked guarded task rejects further cost events.
    await expect(recordTaskEvent(pool, {
      taskId, userId, event: { type: 'API_CALL', cost: '0.000100', idempotencyKey: `late-${randomUUID()}` },
    })).rejects.toThrow('cannot record new spend')
  })

  test('blocks when the payment reservation exceeds the remaining budget', async () => {
    const taskId = await createGuardedTask('0.010000')
    const { adapter, dependencies } = deps('verified')
    const outcome = await processTask(dependencies, { taskId, userId, lifecycleStatus: 'budgeted' })
    expect(outcome.status).toBe('blocked')
    const after = await state(taskId)
    expect(after.task.lifecycleStatus).toBe('blocked')
    expect(after.task.reservedSpend).toBe('0.000000')
    expect(after.executions).toHaveLength(0)
    expect(adapter.submissions).toHaveLength(0)
  })

  test('a confirmed overrun is settled at actual cost and blocks the task', async () => {
    // Reservation (0.010 + 0.006 reserve) fits; the actual fee (0.010) does not.
    const taskId = await createGuardedTask('0.019000')
    const { dependencies } = deps('verified', { feeUsdc: '0.010000' })
    const outcome = await processTask(dependencies, { taskId, userId, lifecycleStatus: 'budgeted' })
    expect(outcome.status).toBe('blocked')
    const after = await state(taskId)
    expect(after.task.lifecycleStatus).toBe('blocked')
    expect(after.task.currentSpend).toBe('0.023000')
    expect(after.task.reservedSpend).toBe('0.000000')
    expect(after.events.filter((event) => event.type === 'SPEND_BLOCKED')).toHaveLength(1)
    expect(after.transactions).toEqual([{ status: 'success', execution_mode: 'simulated' }])
  })

  test('an ambiguous submission pauses the task, holds the reservation, and is never resubmitted', async () => {
    const taskId = await createGuardedTask('1.000000')
    const ambiguous = deps('submit-ambiguous')
    expect((await processTask(ambiguous.dependencies, { taskId, userId, lifecycleStatus: 'budgeted' })).status).toBe('paused')

    let after = await state(taskId)
    expect(after.task.lifecycleStatus).toBe('executing')
    expect(after.task.reservedSpend).toBe('0.016000')
    expect(after.executions).toEqual([{ status: 'approved', attempt_status: 'broadcast_unknown' }])
    expect(after.transactions).toHaveLength(0)

    // A later resume with a healthy adapter must still not resubmit.
    const resume = deps('verified')
    expect((await processTask(resume.dependencies, { taskId, userId, lifecycleStatus: 'executing' })).status).toBe('paused')
    expect(resume.adapter.submissions).toHaveLength(0)
    after = await state(taskId)
    expect(after.task.reservedSpend).toBe('0.016000')
    expect(after.task.lifecycleStatus).toBe('executing')
  })

  test('a reverted payment fails the task and releases its reservation', async () => {
    const taskId = await createGuardedTask('1.000000')
    const { dependencies } = deps('reverted')
    const outcome = await processTask(dependencies, { taskId, userId, lifecycleStatus: 'budgeted' })
    expect(outcome.status).toBe('failed')
    const after = await state(taskId)
    expect(after.task.lifecycleStatus).toBe('failed')
    expect(after.task.reservedSpend).toBe('0.000000')
    expect(after.task.currentSpend).toBe('0.003000')
    expect(after.transactions).toEqual([{ status: 'failed', execution_mode: 'simulated' }])
    expect(after.executions).toEqual([{ status: 'failed', attempt_status: 'reverted' }])
  })

  test('a pending receipt pauses the task and a later resume settles and completes it', async () => {
    const taskId = await createGuardedTask('1.000000')
    const pending = deps('pending')
    expect((await processTask(pending.dependencies, { taskId, userId, lifecycleStatus: 'budgeted' })).status).toBe('paused')
    let after = await state(taskId)
    expect(after.task.lifecycleStatus).toBe('executing')
    expect(after.task.reservedSpend).toBe('0.016000')
    expect(after.transactions).toEqual([{ status: 'pending', execution_mode: 'simulated' }])

    // A restarted worker (fresh simulated adapter, constant 'verified') resumes.
    const resume = deps('verified')
    expect(await processTask(resume.dependencies, { taskId, userId, lifecycleStatus: 'executing' })).toEqual({ status: 'reconciled' })
    expect(resume.adapter.submissions).toHaveLength(0)
    after = await state(taskId)
    expect(after.task.currentSpend).toBe('0.014000')
    expect(after.task.reservedSpend).toBe('0.000000')
    expect(after.events.filter((event) => event.type === 'API_CALL')).toHaveLength(2)
  })

  test('API: creates a guarded task and approves its budget', async () => {
    const app = createApp({ db: pool, auth: createAuthMiddleware(new PostgresApiKeyStore({ pool })) })
    const server: Server = app.listen(0)
    await new Promise<void>((resolve) => server.once('listening', resolve))
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('No TCP address')
      const base = `http://127.0.0.1:${address.port}/api/v1`
      const headers = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }

      const rejected = await fetch(`${base}/tasks`, {
        method: 'POST', headers,
        body: JSON.stringify({ description: 'No plan', agentId, budget: '1.000000', spendingMode: 'guarded' }),
      })
      expect(rejected.status).toBe(400)

      const created = await fetch(`${base}/tasks`, {
        method: 'POST', headers,
        body: JSON.stringify({ description: 'API guarded task', agentId, planId, budget: '1.000000', estimated: '0.014000', spendingMode: 'guarded' }),
      })
      expect(created.status).toBe(201)
      const task = await created.json() as { id: string; spendingMode: string; lifecycleStatus: string }
      expect(task.spendingMode).toBe('guarded')
      expect(task.lifecycleStatus).toBe('planned')

      const approved = await fetch(`${base}/tasks/${task.id}/approve`, { method: 'POST', headers, body: '{}' })
      expect(approved.status).toBe(200)
      expect((await approved.json() as { lifecycleStatus: string }).lifecycleStatus).toBe('budgeted')

      const again = await fetch(`${base}/tasks/${task.id}/approve`, { method: 'POST', headers, body: '{}' })
      expect(again.status).toBe(409)

      const executions = await fetch(`${base}/tasks/${task.id}/executions`, { headers })
      expect(executions.status).toBe(200)
      expect(await executions.json()).toEqual({ executions: [], total: 0 })

      const observeTask = await fetch(`${base}/tasks`, {
        method: 'POST', headers,
        body: JSON.stringify({ description: 'Observe task', agentId, budget: '1.000000' }),
      })
      const observe = await observeTask.json() as { id: string; spendingMode: string }
      expect(observe.spendingMode).toBe('observe')
      const observeApprove = await fetch(`${base}/tasks/${observe.id}/approve`, { method: 'POST', headers, body: '{}' })
      expect(observeApprove.status).toBe(409)
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    }
  })
})
