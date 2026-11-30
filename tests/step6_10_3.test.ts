import { describe, expect, test } from 'bun:test'
import {
  canTransitionExecutionSubmissionAttempt,
  ExecutionSubmissionAttemptConflictError,
  createExecutionSubmissionAttemptRepository,
} from '../server/repositories/execution-submission-attempts'
import {
  assertExpectedIntentHash,
  buildExecutionIntent,
  decimalUsdcToBaseUnits,
  ExecutionIntentValidationError,
} from '../server/services/execution-intent'
import { ARC_TESTNET_USDC_ADDRESS } from '../src/lib/arc-adapter'
import type { ExecutionRequestRecord, TransactionClient } from '../server/repositories/types'
import { withDatabaseTransaction } from '../server/db/pool'
import { getAddress } from 'viem'

function row(overrides: Record<string, unknown> = {}) {
  const now = new Date()
  return {
    id: 'attempt-1', execution_request_id: 'execution-1', user_id: 'user-1', task_id: 'task-1',
    chain_id: '5042002', token_address: `0x${'1'.repeat(40)}`,
    sender_address: `0x${'2'.repeat(40)}`, destination_address: `0x${'3'.repeat(40)}`,
    amount_base_units: '1230000', reserved_amount: '1.236000', nonce: null,
    intent_hash: `0x${'a'.repeat(64)}`, tx_hash: null, status: 'prepared', last_error: null,
    recovery_metadata: null, created_at: now, updated_at: now, broadcast_at: null, resolved_at: null,
    ...overrides,
  }
}

function executionRow(overrides: Record<string, unknown> = {}) {
  const now = new Date()
  return {
    id: 'execution-1', user_id: 'user-1', agent_id: 'agent-1', task_id: 'task-1', plan_id: 'plan-1',
    amount: '1.230000', reserved_amount: '1.236000', currency: 'USDC', network: 'arc-testnet',
    destination: `0x${'3'.repeat(40)}`, mode: 'guarded', status: 'approved',
    idempotency_key: 'idem-1', tx_hash: null, created_at: now, updated_at: now, ...overrides,
  }
}

class FakeDb {
  lastQuery = ''
  lastValues: readonly unknown[] = []
  queries: string[] = []
  requestRow: Record<string, unknown> | null = executionRow()
  existingAttempt = false
  existingIntentHash: string | undefined
  attemptRow: Record<string, unknown> = row()
  insertError: unknown = null
  commitError: unknown = null
  rollbackError: unknown = null
  beginError: unknown = null
  begun = 0
  committed = 0
  rolledBack = 0
  released = 0

  async query<T extends Record<string, unknown>>(text: string, values: readonly unknown[] = []) {
    this.lastQuery = text
    this.lastValues = values
    this.queries.push(text)
    if (text === 'BEGIN') this.begun += 1
    if (text === 'COMMIT') this.committed += 1
    if (text === 'ROLLBACK') this.rolledBack += 1
    if (text === 'BEGIN' && this.beginError) throw this.beginError
    if (text === 'COMMIT' && this.commitError) throw this.commitError
    if (text === 'ROLLBACK' && this.rollbackError) throw this.rollbackError
    if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') return { rows: [] as T[] }
    if (text.includes('FROM execution_requests AS er')) {
      return { rows: (this.requestRow ? [this.requestRow] : []) as T[] }
    }
    if (text.includes('FROM execution_submission_attempts')) {
      if (this.existingAttempt) return { rows: [this.attemptRow] as T[] }
      if (text.includes('status = ANY($2::text[])')) return { rows: [row()] as T[] }
      return { rows: [] as T[] }
    }
    if (text.includes('INSERT INTO execution_submission_attempts')) {
      if (this.insertError) throw this.insertError
      return { rows: [row({ amount_base_units: '1230000', reserved_amount: '1.236000' })] as T[] }
    }
    return { rows: [] as T[] }
  }

  destroyed = 0
  release(destroy = false): void {
    this.released += 1
    if (destroy) this.destroyed += 1
  }
  async connect(): Promise<FakeDb> { return this }
}

function createRepository(db: FakeDb) {
  return createExecutionSubmissionAttemptRepository(db as unknown as TransactionClient)
}

function executionRequest(overrides: Partial<ExecutionRequestRecord> = {}): ExecutionRequestRecord {
  const now = new Date()
  return {
    id: 'execution-1', userId: 'user-1', agentId: 'agent-1', taskId: 'task-1', planId: 'plan-1',
    amount: '1.230000', reservedAmount: '1.236000', currency: 'USDC', network: 'arc-testnet',
    destination: `0x${'3'.repeat(40)}`, mode: 'guarded', status: 'approved',
    idempotencyKey: 'idem-1', txHash: null, createdAt: now, updatedAt: now, ...overrides,
  }
}

describe('Phase 6.10 durable submission-attempt foundation', () => {
  test('transaction wrapper commits and releases the same client on success', async () => {
    const db = new FakeDb()
    await withDatabaseTransaction(db, async (tx) => {
      expect(tx).not.toBe(db)
      return 'ok'
    })
    expect(db.begun).toBe(1)
    expect(db.committed).toBe(1)
    expect(db.rolledBack).toBe(0)
    expect(db.released).toBe(1)
  })

  test('transaction wrapper rolls back and releases the same client on failure', async () => {
    const db = new FakeDb()
    await expect(withDatabaseTransaction(db, async () => {
      throw new Error('attempt failed')
    })).rejects.toThrow('attempt failed')
    expect(db.begun).toBe(1)
    expect(db.committed).toBe(0)
    expect(db.rolledBack).toBe(1)
    expect(db.released).toBe(1)
  })

  test('scoped transaction client rejects nested transaction control', async () => {
    const db = new FakeDb()
    await expect(withDatabaseTransaction(db, async (tx) => {
      await tx.query('BEGIN')
    })).rejects.toThrow('Transaction control is owned by withDatabaseTransaction().')
    expect(db.rolledBack).toBe(1)
    expect(db.released).toBe(1)
  })

  test('destroys the client when rollback fails and preserves the callback error', async () => {
    const db = new FakeDb()
    const callbackError = new Error('callback failed')
    db.rollbackError = new Error('rollback failed')
    await expect(withDatabaseTransaction(db, async () => {
      throw callbackError
    })).rejects.toBe(callbackError)
    expect(db.rolledBack).toBe(1)
    expect(db.destroyed).toBe(1)
    expect(db.released).toBe(1)
  })

  test('destroys the client when commit fails and preserves the commit error', async () => {
    const db = new FakeDb()
    const commitError = new Error('commit outcome unknown')
    db.commitError = commitError
    await expect(withDatabaseTransaction(db, async () => 'ok')).rejects.toBe(commitError)
    expect(db.rolledBack).toBe(0)
    expect(db.destroyed).toBe(1)
    expect(db.released).toBe(1)
  })

  test('invalidates a retained scoped client after commit', async () => {
    const db = new FakeDb()
    let retained: TransactionClient | undefined
    await withDatabaseTransaction(db, async (tx) => {
      retained = tx
      await tx.query('SELECT 1')
    })
    expect(db.queries).toContain('SELECT 1')
    const queryCount = db.queries.length

    await expect(retained?.query('SELECT 1')).rejects.toThrow('no longer active')
    expect(db.queries.length).toBe(queryCount)
  })

  test('invalidates a retained scoped client after rollback', async () => {
    const db = new FakeDb()
    let retained: TransactionClient | undefined
    const callbackError = new Error('callback failed')
    await expect(withDatabaseTransaction(db, async (tx) => {
      retained = tx
      throw callbackError
    })).rejects.toBe(callbackError)
    const queryCount = db.queries.length

    await expect(retained?.query('SELECT 1')).rejects.toThrow('no longer active')
    expect(db.queries.length).toBe(queryCount)
  })

  test('invalidates a retained scoped client after commit failure', async () => {
    const db = new FakeDb()
    db.commitError = new Error('commit outcome unknown')
    let retained: TransactionClient | undefined
    await expect(withDatabaseTransaction(db, async (tx) => {
      retained = tx
      return 'ok'
    })).rejects.toThrow('commit outcome unknown')
    const queryCount = db.queries.length

    await expect(retained?.query('SELECT 1')).rejects.toThrow('no longer active')
    expect(db.queries.length).toBe(queryCount)
  })

  test('invalidates a retained scoped client when rollback cleanup fails', async () => {
    const db = new FakeDb()
    db.rollbackError = new Error('rollback failed')
    let retained: TransactionClient | undefined
    const callbackError = new Error('callback failed')
    await expect(withDatabaseTransaction(db, async (tx) => {
      retained = tx
      throw callbackError
    })).rejects.toBe(callbackError)
    const queryCount = db.queries.length

    await expect(retained?.query('SELECT 1')).rejects.toThrow('no longer active')
    expect(db.queries.length).toBe(queryCount)
    expect(db.destroyed).toBe(1)
  })

  test('invalidates a retained attempt repository after transaction completion', async () => {
    const db = new FakeDb()
    let retained: ReturnType<typeof createExecutionSubmissionAttemptRepository> | undefined
    await withDatabaseTransaction(db, async (tx) => {
      retained = createExecutionSubmissionAttemptRepository(tx)
    })
    const queryCount = db.queries.length

    await expect(retained?.findByIdForUser('attempt-1', 'user-1')).rejects.toThrow('no longer active')
    expect(db.queries.length).toBe(queryCount)
  })

  test('rejects transaction-control bypasses and unsupported query shapes before raw execution', async () => {
    const bypasses = [
      '-- comment\nCOMMIT',
      '/* comment */ ROLLBACK',
      'sTaRt TrAnSaCtIoN',
      'END',
      'ABORT',
      'SELECT 1; COMMIT',
    ]

    for (const sql of bypasses) {
      const db = new FakeDb()
      await expect(withDatabaseTransaction(db, async (tx) => tx.query(sql))).rejects.toThrow()
      expect(db.queries.filter((query) => query === sql)).toHaveLength(0)
    }

    const db = new FakeDb()
    await expect(withDatabaseTransaction(db, async (tx) => (
      tx.query({ text: 'COMMIT' } as unknown as string)
    ))).rejects.toThrow('must use a SQL string')
    expect(db.queries.filter((query) => query.includes('COMMIT'))).toHaveLength(0)
  })

  test('allows only forward submission lifecycle transitions', () => {
    expect(canTransitionExecutionSubmissionAttempt('prepared', 'broadcast_unknown')).toBe(true)
    expect(canTransitionExecutionSubmissionAttempt('broadcast_unknown', 'pending')).toBe(true)
    expect(canTransitionExecutionSubmissionAttempt('pending', 'confirmed')).toBe(true)
    expect(canTransitionExecutionSubmissionAttempt('confirmed', 'pending')).toBe(false)
    expect(canTransitionExecutionSubmissionAttempt('failed', 'submitted')).toBe(false)
  })

  test('creates an exact base-unit attempt from the approved request and preserves nullable nonce/hash fields', async () => {
    const db = new FakeDb()
    const repository = createRepository(db)
    const result = await repository.create({
      userId: 'user-1', executionRequestId: 'execution-1',
      tokenAddress: ARC_TESTNET_USDC_ADDRESS, senderAddress: `0x${'2'.repeat(40)}`,
    })

    expect(result).not.toBeNull()
    expect(db.lastQuery).toContain('INSERT INTO execution_submission_attempts')
    expect(db.lastValues[7]).toBe('1230000')
    expect(db.lastValues[9]).toBeNull()
    expect(result?.amountBaseUnits).toBe('1230000')
    expect(result?.nonce).toBeNull()
  })

  test('loads the authenticated request with relationship checks and locks it on the same client', async () => {
    const db = new FakeDb()
    const repository = createRepository(db)
    await repository.create({
      userId: 'user-1', executionRequestId: 'execution-1',
      tokenAddress: ARC_TESTNET_USDC_ADDRESS, senderAddress: `0x${'2'.repeat(40)}`,
    })
    expect(db.queries[0]).toContain('er.id = $1 AND er.user_id = $2')
    expect(db.queries[0]).toContain('FOR UPDATE OF er')
    expect(db.queries[1]).toContain('execution_request_id = $1 AND user_id = $2')
    expect(db.queries[2]).toContain('INSERT INTO execution_submission_attempts')
  })

  test('fails closed for cross-user, relationship-mismatch, and non-approved requests', async () => {
    const crossUserDb = new FakeDb()
    crossUserDb.requestRow = null
    const crossUserResult = await createRepository(crossUserDb).create({
      userId: 'other-user', executionRequestId: 'execution-1',
      tokenAddress: ARC_TESTNET_USDC_ADDRESS, senderAddress: `0x${'2'.repeat(40)}`,
    })
    expect(crossUserResult).toBeNull()

    const relationshipDb = new FakeDb()
    relationshipDb.requestRow = null
    const relationshipResult = await createRepository(relationshipDb).create({
      userId: 'user-1', executionRequestId: 'execution-1',
      tokenAddress: ARC_TESTNET_USDC_ADDRESS, senderAddress: `0x${'2'.repeat(40)}`,
    })
    expect(relationshipResult).toBeNull()

    const statusDb = new FakeDb()
    statusDb.requestRow = executionRow({ status: 'failed' })
    await expect(createRepository(statusDb).create({
      userId: 'user-1', executionRequestId: 'execution-1',
      tokenAddress: ARC_TESTNET_USDC_ADDRESS, senderAddress: `0x${'2'.repeat(40)}`,
    })).rejects.toBeInstanceOf(ExecutionIntentValidationError)
  })

  test('uses persisted payment fields and rejects an expected-hash mismatch', async () => {
    const db = new FakeDb()
    const repository = createRepository(db)
    await expect(repository.create({
      userId: 'user-1', executionRequestId: 'execution-1',
      tokenAddress: ARC_TESTNET_USDC_ADDRESS, senderAddress: `0x${'2'.repeat(40)}`,
      expectedIntentHash: `0x${'f'.repeat(64)}`,
    })).rejects.toBeInstanceOf(ExecutionIntentValidationError)
    expect(db.lastQuery).toContain('FOR UPDATE OF er')
    expect(db.queries.some((query) => query.includes('INSERT INTO execution_submission_attempts'))).toBe(false)
  })

  test('returns an existing matching attempt instead of creating another one', async () => {
    const db = new FakeDb()
    db.existingAttempt = true
    db.existingIntentHash = buildExecutionIntent(
      executionRequest(), `0x${'2'.repeat(40)}`, ARC_TESTNET_USDC_ADDRESS,
    ).intentHash
    db.attemptRow = row({
      user_id: 'user-1', execution_request_id: 'execution-1', task_id: 'task-1', chain_id: '5042002',
      token_address: ARC_TESTNET_USDC_ADDRESS, sender_address: `0x${'2'.repeat(40)}`,
      destination_address: `0x${'3'.repeat(40)}`, amount_base_units: '1230000',
      reserved_amount: '1.236000', intent_hash: db.existingIntentHash,
    })
    const result = await createRepository(db).create({
      userId: 'user-1', executionRequestId: 'execution-1',
      tokenAddress: ARC_TESTNET_USDC_ADDRESS, senderAddress: `0x${'2'.repeat(40)}`,
    })
    expect(result?.id).toBe('attempt-1')
    expect(db.queries.some((query) => query.includes('INSERT INTO execution_submission_attempts'))).toBe(false)
  })

  test('rejects an existing attempt whose persisted fields do not match its canonical intent', async () => {
    const db = new FakeDb()
    db.existingAttempt = true
    db.attemptRow = row({
      user_id: 'user-1', execution_request_id: 'execution-1', task_id: 'task-1', chain_id: '5042002',
      token_address: ARC_TESTNET_USDC_ADDRESS, sender_address: `0x${'9'.repeat(40)}`,
      destination_address: `0x${'3'.repeat(40)}`, amount_base_units: '1230000',
      reserved_amount: '1.236000', intent_hash: `0x${'a'.repeat(64)}`,
    })
    await expect(createRepository(db).create({
      userId: 'user-1', executionRequestId: 'execution-1',
      tokenAddress: ARC_TESTNET_USDC_ADDRESS, senderAddress: `0x${'2'.repeat(40)}`,
    })).rejects.toBeInstanceOf(ExecutionIntentValidationError)
  })

  test('classifies a unique execution-request conflict and leaves rollback to the transaction wrapper', async () => {
    const db = new FakeDb()
    db.insertError = Object.assign(new Error('duplicate key'), { code: '23505' })
    await expect(withDatabaseTransaction(db, async (tx) => createRepository(tx as unknown as FakeDb).create({
      userId: 'user-1', executionRequestId: 'execution-1',
      tokenAddress: ARC_TESTNET_USDC_ADDRESS, senderAddress: `0x${'2'.repeat(40)}`,
    }))).rejects.toBeInstanceOf(ExecutionSubmissionAttemptConflictError)
    expect(db.rolledBack).toBe(1)
    expect(db.committed).toBe(0)
  })

  test('hashes a versioned intent deterministically and normalizes addresses', () => {
    const request = executionRequest({ destination: `0x${'a'.repeat(40)}` })
    const lower = buildExecutionIntent(request, `0x${'b'.repeat(40)}`, ARC_TESTNET_USDC_ADDRESS)
    const mixed = buildExecutionIntent(request, getAddress(`0x${'b'.repeat(40)}`), ARC_TESTNET_USDC_ADDRESS)
    expect(lower.intentHash).toBe(mixed.intentHash)
    expect(lower.intent.amountBaseUnits).toBe('1230000')
    expect(lower.intent.destinationAddress).toBe(`0x${'a'.repeat(40)}`)
    expect(buildExecutionIntent(request, `0x${'c'.repeat(40)}`, ARC_TESTNET_USDC_ADDRESS).intentHash).not.toBe(lower.intentHash)
    expect(buildExecutionIntent(executionRequest({ amount: '1.230001' }), `0x${'b'.repeat(40)}`, ARC_TESTNET_USDC_ADDRESS).intentHash).not.toBe(lower.intentHash)
  })

  test('rejects mismatched hashes, zero addresses, excess precision, and overflow', () => {
    const request = executionRequest()
    const built = buildExecutionIntent(request, `0x${'2'.repeat(40)}`, ARC_TESTNET_USDC_ADDRESS)
    expect(() => assertExpectedIntentHash(`0x${'f'.repeat(64)}`, built.intentHash)).toThrow(ExecutionIntentValidationError)
    expect(() => buildExecutionIntent(request, `0x${'0'.repeat(40)}`, ARC_TESTNET_USDC_ADDRESS)).toThrow(ExecutionIntentValidationError)
    expect(() => decimalUsdcToBaseUnits('1.0000001')).toThrow(ExecutionIntentValidationError)
    expect(() => decimalUsdcToBaseUnits(`${'9'.repeat(79)}.000000`)).toThrow(ExecutionIntentValidationError)
    expect(decimalUsdcToBaseUnits('0.000001')).toBe('1')
  })

  test('requires an approved guarded Arc Testnet USDC request and consistent reserve', () => {
    const base = executionRequest()
    expect(() => buildExecutionIntent({ ...base, status: 'failed' }, `0x${'2'.repeat(40)}`, ARC_TESTNET_USDC_ADDRESS)).toThrow(ExecutionIntentValidationError)
    expect(() => buildExecutionIntent({ ...base, reservedAmount: '1.000000' }, `0x${'2'.repeat(40)}`, ARC_TESTNET_USDC_ADDRESS)).toThrow(ExecutionIntentValidationError)
    expect(() => buildExecutionIntent({ ...base, destination: `0x${'4'.repeat(40)}` }, `0x${'2'.repeat(40)}`, ARC_TESTNET_USDC_ADDRESS)).not.toThrow()
  })

  test('scopes lookups by authenticated user and supports recoverable listing', async () => {
    const db = new FakeDb()
    const repository = createRepository(db)

    await repository.findByExecutionRequestForUser('execution-1', 'user-1')
    expect(db.lastQuery).toContain('execution_request_id = $1 AND user_id = $2')
    expect(db.lastValues).toEqual(['execution-1', 'user-1'])

    const attempts = await repository.listRecoverableForUser('user-1', 500)
    expect(db.lastQuery).toContain('status = ANY($2::text[])')
    expect(db.lastValues[0]).toBe('user-1')
    expect(db.lastValues[2]).toBe(100)
    expect(attempts[0]?.status).toBe('prepared')
  })

  test('uses row locking for a caller-owned recovery transaction', async () => {
    const db = new FakeDb()
    const repository = createRepository(db)

    await repository.claimNextForRecovery()

    expect(db.lastQuery).toContain('FOR UPDATE SKIP LOCKED')
    expect(db.lastQuery).toContain('status = ANY($1::text[])')
  })

  test('updates only from an allowed prior status', async () => {
    const db = new FakeDb()
    const repository = createRepository(db)

    await repository.updateStatusForUser('attempt-1', 'user-1', 'submitted', {
      txHash: `0x${'b'.repeat(64)}`,
    })
    expect(db.lastQuery).toContain('status = ANY($9::text[])')
    expect(db.lastValues[2]).toBe('submitted')
    expect(db.lastValues[3]).toBe(`0x${'b'.repeat(64)}`)
  })
})
