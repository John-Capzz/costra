import { describe, expect, test } from 'bun:test'
import {
  ARC_TESTNET_CHAIN_ID,
  ARC_TESTNET_USDC_ADDRESS,
  ArcAdapter,
  type ArcReceiptVerification,
} from '../src/lib/arc-adapter'
import { buildExecutionIntent } from '../server/services/execution-intent'
import { buildPersistedArcReceiptExpectation, trackArcUsdcTransaction } from '../server/services/arc-execution'
import type { ExecutionRequestRecord, ExecutionSubmissionAttemptRecord } from '../server/repositories/types'

const execution: ExecutionRequestRecord = {
  id: 'execution-1', userId: 'user-1', agentId: 'agent-1', taskId: 'task-1', planId: 'plan-1',
  amount: '1.000000', reservedAmount: '1.006000', currency: 'USDC', network: 'arc-testnet',
  destination: `0x${'2'.repeat(40)}`, mode: 'guarded', status: 'approved', idempotencyKey: 'key-1',
  txHash: `0x${'a'.repeat(64)}`, createdAt: new Date(0), updatedAt: new Date(0),
}
const sender = `0x${'1'.repeat(40)}`

function persistedAttempt(): ExecutionSubmissionAttemptRecord {
  const canonical = buildExecutionIntent(execution, sender, ARC_TESTNET_USDC_ADDRESS)
  return {
    id: 'attempt-1', executionRequestId: execution.id, userId: execution.userId, taskId: execution.taskId,
    chainId: ARC_TESTNET_CHAIN_ID, tokenAddress: ARC_TESTNET_USDC_ADDRESS, senderAddress: sender,
    destinationAddress: execution.destination, amountBaseUnits: canonical.intent.amountBaseUnits,
    reservedAmount: canonical.intent.reservedAmount, nonce: null, intentHash: canonical.intentHash,
    txHash: execution.txHash, status: 'submitted', lastError: null, recoveryMetadata: null,
    createdAt: new Date(0), updatedAt: new Date(0), broadcastAt: new Date(0), resolvedAt: null,
  }
}

describe('persisted Arc receipt expectations', () => {
  test('derives every verifier field from the persisted request and attempt', () => {
    const expectation = buildPersistedArcReceiptExpectation(execution, persistedAttempt())
    expect(expectation).toEqual({
      chainId: ARC_TESTNET_CHAIN_ID,
      tokenAddress: ARC_TESTNET_USDC_ADDRESS,
      senderAddress: sender,
      destinationAddress: execution.destination,
      amountBaseUnits: '1000000',
    })
  })

  test('rejects an inconsistent persisted payment record before verification', () => {
    const attempt = persistedAttempt()
    attempt.destinationAddress = `0x${'3'.repeat(40)}`
    expect(() => buildPersistedArcReceiptExpectation(execution, attempt)).toThrow('inconsistent')
  })
})

class SettlementFakeDatabase {
  task = {
    id: execution.taskId, agent_id: execution.agentId, plan_id: execution.planId,
    description: 'settlement test', network: 'arc-testnet', currency: 'USDC', status: 'pending',
    lifecycle_status: 'planned', budget: '5.000000', estimated: '1.000000', current_spend: '0.000000',
    reserved_spend: '1.006000', spending_mode: 'guarded', result: null, idempotency_key: null,
    created_at: new Date(0), updated_at: new Date(0),
  }
  executionRow = {
    id: execution.id, user_id: execution.userId, agent_id: execution.agentId, task_id: execution.taskId,
    plan_id: execution.planId, amount: execution.amount, reserved_amount: execution.reservedAmount,
    currency: execution.currency, network: execution.network, destination: execution.destination,
    mode: execution.mode, status: 'submitted', idempotency_key: execution.idempotencyKey,
    tx_hash: execution.txHash, created_at: new Date(0), updated_at: new Date(0),
  }
  attemptRow = (() => {
    const attempt = persistedAttempt()
    return {
      id: attempt.id, execution_request_id: attempt.executionRequestId, user_id: attempt.userId,
      task_id: attempt.taskId, chain_id: String(attempt.chainId), token_address: attempt.tokenAddress,
      sender_address: attempt.senderAddress, destination_address: attempt.destinationAddress,
      amount_base_units: attempt.amountBaseUnits, reserved_amount: attempt.reservedAmount,
      nonce: null, intent_hash: attempt.intentHash, tx_hash: attempt.txHash, status: 'submitted',
      last_error: null, recovery_metadata: null, created_at: new Date(0), updated_at: new Date(0),
      broadcast_at: new Date(0), resolved_at: null,
    }
  })()
  transactionRow = {
    id: 'transaction-1', task_id: execution.taskId, user_id: execution.userId,
    tx_hash: execution.txHash, network: 'arc-testnet', from_addr: sender,
    to_addr: execution.destination, value: execution.amount, currency: 'USDC', gas_usdc: null,
    status: 'pending', block_number: null, confirmed_at: null, created_at: new Date(0),
    execution_mode: 'real', idempotency_key: execution.idempotencyKey,
  }
  releaseCalls = 0
  commitCount = 0
  failTaskSettlement = false
  throwTaskSettlement = false
  failLifecycleTransition = false
  failEventInsert = false
  failTransactionUpdate = false
  failExecutionUpdate = false
  failAttemptUpdate = false
  eventInsertCalls = 0
  eventRow: Record<string, unknown> | null = null
  private snapshot: {
    task: typeof this.task
    execution: typeof this.executionRow
    attempt: typeof this.attemptRow
    transaction: typeof this.transactionRow
    event: Record<string, unknown> | null
  } | null = null

  async connect() { return this }
  release() {}

  async query<T extends Record<string, unknown>>(text: string, values: readonly unknown[] = []): Promise<{ rows: T[] }> {
    if (text === 'BEGIN') {
      this.snapshot = {
        task: { ...this.task },
        execution: { ...this.executionRow },
        attempt: { ...this.attemptRow },
        transaction: { ...this.transactionRow },
        event: this.eventRow ? { ...this.eventRow } : null,
      }
      return { rows: [] }
    }
    if (text === 'COMMIT') { this.commitCount += 1; this.snapshot = null; return { rows: [] } }
    if (text === 'ROLLBACK') {
      if (this.snapshot) {
        this.task = this.snapshot.task; this.executionRow = this.snapshot.execution
        this.attemptRow = this.snapshot.attempt; this.transactionRow = this.snapshot.transaction
        this.eventRow = this.snapshot.event
        this.snapshot = null
      }
      return { rows: [] }
    }
    if (text.includes('FROM transactions AS tr')) return { rows: [this.transactionRow as T] }
    if (text.includes('FROM execution_requests WHERE user_id = $1 AND tx_hash = $2')) return { rows: [this.executionRow as T] }
    if (text.includes('FROM execution_requests AS er')) return { rows: [this.executionRow as T] }
    if (text.includes('FROM execution_submission_attempts')) return { rows: [this.attemptRow as T] }
    if (text.includes('UPDATE transactions AS tr')) {
      if (this.failTransactionUpdate) return { rows: [] }
      this.transactionRow.status = String(values[2]); this.transactionRow.gas_usdc = values[3] as string | null
      this.transactionRow.block_number = values[4] as string | null; return { rows: [this.transactionRow as T] }
    }
    if (text.includes('SET reserved_spend = t.reserved_spend - $3')) {
      if (this.throwTaskSettlement) throw new Error('task settlement failed')
      if (this.failTaskSettlement) return { rows: [] }
      if (this.releaseCalls > 0) return { rows: [] }
      this.task.reserved_spend = '0.000000'; this.task.current_spend = String(values[3] ?? '0.000000');
      this.releaseCalls += 1; return { rows: [this.task as T] }
    }
    if (text.includes('SET lifecycle_status = $3')) {
      if (this.failLifecycleTransition) return { rows: [] }
      this.task.lifecycle_status = String(values[2])
      this.task.status = String(values[2])
      return { rows: [this.task as T] }
    }
    if (text.includes('FROM execution_events')) return { rows: this.eventRow ? [this.eventRow as T] : [] }
    if (text.includes('INSERT INTO execution_events')) {
      this.eventInsertCalls += 1
      if (this.failEventInsert) return { rows: [] }
      this.eventRow = {
        id: 'event-blocked', task_id: String(values[0]), type: String(values[2]), timestamp: new Date(0),
        cost: values[3] as string | null, currency: 'USDC', description: values[4] as string | null,
        provider: values[5] as string | null, tx_hash: values[6] as string | null,
        metadata: values[7] as Record<string, unknown> | null, idempotency_key: values[8] as string | null,
        execution_mode: values[9] as string,
      }
      return { rows: [this.eventRow as T] }
    }
    if (text.includes('UPDATE execution_requests SET status = $3')) {
      if (this.failExecutionUpdate) return { rows: [] }
      this.executionRow.status = String(values[2]); return { rows: [this.executionRow as T] }
    }
    if (text.includes('UPDATE execution_submission_attempts')) {
      if (this.failAttemptUpdate) return { rows: [] }
      this.attemptRow.status = String(values[2]); this.attemptRow.resolved_at = new Date(0)
      return { rows: [this.attemptRow as T] }
    }
    throw new Error(`Unexpected settlement query: ${text}`)
  }
}

class VerifiedSettlementAdapter extends ArcAdapter {
  constructor(private readonly result: ArcReceiptVerification) { super() }
  override async verifyUsdcTransferReceipt(): Promise<ArcReceiptVerification> { return this.result }
}

function verifiedResult(amountBaseUnits = 1_000_000n, feeUsdc = '0.001000'): ArcReceiptVerification {
  return {
    kind: 'verified',
    receipt: { hash: execution.txHash as `0x${string}`, status: 'success', blockNumber: '1', gasUsed: '1', effectiveGasPrice: '1', feeUsdc },
    transfer: { tokenAddress: ARC_TESTNET_USDC_ADDRESS.toLowerCase(), senderAddress: sender, destinationAddress: execution.destination, amountBaseUnits },
  }
}

function configurePayment(
  db: SettlementFakeDatabase,
  amount: string,
  reservedAmount: string,
  budget: string,
): void {
  const configuredExecution = { ...execution, amount, reservedAmount, status: 'approved' as const }
  const canonical = buildExecutionIntent(configuredExecution, sender, ARC_TESTNET_USDC_ADDRESS)
  db.executionRow.amount = amount
  db.executionRow.reserved_amount = reservedAmount
  db.task.budget = budget
  db.task.reserved_spend = reservedAmount
  db.attemptRow.amount_base_units = canonical.intent.amountBaseUnits
  db.attemptRow.reserved_amount = canonical.intent.reservedAmount
  db.attemptRow.intent_hash = canonical.intentHash
  db.transactionRow.value = amount
}

describe('trackArcUsdcTransaction settlement associations', () => {
  test('preserves actual cost above the reservation without capping it', async () => {
    const db = new SettlementFakeDatabase()
    configurePayment(db, '5.000000', '5.000000', '10.000000')
    const result = await trackArcUsdcTransaction(db, new VerifiedSettlementAdapter(verifiedResult(5_000_000n, '0.400000')), {
      userId: execution.userId, txHash: execution.txHash as `0x${string}`,
    })
    expect(result.status).toBe('success')
    expect(db.task.current_spend).toBe('5.400000')
    expect(db.task.reserved_spend).toBe('0.000000')
    expect(db.task.lifecycle_status).toBe('planned')
    expect(db.eventInsertCalls).toBe(0)
  })

  test('blocks the task and writes one exact overrun event when actual cost exceeds budget', async () => {
    const db = new SettlementFakeDatabase()
    configurePayment(db, '5.000000', '5.000000', '5.000000')
    await trackArcUsdcTransaction(db, new VerifiedSettlementAdapter(verifiedResult(5_000_000n, '0.400000')), {
      userId: execution.userId, txHash: execution.txHash as `0x${string}`,
    })
    expect(db.task.current_spend).toBe('5.400000')
    expect(db.task.reserved_spend).toBe('0.000000')
    expect(db.task.lifecycle_status).toBe('blocked')
    expect(db.task.status).toBe('blocked')
    expect(db.eventInsertCalls).toBe(1)
    expect(db.eventRow?.type).toBe('SPEND_BLOCKED')
    expect(db.eventRow?.cost).toBe('0.400000')
    expect((db.eventRow?.metadata as { overrun?: string }).overrun).toBe('0.400000')
  })

  test('does not block or emit an event at the exact task budget', async () => {
    const db = new SettlementFakeDatabase()
    configurePayment(db, '5.000000', '5.000000', '5.000000')
    await trackArcUsdcTransaction(db, new VerifiedSettlementAdapter(verifiedResult(5_000_000n, '0.000000')), {
      userId: execution.userId, txHash: execution.txHash as `0x${string}`,
    })
    expect(db.task.current_spend).toBe('5.000000')
    expect(db.task.reserved_spend).toBe('0.000000')
    expect(db.task.lifecycle_status).toBe('planned')
    expect(db.eventInsertCalls).toBe(0)
  })

  test('does not duplicate overrun accounting, transition, or event on repeated tracking', async () => {
    const db = new SettlementFakeDatabase()
    configurePayment(db, '5.000000', '5.000000', '5.000000')
    const adapter = new VerifiedSettlementAdapter(verifiedResult(5_000_000n, '0.400000'))
    await trackArcUsdcTransaction(db, adapter, { userId: execution.userId, txHash: execution.txHash as `0x${string}` })
    const firstEvent = db.eventRow
    const firstInsertCount = db.eventInsertCalls
    const result = await trackArcUsdcTransaction(db, adapter, { userId: execution.userId, txHash: execution.txHash as `0x${string}` })
    expect(result.status).toBe('success')
    expect(db.task.current_spend).toBe('5.400000')
    expect(db.task.reserved_spend).toBe('0.000000')
    expect(db.eventInsertCalls).toBe(firstInsertCount)
    expect(db.eventRow).toBe(firstEvent)
  })

  test('rolls back accounting when blocking the over-budget task fails', async () => {
    const db = new SettlementFakeDatabase()
    configurePayment(db, '5.000000', '5.000000', '5.000000')
    db.failLifecycleTransition = true
    await expect(trackArcUsdcTransaction(db, new VerifiedSettlementAdapter(verifiedResult(5_000_000n, '0.400000')), {
      userId: execution.userId, txHash: execution.txHash as `0x${string}`,
    })).rejects.toThrow('could not be blocked')
    expect(db.transactionRow.status).toBe('pending')
    expect(db.executionRow.status).toBe('submitted')
    expect(db.attemptRow.status).toBe('submitted')
    expect(db.task.current_spend).toBe('0.000000')
    expect(db.task.reserved_spend).toBe('5.000000')
    expect(db.task.lifecycle_status).toBe('planned')
    expect(db.eventRow).toBeNull()
  })

  test('rolls back accounting and blocking when the over-budget event fails', async () => {
    const db = new SettlementFakeDatabase()
    configurePayment(db, '5.000000', '5.000000', '5.000000')
    db.failEventInsert = true
    await expect(trackArcUsdcTransaction(db, new VerifiedSettlementAdapter(verifiedResult(5_000_000n, '0.400000')), {
      userId: execution.userId, txHash: execution.txHash as `0x${string}`,
    })).rejects.toThrow('over-budget event')
    expect(db.transactionRow.status).toBe('pending')
    expect(db.executionRow.status).toBe('submitted')
    expect(db.attemptRow.status).toBe('submitted')
    expect(db.task.current_spend).toBe('0.000000')
    expect(db.task.reserved_spend).toBe('5.000000')
    expect(db.task.lifecycle_status).toBe('planned')
    expect(db.eventRow).toBeNull()
  })

  test('rolls back a persisted SPEND_BLOCKED event when a later settlement update fails', async () => {
    const db = new SettlementFakeDatabase()
    configurePayment(db, '5.000000', '5.000000', '5.000000')
    db.failExecutionUpdate = true
    await expect(trackArcUsdcTransaction(db, new VerifiedSettlementAdapter(verifiedResult(5_000_000n, '0.400000')), {
      userId: execution.userId, txHash: execution.txHash as `0x${string}`,
    })).rejects.toThrow('execution status')
    expect(db.transactionRow.status).toBe('pending')
    expect(db.executionRow.status).toBe('submitted')
    expect(db.attemptRow.status).toBe('submitted')
    expect(db.task.current_spend).toBe('0.000000')
    expect(db.task.reserved_spend).toBe('5.000000')
    expect(db.task.lifecycle_status).toBe('planned')
    expect(db.task.status).toBe('pending')
    expect(db.eventInsertCalls).toBe(1)
    expect(db.eventRow).toBeNull()
  })

  test('settles through the service only when persisted associations and amount match', async () => {
    const db = new SettlementFakeDatabase()
    const result = await trackArcUsdcTransaction(db, new VerifiedSettlementAdapter(verifiedResult()), {
      userId: execution.userId, txHash: execution.txHash as `0x${string}`,
    })
    expect(result.status).toBe('success')
    expect(db.executionRow.status).toBe('confirmed')
    expect(db.attemptRow.status).toBe('confirmed')
    expect(db.task.reserved_spend).toBe('0.000000')
    expect(db.commitCount).toBe(2)
  })

  test('rejects a mismatched transaction task before releasing a reverted reservation', async () => {
    const db = new SettlementFakeDatabase()
    db.transactionRow.task_id = 'another-task'
    const reverted: ArcReceiptVerification = {
      kind: 'reverted',
      receipt: { hash: execution.txHash as `0x${string}`, status: 'failed', blockNumber: '1', gasUsed: '1', effectiveGasPrice: '1', feeUsdc: '0.001000' },
    }
    await expect(trackArcUsdcTransaction(db, new VerifiedSettlementAdapter(reverted), {
      userId: execution.userId, txHash: execution.txHash as `0x${string}`,
    })).rejects.toThrow('same payment')
    expect(db.transactionRow.status).toBe('pending')
    expect(db.executionRow.status).toBe('submitted')
    expect(db.attemptRow.status).toBe('submitted')
    expect(db.releaseCalls).toBe(0)
    expect(db.task.reserved_spend).toBe('1.006000')
    expect(db.task.current_spend).toBe('0.000000')
  })

  test('rejects a transaction amount that differs from the canonical attempt amount', async () => {
    const db = new SettlementFakeDatabase()
    db.transactionRow.value = '1.000001'
    await expect(trackArcUsdcTransaction(db, new VerifiedSettlementAdapter(verifiedResult()), {
      userId: execution.userId, txHash: execution.txHash as `0x${string}`,
    })).rejects.toThrow('transaction amount')
    expect(db.transactionRow.status).toBe('pending')
    expect(db.executionRow.status).toBe('submitted')
    expect(db.attemptRow.status).toBe('submitted')
    expect(db.task.reserved_spend).toBe('1.006000')
    expect(db.task.current_spend).toBe('0.000000')
  })

  test('rejects an attempt tied to another execution request', async () => {
    const db = new SettlementFakeDatabase()
    db.attemptRow.execution_request_id = 'other-execution'
    await expect(trackArcUsdcTransaction(db, new VerifiedSettlementAdapter(verifiedResult()), {
      userId: execution.userId, txHash: execution.txHash as `0x${string}`,
    })).rejects.toThrow('could not be verified')
    expect(db.transactionRow.status).toBe('pending')
    expect(db.executionRow.status).toBe('submitted')
    expect(db.attemptRow.status).toBe('submitted')
    expect(db.releaseCalls).toBe(0)
    expect(db.task.reserved_spend).toBe('1.006000')
    expect(db.task.current_spend).toBe('0.000000')
  })

  test('rejects an attempt tied to another task without changing financial state', async () => {
    const db = new SettlementFakeDatabase()
    db.attemptRow.task_id = 'another-task'
    await expect(trackArcUsdcTransaction(db, new VerifiedSettlementAdapter(verifiedResult()), {
      userId: execution.userId, txHash: execution.txHash as `0x${string}`,
    })).rejects.toThrow('inconsistent')
    expect(db.transactionRow.status).toBe('pending')
    expect(db.executionRow.status).toBe('submitted')
    expect(db.attemptRow.status).toBe('submitted')
    expect(db.task.reserved_spend).toBe('1.006000')
    expect(db.task.current_spend).toBe('0.000000')
    expect(db.releaseCalls).toBe(0)
  })

  test('rejects a cross-user settlement association without changing financial state', async () => {
    const db = new SettlementFakeDatabase()
    db.transactionRow.user_id = 'another-user'
    await expect(trackArcUsdcTransaction(db, new VerifiedSettlementAdapter(verifiedResult()), {
      userId: execution.userId, txHash: execution.txHash as `0x${string}`,
    })).rejects.toThrow('same payment')
    expect(db.transactionRow.status).toBe('pending')
    expect(db.executionRow.status).toBe('submitted')
    expect(db.attemptRow.status).toBe('submitted')
    expect(db.task.reserved_spend).toBe('1.006000')
    expect(db.task.current_spend).toBe('0.000000')
    expect(db.releaseCalls).toBe(0)
  })

  test('rejects a transaction hash mismatch during final locking', async () => {
    const db = new SettlementFakeDatabase()
    db.transactionRow.tx_hash = `0x${'b'.repeat(64)}`
    await expect(trackArcUsdcTransaction(db, new VerifiedSettlementAdapter(verifiedResult()), {
      userId: execution.userId, txHash: execution.txHash as `0x${string}`,
    })).rejects.toThrow('transaction identity')
    expect(db.transactionRow.status).toBe('pending')
    expect(db.executionRow.status).toBe('submitted')
    expect(db.attemptRow.status).toBe('submitted')
    expect(db.task.reserved_spend).toBe('1.006000')
    expect(db.task.current_spend).toBe('0.000000')
  })

  test('rejects a conflicting chain ID before settlement', async () => {
    const db = new SettlementFakeDatabase()
    db.attemptRow.chain_id = '1'
    await expect(trackArcUsdcTransaction(db, new VerifiedSettlementAdapter(verifiedResult()), {
      userId: execution.userId, txHash: execution.txHash as `0x${string}`,
    })).rejects.toThrow('inconsistent')
    expect(db.task.reserved_spend).toBe('1.006000')
    expect(db.task.current_spend).toBe('0.000000')
    expect(db.releaseCalls).toBe(0)
  })

  test('rejects a conflicting token address before settlement', async () => {
    const db = new SettlementFakeDatabase()
    db.attemptRow.token_address = `0x${'4'.repeat(40)}`
    await expect(trackArcUsdcTransaction(db, new VerifiedSettlementAdapter(verifiedResult()), {
      userId: execution.userId, txHash: execution.txHash as `0x${string}`,
    })).rejects.toThrow('configured Arc Testnet USDC token')
    expect(db.task.reserved_spend).toBe('1.006000')
    expect(db.releaseCalls).toBe(0)
    expect(db.task.current_spend).toBe('0.000000')
  })

  test('rolls back when the transaction update affects zero rows', async () => {
    const db = new SettlementFakeDatabase()
    db.failTransactionUpdate = true
    await expect(trackArcUsdcTransaction(db, new VerifiedSettlementAdapter(verifiedResult()), {
      userId: execution.userId, txHash: execution.txHash as `0x${string}`,
    })).rejects.toThrow('transaction settlement')
    expect(db.transactionRow.status).toBe('pending')
    expect(db.executionRow.status).toBe('submitted')
    expect(db.attemptRow.status).toBe('submitted')
    expect(db.task.reserved_spend).toBe('1.006000')
    expect(db.task.current_spend).toBe('0.000000')
  })

  test('rolls back when task accounting affects zero rows', async () => {
    const db = new SettlementFakeDatabase()
    db.failTaskSettlement = true
    await expect(trackArcUsdcTransaction(db, new VerifiedSettlementAdapter(verifiedResult()), {
      userId: execution.userId, txHash: execution.txHash as `0x${string}`,
    })).rejects.toThrow('task reservation could not be settled')
    expect(db.transactionRow.status).toBe('pending')
    expect(db.executionRow.status).toBe('submitted')
    expect(db.attemptRow.status).toBe('submitted')
    expect(db.task.reserved_spend).toBe('1.006000')
    expect(db.releaseCalls).toBe(0)
    expect(db.task.current_spend).toBe('0.000000')
  })

  test('rolls back when execution update affects zero rows', async () => {
    const db = new SettlementFakeDatabase()
    db.failExecutionUpdate = true
    await expect(trackArcUsdcTransaction(db, new VerifiedSettlementAdapter(verifiedResult()), {
      userId: execution.userId, txHash: execution.txHash as `0x${string}`,
    })).rejects.toThrow('execution status')
    expect(db.transactionRow.status).toBe('pending')
    expect(db.executionRow.status).toBe('submitted')
    expect(db.attemptRow.status).toBe('submitted')
    expect(db.task.reserved_spend).toBe('1.006000')
    expect(db.task.current_spend).toBe('0.000000')
  })

  test('rolls back when attempt update affects zero rows', async () => {
    const db = new SettlementFakeDatabase()
    db.failAttemptUpdate = true
    await expect(trackArcUsdcTransaction(db, new VerifiedSettlementAdapter(verifiedResult()), {
      userId: execution.userId, txHash: execution.txHash as `0x${string}`,
    })).rejects.toThrow('submission attempt status')
    expect(db.transactionRow.status).toBe('pending')
    expect(db.executionRow.status).toBe('submitted')
    expect(db.attemptRow.status).toBe('submitted')
    expect(db.task.reserved_spend).toBe('1.006000')
    expect(db.task.current_spend).toBe('0.000000')
  })

  test('reverted amount mismatch preserves the reservation and financial state', async () => {
    const db = new SettlementFakeDatabase()
    db.transactionRow.value = '1.000001'
    const reverted: ArcReceiptVerification = {
      kind: 'reverted',
      receipt: { hash: execution.txHash as `0x${string}`, status: 'failed', blockNumber: '1', gasUsed: '1', effectiveGasPrice: '1', feeUsdc: '0.001000' },
    }
    await expect(trackArcUsdcTransaction(db, new VerifiedSettlementAdapter(reverted), {
      userId: execution.userId, txHash: execution.txHash as `0x${string}`,
    })).rejects.toThrow('transaction amount')
    expect(db.transactionRow.status).toBe('pending')
    expect(db.executionRow.status).toBe('submitted')
    expect(db.attemptRow.status).toBe('submitted')
    expect(db.task.reserved_spend).toBe('1.006000')
    expect(db.releaseCalls).toBe(0)
    expect(db.task.current_spend).toBe('0.000000')
  })

  test('rolls back transaction updates when task settlement fails', async () => {
    const db = new SettlementFakeDatabase()
    db.throwTaskSettlement = true
    await expect(trackArcUsdcTransaction(db, new VerifiedSettlementAdapter(verifiedResult()), {
      userId: execution.userId, txHash: execution.txHash as `0x${string}`,
    })).rejects.toThrow('task settlement failed')
    expect(db.transactionRow.status).toBe('pending')
    expect(db.executionRow.status).toBe('submitted')
    expect(db.attemptRow.status).toBe('submitted')
    expect(db.task.reserved_spend).toBe('1.006000')
    expect(db.task.current_spend).toBe('0.000000')
  })

  test('does not settle an already-confirmed execution again', async () => {
    const db = new SettlementFakeDatabase()
    db.attemptRow.status = 'confirmed'
    db.transactionRow.status = 'success'
    const result = await trackArcUsdcTransaction(db, new VerifiedSettlementAdapter(verifiedResult()), {
      userId: execution.userId, txHash: execution.txHash as `0x${string}`,
    })
    expect(result.status).toBe('success')
    expect(db.commitCount).toBe(1)
    expect(db.releaseCalls).toBe(0)
  })

  test('does not release an already-reverted execution again', async () => {
    const db = new SettlementFakeDatabase()
    db.attemptRow.status = 'reverted'
    db.transactionRow.status = 'failed'
    db.task.reserved_spend = '0.000000'
    const result = await trackArcUsdcTransaction(db, new VerifiedSettlementAdapter({
      kind: 'reverted',
      receipt: { hash: execution.txHash as `0x${string}`, status: 'failed', blockNumber: '1', gasUsed: '1', effectiveGasPrice: '1', feeUsdc: '0.001000' },
    }), {
      userId: execution.userId, txHash: execution.txHash as `0x${string}`,
    })
    expect(result.status).toBe('failed')
    expect(db.releaseCalls).toBe(0)
  })
})
