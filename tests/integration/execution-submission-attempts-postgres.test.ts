import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { Pool, PoolClient } from 'pg'
import { ARC_TESTNET_USDC_ADDRESS } from '../../src/lib/arc-adapter'
import { createDatabasePool, withDatabaseTransaction } from '../../server/db/pool'
import { createExecutionSubmissionAttemptRepository } from '../../server/repositories/execution-submission-attempts'
import type { TransactionClient } from '../../server/repositories/types'

const RUN_VALUE = 'true'
const CONFIRM_VALUE = 'costra-execution-attempts-disposable'
const TRANSACTION_TIMEOUT_MS = 5_000
const COORDINATION_TIMEOUT_MS = 5_000
const LOCK_OBSERVATION_INTERVAL_MS = 25
const enabled = process.env.RUN_EXECUTION_ATTEMPTS_POSTGRES_TEST === RUN_VALUE
const integration = enabled ? describe : describe.skip

const localDatabaseNames = /^(costra_verify|costra_auth_test|costra_test_[a-z0-9_-]+)$/i
const localHosts = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

function requireSafeTestDatabaseUrl(): string {
  if (process.env.COSTRA_TEST_DATABASE_CONFIRM !== CONFIRM_VALUE) {
    throw new Error('COSTRA_TEST_DATABASE_CONFIRM must explicitly identify a disposable execution-attempt database.')
  }

  const value = process.env.COSTRA_TEST_DATABASE_URL?.trim()
  if (!value) throw new Error('COSTRA_TEST_DATABASE_URL is required for this opt-in test.')

  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error('COSTRA_TEST_DATABASE_URL must be a valid PostgreSQL URL.')
  }

  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\//, ''))
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
    throw new Error('The execution-attempt test accepts PostgreSQL URLs only.')
  }
  if (!localHosts.has(parsed.hostname.toLowerCase())) {
    throw new Error('The execution-attempt test accepts loopback PostgreSQL targets only.')
  }
  if (!localDatabaseNames.test(databaseName)) {
    throw new Error('The execution-attempt test accepts only an explicitly named COSTRA disposable database.')
  }
  return value
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function withTimeout<T>(promise: Promise<T>, label: string, timeoutMs = TRANSACTION_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms.`)), timeoutMs)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

async function waitForRowLockWait(db: Pool, backendPid: number, blockerPid: number): Promise<void> {
  const monitor = await db.connect()
  const deadline = Date.now() + COORDINATION_TIMEOUT_MS
  try {
    // Bound each observer query. The monitor client is destroyed below because
    // pg.Pool has no safe way to cancel pool.end() or reset a timed session.
    await monitor.query("SET statement_timeout = '1000ms'")
    while (Date.now() < deadline) {
      const result = await monitor.query<{ waiting: boolean }>(
        `SELECT EXISTS (
           SELECT 1
             FROM pg_stat_activity AS activity
            WHERE activity.pid = $1
              AND activity.wait_event_type = 'Lock'
              AND $2::integer = ANY(pg_blocking_pids(activity.pid))
         ) AS waiting`,
        [backendPid, blockerPid],
      )
      if (result.rows[0]?.waiting) return
      await new Promise((resolve) => setTimeout(resolve, LOCK_OBSERVATION_INTERVAL_MS))
    }
    throw new Error(`Second transaction did not reach a PostgreSQL row-lock wait within ${COORDINATION_TIMEOUT_MS}ms.`)
  } finally {
    monitor.release(true)
  }
}

interface FixtureIds {
  userId: string
  agentId: string
  planId: string
  taskId: string
  executionRequestId: string
}

const fixtures: FixtureIds[] = []
let pool: Pool | undefined

async function createFixture(db: Pool): Promise<FixtureIds> {
  const ids = {
    userId: randomUUID(),
    agentId: randomUUID(),
    planId: randomUUID(),
    taskId: randomUUID(),
    executionRequestId: randomUUID(),
  }
  const suffix = randomUUID()
  fixtures.push(ids)

  await db.query(
    'INSERT INTO users (id, email, name) VALUES ($1, $2, $3)',
    [ids.userId, `execution-attempt-${suffix}@example.invalid`, 'Execution attempt integration test'],
  )
  await db.query(
    `INSERT INTO agents (id, user_id, name, status, spending_mode, budget_limit)
     VALUES ($1, $2, $3, 'active', 'guarded', 10.000000)`,
    [ids.agentId, ids.userId, `Execution attempt agent ${suffix}`],
  )
  await db.query(
    `INSERT INTO cost_plans (id, agent_id, task_description, max_budget, status)
     VALUES ($1, $2, $3, 10.000000, 'approved')`,
    [ids.planId, ids.agentId, 'Execution attempt integration plan'],
  )
  await db.query(
    `INSERT INTO tasks (
       id, agent_id, plan_id, description, budget, current_spend,
       reserved_spend, spending_mode, status, lifecycle_status
     ) VALUES ($1, $2, $3, $4, 10.000000, 0.000000, 0.000000,
       'guarded', 'pending', 'budgeted')`,
    [ids.taskId, ids.agentId, ids.planId, 'Execution attempt integration task'],
  )
  await db.query(
    `INSERT INTO execution_requests (
       id, user_id, agent_id, task_id, plan_id, amount, reserved_amount,
       destination, mode, status, idempotency_key
     ) VALUES ($1, $2, $3, $4, $5, 1.230000, 1.236000,
       $6, 'guarded', 'approved', $7)`,
    [ids.executionRequestId, ids.userId, ids.agentId, ids.taskId, ids.planId,
      '0x3333333333333333333333333333333333333333', `execution-attempt-${suffix}`],
  )
  return ids
}

function createInput(fixture: FixtureIds, expectedIntentHash?: string) {
  return {
    userId: fixture.userId,
    executionRequestId: fixture.executionRequestId,
    senderAddress: '0x2222222222222222222222222222222222222222',
    tokenAddress: ARC_TESTNET_USDC_ADDRESS,
    ...(expectedIntentHash ? { expectedIntentHash } : {}),
  }
}

async function createAttempt(client: TransactionClient, fixture: FixtureIds, expectedIntentHash?: string) {
  return createExecutionSubmissionAttemptRepository(client).create(createInput(fixture, expectedIntentHash))
}

integration('execution submission attempts PostgreSQL integration', () => {
  beforeAll(async () => {
    const connectionString = requireSafeTestDatabaseUrl()
    pool = createDatabasePool({ DATABASE_URL: connectionString, PGSSL: 'false' })

    const identity = await pool.query<{ database: string }>(
      'SELECT current_database() AS database',
    )
    const expectedDatabase = decodeURIComponent(new URL(connectionString).pathname.replace(/^\//, ''))
    if (identity.rows[0]?.database !== expectedDatabase) {
      throw new Error('The connected database does not match the explicitly selected test database.')
    }

    const schema = await pool.query<Record<string, string | null>>(
      `SELECT to_regclass('public.users') AS users,
              to_regclass('public.agents') AS agents,
              to_regclass('public.cost_plans') AS plans,
              to_regclass('public.tasks') AS tasks,
              to_regclass('public.execution_requests') AS requests,
              to_regclass('public.execution_submission_attempts') AS attempts`,
    )
    if (Object.values(schema.rows[0] ?? {}).some((table) => !table)) {
      throw new Error('Required execution-attempt tables are missing; migrations are not run by this test.')
    }

    const requiredColumns = await pool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND (
            (table_name = 'execution_requests' AND column_name IN
              ('id', 'user_id', 'agent_id', 'task_id', 'plan_id', 'amount', 'reserved_amount', 'destination', 'mode', 'status'))
            OR
            (table_name = 'execution_submission_attempts' AND column_name IN
              ('execution_request_id', 'user_id', 'task_id', 'chain_id', 'token_address',
               'sender_address', 'destination_address', 'amount_base_units', 'reserved_amount', 'intent_hash'))
          )`,
    )
    const foundColumns = new Set(requiredColumns.rows.map((row) => `${row.table_name}.${row.column_name}`))
    const requiredColumnNames = [
      'execution_requests.id', 'execution_requests.user_id', 'execution_requests.agent_id',
      'execution_requests.task_id', 'execution_requests.plan_id', 'execution_requests.amount',
      'execution_requests.reserved_amount', 'execution_requests.destination',
      'execution_requests.mode', 'execution_requests.status',
      'execution_submission_attempts.execution_request_id', 'execution_submission_attempts.user_id',
      'execution_submission_attempts.task_id', 'execution_submission_attempts.chain_id',
      'execution_submission_attempts.token_address', 'execution_submission_attempts.sender_address',
      'execution_submission_attempts.destination_address', 'execution_submission_attempts.amount_base_units',
      'execution_submission_attempts.reserved_amount', 'execution_submission_attempts.intent_hash',
    ]
    const missingColumns = requiredColumnNames.filter((name) => !foundColumns.has(name))
    if (missingColumns.length) {
      throw new Error(`Required execution-attempt columns are missing: ${missingColumns.join(', ')}`)
    }

    const identityConstraint = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
         FROM pg_constraint
        WHERE conrelid = 'public.execution_requests'::regclass
          AND contype = 'u'
          AND pg_get_constraintdef(oid) = 'UNIQUE (id, user_id, task_id)'`,
    )
    if (identityConstraint.rows[0]?.count !== '1') {
      throw new Error('The execution-request identity constraint from migration 0017 is missing.')
    }

    const attemptConstraint = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
         FROM pg_constraint
        WHERE conrelid = 'public.execution_submission_attempts'::regclass
          AND contype = 'u'
          AND pg_get_constraintdef(oid) = 'UNIQUE (execution_request_id)'`,
    )
    if (attemptConstraint.rows[0]?.count !== '1') {
      throw new Error('The execution-submission-attempt uniqueness constraint from migration 0017 is missing.')
    }
  })

  afterAll(async () => {
    if (!pool) return
    const cleanupErrors: Error[] = []
    try {
      for (const fixture of fixtures) {
        const cleanupQueries: Array<[string, string, readonly unknown[]]> = [
          ['execution attempt', 'DELETE FROM execution_submission_attempts WHERE execution_request_id = $1 AND user_id = $2', [fixture.executionRequestId, fixture.userId]],
          ['execution request', 'DELETE FROM execution_requests WHERE id = $1 AND user_id = $2', [fixture.executionRequestId, fixture.userId]],
          ['task', 'DELETE FROM tasks WHERE id = $1 AND agent_id = $2', [fixture.taskId, fixture.agentId]],
          ['cost plan', 'DELETE FROM cost_plans WHERE id = $1 AND agent_id = $2', [fixture.planId, fixture.agentId]],
          ['agent', 'DELETE FROM agents WHERE id = $1 AND user_id = $2', [fixture.agentId, fixture.userId]],
          ['user', 'DELETE FROM users WHERE id = $1', [fixture.userId]],
        ]
        for (const [label, query, values] of cleanupQueries) {
          try {
            await pool.query(query, values)
          } catch (error) {
            cleanupErrors.push(new Error(`Failed to clean up ${label} fixture record: ${error instanceof Error ? error.message : String(error)}`))
          }
        }
      }
    } finally {
      try {
        // node-postgres does not expose cancellation for pool.end(). Await it
        // rather than abandoning a live connection behind a Promise timeout.
        await pool.end()
      } catch (error) {
        cleanupErrors.push(new Error(`Failed to close the integration-test pool: ${error instanceof Error ? error.message : String(error)}`))
      }
    }
    if (cleanupErrors.length) {
      throw new AggregateError(cleanupErrors, `Execution-attempt test cleanup failed for ${cleanupErrors.length} operation(s).`)
    }
  })

  test('serializes concurrent creation and returns one matching persisted attempt', async () => {
    const db = pool!
    const fixture = await createFixture(db)
    const firstReady = deferred<number>()
    const releaseFirst = deferred<void>()

    const first = withDatabaseTransaction(db, async (client) => {
      try {
        await client.query("SET LOCAL statement_timeout = '4000ms'")
        await client.query("SET LOCAL lock_timeout = '4000ms'")
        const pidResult = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
        const backendPid = Number(pidResult.rows[0]?.pid)
        if (!Number.isInteger(backendPid) || backendPid <= 0) {
          throw new Error('The first transaction did not expose a valid PostgreSQL backend PID.')
        }
        const result = await createAttempt(client, fixture)
        firstReady.resolve(backendPid)
        await releaseFirst.promise
        return result
      } catch (error) {
        firstReady.reject(error)
        throw error
      }
    })
    let second: Promise<Awaited<ReturnType<typeof createAttempt>>> | undefined
    const secondReady = deferred<number>()
    try {
      const firstBackendPid = await withTimeout(firstReady.promise, 'first transaction readiness', COORDINATION_TIMEOUT_MS)
      second = withDatabaseTransaction(db, async (client) => {
        try {
          await client.query("SET LOCAL lock_timeout = '10000ms'")
          await client.query("SET LOCAL statement_timeout = '15000ms'")
          const pidResult = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
          const backendPid = Number(pidResult.rows[0]?.pid)
          if (!Number.isInteger(backendPid) || backendPid <= 0) {
            throw new Error('The second transaction did not expose a valid PostgreSQL backend PID.')
          }
          secondReady.resolve(backendPid)
          return createAttempt(client, fixture)
        } catch (error) {
          secondReady.reject(error)
          throw error
        }
      })
      const secondBackendPid = await withTimeout(secondReady.promise, 'second transaction readiness', COORDINATION_TIMEOUT_MS)
      await waitForRowLockWait(db, secondBackendPid, firstBackendPid)
      releaseFirst.resolve()
      const [firstResult, secondResult] = await withTimeout(
        Promise.all([first, second]), 'concurrent execution-attempt transactions',
      )

      expect([firstResult, secondResult].filter(Boolean)).toHaveLength(2)
      const attempts = await db.query<{ count: string }>(
        'SELECT COUNT(*)::text AS count FROM execution_submission_attempts WHERE execution_request_id = $1',
        [fixture.executionRequestId],
      )
      expect(attempts.rows[0]?.count).toBe('1')

      await expect(withDatabaseTransaction(db, (client) => createAttempt(
        client, fixture, `0x${'f'.repeat(64)}`,
      ))).rejects.toThrow('canonical execution intent')
    } finally {
      releaseFirst.resolve()
      // The database-side statement/lock timeouts bound these operations.
      // withTimeout observes settlement; it does not cancel PostgreSQL work.
      await withTimeout(
        Promise.allSettled([first, ...(second ? [second] : [])]),
        'concurrent transaction settlement',
      )
    }
  })

  test('locks related request rows while building the attempt', async () => {
    const db = pool!
    const fixture = await createFixture(db)
    const lockReady = deferred<void>()
    const releaseLock = deferred<void>()

    const creator = withDatabaseTransaction(db, async (client) => {
      try {
        await client.query("SET LOCAL statement_timeout = '4000ms'")
        await client.query("SET LOCAL lock_timeout = '4000ms'")
        const result = await createAttempt(client, fixture)
        lockReady.resolve()
        await releaseLock.promise
        return result
      } catch (error) {
        lockReady.reject(error)
        throw error
      }
    })
    let competingClient: PoolClient | undefined
    try {
      await withTimeout(lockReady.promise, 'row-lock transaction readiness', COORDINATION_TIMEOUT_MS)
      competingClient = await withTimeout(db.connect(), 'competing PostgreSQL client acquisition')
      await competingClient.query('BEGIN')
      await competingClient.query("SET LOCAL lock_timeout = '250ms'")
      await competingClient.query("SET LOCAL statement_timeout = '1000ms'")
      await expect(competingClient.query(
        'UPDATE cost_plans SET updated_at = NOW() WHERE id = $1',
        [fixture.planId],
      )).rejects.toMatchObject({ code: '55P03' })
    } finally {
      releaseLock.resolve()
      let settlementError: unknown
      try {
        // The database-side timeout bounds settlement; this Promise timeout
        // only bounds observation and does not cancel the creator.
        await withTimeout(Promise.allSettled([creator]), 'row-lock transaction settlement')
      } catch (error) {
        settlementError = error
      }
      if (competingClient) {
        let destroyCompetingClient = false
        try {
          await competingClient.query('ROLLBACK')
        } catch {
          destroyCompetingClient = true
        }
        competingClient.release(destroyCompetingClient)
      }
      if (settlementError) throw settlementError
    }
  })

  test('rolls back a real insert failure and rejects retained scoped clients', async () => {
    const db = pool!
    const fixture = await createFixture(db)
    const created = await withDatabaseTransaction(db, (client) => createAttempt(client, fixture))
    expect(created).not.toBeNull()

    let retained: TransactionClient | undefined
    await expect(withDatabaseTransaction(db, async (client) => {
      retained = client
      await client.query(
        `INSERT INTO execution_submission_attempts (
           execution_request_id, user_id, task_id, chain_id, token_address,
           sender_address, destination_address, amount_base_units,
           reserved_amount, intent_hash
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
         [fixture.executionRequestId, fixture.userId, fixture.taskId, 5042002, ARC_TESTNET_USDC_ADDRESS,
          '0x2222222222222222222222222222222222222222',
          '0x3333333333333333333333333333333333333333', '1230000', '1.236000', `0x${'e'.repeat(64)}`],
      )
    })).rejects.toMatchObject({ code: '23505' })

    await expect(retained!.query('SELECT 1')).rejects.toThrow('no longer active')
    const count = await db.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM execution_submission_attempts WHERE execution_request_id = $1',
      [fixture.executionRequestId],
    )
    expect(count.rows[0]?.count).toBe('1')
  })
})
