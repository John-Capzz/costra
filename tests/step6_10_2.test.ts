import { describe, expect, test } from 'bun:test'
import { UnavailableError } from '../server/errors'
import { executeArcUsdcTransfer } from '../server/services/arc-execution'
import { ArcAdapter } from '../src/lib/arc-adapter'

type FakeTaskRow = Record<string, unknown>
type FakeExecutionRow = Record<string, unknown>

function taskRow(reservedSpend = '0.000000'): FakeTaskRow {
  const now = new Date()
  return {
    id: 'task-6-10-2', agent_id: 'agent-6-10-2', plan_id: 'plan-6-10-2',
    description: 'Ambiguous submission test', network: 'arc-testnet', currency: 'USDC',
    status: 'pending', lifecycle_status: 'planned', budget: '0.010000', estimated: '0.004000',
    current_spend: '0.000000', reserved_spend: reservedSpend, spending_mode: 'guarded',
    result: null, idempotency_key: null, created_at: now, updated_at: now,
  }
}

function executionRow(idempotencyKey: string, reservedAmount: string): FakeExecutionRow {
  const now = new Date()
  return {
    id: 'execution-6-10-2', user_id: 'user-6-10-2', agent_id: 'agent-6-10-2',
    task_id: 'task-6-10-2', plan_id: 'plan-6-10-2', amount: '0.002000',
    reserved_amount: reservedAmount, currency: 'USDC', network: 'arc-testnet',
    destination: `0x${'4'.repeat(40)}`, mode: 'guarded', status: 'approved',
    idempotency_key: idempotencyKey, tx_hash: null, created_at: now, updated_at: now,
  }
}

function attemptRow(values: readonly unknown[]): FakeExecutionRow {
  const now = new Date()
  return {
    id: 'attempt-6-10-2', execution_request_id: String(values[0]), user_id: String(values[1]),
    task_id: String(values[2]), chain_id: String(values[3]), token_address: String(values[4]),
    sender_address: String(values[5]), destination_address: String(values[6]),
    amount_base_units: '2000', reserved_amount: String(values[8]), nonce: values[9] ?? null,
    intent_hash: String(values[10]), tx_hash: null, status: 'prepared', last_error: null,
    recovery_metadata: values[11] ?? null, created_at: now, updated_at: now,
    broadcast_at: null, resolved_at: null,
  }
}

class FakeDatabase {
  task = taskRow()
  execution: FakeExecutionRow | null = null
  transactions: FakeExecutionRow[] = []
  attempts: FakeExecutionRow[] = []
  attemptInsertError: unknown = null
  attemptStatusUpdateError: unknown = null
  transactionInsertError: unknown = null
  commitErrorOnCount: number | null = null
  releaseCalls = 0
  beginCount = 0
  commitCount = 0
  rollbackCount = 0
  private transactionSnapshot: { task: FakeTaskRow; execution: FakeExecutionRow | null; attempts: FakeExecutionRow[]; transactions: FakeExecutionRow[] } | null = null

  async connect() {
    return this
  }

  release() {}

  async query<T extends Record<string, unknown>>(text: string, values: readonly unknown[] = []): Promise<{ rows: T[] }> {
    if (text === 'BEGIN') this.beginCount += 1
    if (text === 'COMMIT') this.commitCount += 1
    if (text === 'ROLLBACK') this.rollbackCount += 1
    if (text === 'BEGIN') {
      this.transactionSnapshot = {
        task: this.task, execution: this.execution, attempts: [...this.attempts], transactions: [...this.transactions],
      }
      return { rows: [] }
    }
    if (text === 'COMMIT') {
      if (this.commitErrorOnCount === this.commitCount) throw new Error('commit outcome is unknown')
      this.transactionSnapshot = null
      return { rows: [] }
    }
    if (text === 'ROLLBACK') {
      if (this.transactionSnapshot) {
        this.task = this.transactionSnapshot.task
        this.execution = this.transactionSnapshot.execution
        this.attempts = this.transactionSnapshot.attempts
        this.transactions = this.transactionSnapshot.transactions
        this.transactionSnapshot = null
      }
      return { rows: [] }
    }

    if (text.includes('FROM tasks AS t') && text.includes('LIMIT 1')) {
      return { rows: [this.task as T] }
    }
    if (text.includes('FROM execution_requests WHERE user_id = $1 AND idempotency_key = $2')) {
      const key = String(values[1])
      return { rows: this.execution?.idempotency_key === key ? [this.execution as T] : [] }
    }
    if (text.includes('FROM execution_requests AS er')) {
      return { rows: this.execution ? [this.execution as T] : [] }
    }
    if (text.includes('FROM transactions AS tr') && text.includes('tr.idempotency_key = $3')) {
      const key = String(values[2])
      return { rows: this.transactions.filter((row) => row.idempotency_key === key) as T[] }
    }
    if (text.includes('SET reserved_spend = t.reserved_spend + $3')) {
      const amount = Number(values[2])
      const available = Number(this.task.budget) - Number(this.task.current_spend) - Number(this.task.reserved_spend)
      if (amount <= available) {
        this.task = taskRow((Number(this.task.reserved_spend) + amount).toFixed(6))
        return { rows: [this.task as T] }
      }
      return { rows: [] }
    }
    if (text.includes('SET reserved_spend = t.reserved_spend - $3')) {
      this.releaseCalls += 1
      return { rows: [] }
    }
    if (text.includes('INSERT INTO execution_requests')) {
      const key = String(values[7])
      this.execution = executionRow(key, String(values[5]))
      return { rows: [this.execution as T] }
    }
    if (text.includes('INSERT INTO transactions')) {
      if (this.transactionInsertError) throw this.transactionInsertError
      const transaction: FakeExecutionRow = {
        id: 'transaction-6-10-2', task_id: String(values[0]), tx_hash: String(values[2]),
        network: 'arc-testnet', from_addr: String(values[3]), to_addr: String(values[4]),
        value: String(values[5]), currency: 'USDC', gas_usdc: null, status: String(values[7]),
        block_number: null, confirmed_at: null, created_at: new Date(), execution_mode: String(values[10]),
        idempotency_key: String(values[11]),
      }
      this.transactions.push(transaction)
      return { rows: [transaction as T] }
    }
    if (text.includes('FROM execution_submission_attempts')) {
      return { rows: this.attempts as T[] }
    }
    if (text.includes('INSERT INTO execution_submission_attempts')) {
      if (this.attemptInsertError) throw this.attemptInsertError
      const attempt = attemptRow(values)
      this.attempts.push(attempt)
      return { rows: [attempt as T] }
    }
    if (text.includes('UPDATE execution_submission_attempts')) {
      if (this.attemptStatusUpdateError) throw this.attemptStatusUpdateError
      const attempt = this.attempts.find((row) => row.id === String(values[0]))
      if (!attempt || attempt.user_id !== String(values[1])) return { rows: [] }
      attempt.status = String(values[2])
      if (values[3] !== null && values[3] !== undefined) attempt.tx_hash = String(values[3])
      attempt.last_error = values[4] ?? attempt.last_error
      return { rows: [attempt as T] }
    }
    if (text.includes("UPDATE execution_requests SET status = 'submitted'")) {
      if (!this.execution || this.execution.id !== String(values[0]) || this.execution.user_id !== String(values[1])) {
        return { rows: [] }
      }
      this.execution.status = 'submitted'
      this.execution.tx_hash = String(values[2])
      return { rows: [this.execution as T] }
    }
    throw new Error(`Unexpected fake query: ${text}`)
  }
}

class AmbiguousArcAdapter extends ArcAdapter {
  submissions = 0
  commitCountAtSubmission = 0

  constructor(private readonly database?: FakeDatabase) {
    super()
  }

  override executionFeeReserveUsdc(): string { return '0.006000' }
  override getExecutionAddress(): `0x${string}` { return `0x${'3'.repeat(40)}` }

  override async submitUsdcTransfer(): Promise<`0x${string}`> {
    this.submissions += 1
    this.commitCountAtSubmission = this.database?.commitCount ?? 0
    throw new Error('RPC response lost after submission may have been broadcast')
  }
}

class SuccessfulArcAdapter extends ArcAdapter {
  submissions = 0
  commitCountAtSubmission = 0

  constructor(private readonly database: FakeDatabase) {
    super()
  }

  override executionFeeReserveUsdc(): string { return '0.006000' }
  override getExecutionAddress(): `0x${string}` { return `0x${'3'.repeat(40)}` }

  override async submitUsdcTransfer(): Promise<`0x${string}`> {
    this.submissions += 1
    this.commitCountAtSubmission = this.database.commitCount
    return `0x${'a'.repeat(64)}`
  }
}

function request(idempotencyKey: string) {
  return {
    userId: 'user-6-10-2', agentId: 'agent-6-10-2', taskId: 'task-6-10-2', planId: 'plan-6-10-2',
    amount: '0.002000', currency: 'USDC' as const, destination: `0x${'4'.repeat(40)}`,
    network: 'Arc Testnet' as const, mode: 'guarded' as const, idempotencyKey,
  }
}

async function expectUnknownOutcome(operation: Promise<unknown>) {
  await expect(operation).rejects.toBeInstanceOf(UnavailableError)
}

describe('Phase 6.10 ambiguous Arc submission handling', () => {
  test('keeps the reservation and does not fabricate a transaction when submission throws', async () => {
    const db = new FakeDatabase()
    const adapter = new AmbiguousArcAdapter(db)

    await expectUnknownOutcome(executeArcUsdcTransfer(db, adapter, request('ambiguous-1')))

    expect(adapter.submissions).toBe(1)
    expect(db.task.reserved_spend).toBe('0.008000')
    expect(db.releaseCalls).toBe(0)
    expect(db.execution?.status).toBe('approved')
    expect(db.execution?.tx_hash).toBeNull()
    expect(db.transactions).toHaveLength(0)
    expect(db.attempts).toHaveLength(1)
    expect(db.attempts[0]?.status).toBe('broadcast_unknown')
    expect(db.attempts[0]?.chain_id).toBe('5042002')
    expect(adapter.commitCountAtSubmission).toBe(1)
  })

  test('rolls back reservation, execution request, and attempt before the adapter is called', async () => {
    const db = new FakeDatabase()
    db.attemptInsertError = new Error('attempt insert failed')
    const adapter = new AmbiguousArcAdapter(db)

    await expect(executeArcUsdcTransfer(db, adapter, request('attempt-rollback'))).rejects.toThrow('attempt insert failed')

    expect(db.task.reserved_spend).toBe('0.000000')
    expect(db.execution).toBeNull()
    expect(db.attempts).toHaveLength(0)
    expect(adapter.submissions).toBe(0)
    expect(db.commitCount).toBe(0)
    expect(db.rollbackCount).toBe(1)
  })

  test('persists the transaction, submitted attempt, and execution state atomically after a successful adapter return', async () => {
    const db = new FakeDatabase()
    const adapter = new SuccessfulArcAdapter(db)

    const result = await executeArcUsdcTransfer(db, adapter, request('submitted-success'))

    expect(result.duplicate).toBe(false)
    expect(result.transaction?.txHash).toBe(`0x${'a'.repeat(64)}`)
    expect(db.transactions).toHaveLength(1)
    expect(db.attempts[0]?.status).toBe('submitted')
    expect(db.attempts[0]?.tx_hash).toBe(`0x${'a'.repeat(64)}`)
    expect(db.execution?.status).toBe('submitted')
    expect(db.execution?.tx_hash).toBe(`0x${'a'.repeat(64)}`)
    expect(adapter.submissions).toBe(1)
    expect(adapter.commitCountAtSubmission).toBe(1)
    expect(db.commitCount).toBe(2)
  })

  test('does not resubmit or release spend when hash persistence fails', async () => {
    const db = new FakeDatabase()
    db.transactionInsertError = new Error('transaction persistence failed')
    const adapter = new SuccessfulArcAdapter(db)

    await expect(executeArcUsdcTransfer(db, adapter, request('persistence-failure')))
      .rejects.toBeInstanceOf(UnavailableError)

    expect(adapter.submissions).toBe(1)
    expect(db.task.reserved_spend).toBe('0.008000')
    expect(db.execution?.status).toBe('approved')
    expect(db.execution?.tx_hash).toBeNull()
    expect(db.attempts[0]?.status).toBe('prepared')
    expect(db.transactions).toHaveLength(0)
    expect(db.rollbackCount).toBe(1)
  })

  test('surfaces an unavailable error when outcome persistence commit is ambiguous', async () => {
    const db = new FakeDatabase()
    db.commitErrorOnCount = 2
    const adapter = new SuccessfulArcAdapter(db)

    await expect(executeArcUsdcTransfer(db, adapter, request('persistence-commit-ambiguous')))
      .rejects.toBeInstanceOf(UnavailableError)

    expect(adapter.submissions).toBe(1)
    expect(db.task.reserved_spend).toBe('0.008000')
  })

  test('same-key retry does not submit a second transaction', async () => {
    const db = new FakeDatabase()
    const adapter = new AmbiguousArcAdapter(db)
    const input = request('ambiguous-same-key')

    await expectUnknownOutcome(executeArcUsdcTransfer(db, adapter, input))
    await expectUnknownOutcome(executeArcUsdcTransfer(db, adapter, input))

    expect(adapter.submissions).toBe(1)
    expect(db.task.reserved_spend).toBe('0.008000')
    expect(db.releaseCalls).toBe(0)
    expect(db.attempts).toHaveLength(1)
  })

  test('different-key retry cannot bypass the unresolved reservation', async () => {
    const db = new FakeDatabase()
    const adapter = new AmbiguousArcAdapter(db)

    await expectUnknownOutcome(executeArcUsdcTransfer(db, adapter, request('ambiguous-first')))
    await expect(executeArcUsdcTransfer(db, adapter, request('ambiguous-second')))
      .rejects.toMatchObject({ code: 'conflict', statusCode: 409 })

    expect(adapter.submissions).toBe(1)
    expect(db.task.reserved_spend).toBe('0.008000')
    expect(db.releaseCalls).toBe(0)
    expect(db.attempts).toHaveLength(1)
  })

  test('does not classify a generic adapter error as a definite pre-broadcast failure', async () => {
    const db = new FakeDatabase()
    const adapter = new AmbiguousArcAdapter(db)

    await expectUnknownOutcome(executeArcUsdcTransfer(db, adapter, request('ambiguous-classification')))

    expect(db.releaseCalls).toBe(0)
    expect(db.execution?.status).toBe('approved')
  })
})
