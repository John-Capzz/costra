import { ConflictError, NotFoundError, UnavailableError } from '../errors'
import { withDatabaseClient, withDatabaseTransaction } from '../db/pool'
import { TaskRepository } from '../repositories/tasks'
import { ExecutionEventRepository } from '../repositories/events'
import { TransactionRepository } from '../repositories/transactions'
import { ExecutionRequestRepository } from '../repositories/execution-requests'
import { createExecutionSubmissionAttemptRepository } from '../repositories/execution-submission-attempts'
import type { ExecutionRequestRecord, ExecutionSubmissionAttemptRecord, Queryable, TransactionRecord } from '../repositories/types'
import type { Pool } from 'pg'
import { ArcAdapter, ARC_TESTNET_USDC_ADDRESS } from '../../src/lib/arc-adapter'
import { validateExecutionRequest, type ExecutionRequest } from '../../src/lib/execution-domain'
import { Money } from '../../src/lib/money'
import { calculateActualExecutionCost } from './reconciliation'
import { validateTransactionHash } from '../validation'
import { buildExecutionIntent, decimalUsdcToBaseUnits } from './execution-intent'

export interface ExecuteArcTransferResult {
  transaction: TransactionRecord | null
  executionId: string
  duplicate: boolean
}

export type ArcReceiptVerifier = Pick<ArcAdapter, 'verifyUsdcTransferReceipt'>
/** The submission surface used by the controlled path; implemented by ArcAdapter and the local simulated adapter. */
export type ArcExecutionSubmitter = Pick<ArcAdapter, 'executionFeeReserveUsdc' | 'getExecutionAddress' | 'submitUsdcTransfer'>

export function buildPersistedArcReceiptExpectation(
  execution: ExecutionRequestRecord,
  attempt: ExecutionSubmissionAttemptRecord,
) {
  if (!['approved', 'submitted', 'confirmed'].includes(execution.status)) {
    throw new UnavailableError('The execution is not eligible for receipt verification.')
  }
  const canonical = buildExecutionIntent(
    execution.status === 'approved' ? execution : { ...execution, status: 'approved' },
    attempt.senderAddress,
    attempt.tokenAddress,
  )
  if (canonical.intentHash.toLowerCase() !== attempt.intentHash.toLowerCase()
    || canonical.intent.executionRequestId !== attempt.executionRequestId
    || canonical.intent.userId !== attempt.userId
    || canonical.intent.taskId !== attempt.taskId
    || canonical.intent.amountBaseUnits !== attempt.amountBaseUnits
    || canonical.intent.reservedAmount !== attempt.reservedAmount
    || canonical.intent.chainId !== attempt.chainId
    || canonical.intent.destinationAddress !== attempt.destinationAddress
    || attempt.chainId !== 5042002
    || attempt.tokenAddress.toLowerCase() !== ARC_TESTNET_USDC_ADDRESS.toLowerCase()) {
    throw new UnavailableError('The persisted execution payment data is inconsistent.')
  }
  return {
    chainId: attempt.chainId,
    tokenAddress: attempt.tokenAddress,
    senderAddress: attempt.senderAddress,
    destinationAddress: attempt.destinationAddress,
    amountBaseUnits: attempt.amountBaseUnits,
  }
}

function sameReceiptExpectation(
  left: ReturnType<typeof buildPersistedArcReceiptExpectation>,
  right: ReturnType<typeof buildPersistedArcReceiptExpectation>,
): boolean {
  return left.chainId === right.chainId
    && left.tokenAddress.toLowerCase() === right.tokenAddress.toLowerCase()
    && left.senderAddress.toLowerCase() === right.senderAddress.toLowerCase()
    && left.destinationAddress.toLowerCase() === right.destinationAddress.toLowerCase()
    && String(left.amountBaseUnits) === String(right.amountBaseUnits)
}

export async function executeArcUsdcTransfer(
  pool: Pick<Pool, 'connect'>,
  adapter: ArcExecutionSubmitter,
  input: ExecutionRequest,
  // 'simulated' is used only with the local simulated adapter so persisted
  // transactions never claim to be real blockchain payments.
  options: { transactionExecutionMode?: 'real' | 'simulated' } = {},
): Promise<ExecuteArcTransferResult> {
  const request = validateExecutionRequest(input)
  if (request.mode !== 'guarded') {
    throw new ConflictError('Only guarded requests can submit through the controlled Arc execution path.')
  }

  const preflight = await withDatabaseClient(pool, async (client) => {
    const db = client as Queryable
    const task = await new TaskRepository(db).findByIdForUser(request.taskId, request.userId)
    if (!task || task.planId !== request.planId) throw new NotFoundError('Task or linked plan was not found.')

    const transactions = new TransactionRepository(db)
    const executions = new ExecutionRequestRepository(db)
    const existingExecution = await executions.findByIdempotencyKeyForUser(request.userId, request.idempotencyKey)
    if (!existingExecution) return { task, duplicate: null }

    if (existingExecution.taskId !== request.taskId
      || existingExecution.planId !== request.planId
      || existingExecution.destination.toLowerCase() !== request.destination.toLowerCase()
      || existingExecution.amount !== request.amount) {
      throw new ConflictError('The idempotency key was already used for another execution.')
    }
    const existingTransaction = existingExecution.txHash
      ? await transactions.findByHashForUser(existingExecution.txHash, request.userId)
      : await transactions.findByIdempotencyKey(request.taskId, request.userId, request.idempotencyKey)
    if (existingTransaction && !existingExecution.txHash) {
      const repaired = await executions.updateSubmittedForUser(
        existingExecution.id,
        request.userId,
        existingTransaction.txHash ?? '',
      )
      if (!repaired) {
        throw new UnavailableError('The previous execution result requires persistence recovery.')
      }
    }
    if (!existingTransaction && !existingExecution.txHash) {
      throw new UnavailableError(
        'The previous execution attempt has an unknown outcome. Manual recovery is required before retrying.',
      )
    }
    return {
      task,
      duplicate: { transaction: existingTransaction, executionId: existingExecution.id, duplicate: true },
    }
  })

  if (preflight.duplicate) return preflight.duplicate

  const reservedAmount = Money.from(request.amount).add(Money.from(adapter.executionFeeReserveUsdc())).toString()
  const senderAddress = adapter.getExecutionAddress()
  const { execution } = await withDatabaseTransaction(pool, async (transactionClient) => {
    const db = transactionClient as unknown as Queryable
    const reserved = await new TaskRepository(db).reserveSpendForUser(request.taskId, request.userId, reservedAmount)
    if (!reserved) throw new ConflictError('The controlled payment exceeds the remaining task budget.')
    const execution = await new ExecutionRequestRepository(db).createApproved({
      userId: request.userId, agentId: preflight.task.agentId, taskId: preflight.task.id, planId: request.planId,
      amount: request.amount, reservedAmount, destination: request.destination,
      idempotencyKey: request.idempotencyKey,
    })
    if (!execution) throw new ConflictError('The execution request could not be created.')

    const attempt = await createExecutionSubmissionAttemptRepository(transactionClient).create({
      userId: request.userId,
      executionRequestId: execution.id,
      senderAddress,
      tokenAddress: ARC_TESTNET_USDC_ADDRESS,
    })
    if (!attempt) throw new ConflictError('The durable execution submission attempt could not be created.')
    return { execution }
  })

  let hash: `0x${string}`
  try {
    hash = await adapter.submitUsdcTransfer({ destination: request.destination, amount: request.amount })
  } catch (error) {
    // The adapter cannot prove that a thrown error happened before broadcast.
    // Keep the reservation held and require recovery before any retry.
    try {
      await withDatabaseTransaction(pool, async (transactionClient) => {
        const attempts = createExecutionSubmissionAttemptRepository(transactionClient)
        const attempt = await attempts.findByExecutionRequestForUser(execution.id, request.userId)
        if (!attempt) throw new UnavailableError('The submission attempt requires manual recovery.')
        const updated = await attempts.updateStatusForUser(attempt.id, request.userId, 'broadcast_unknown', {
          lastError: 'Arc submission returned an ambiguous outcome.',
        })
        if (!updated) throw new UnavailableError('The submission attempt requires manual recovery.')
      })
    } catch (persistenceError) {
      throw new UnavailableError(
        'The previous execution attempt has an unknown outcome and could not be recorded. Manual recovery is required before retrying.',
        persistenceError,
      )
    }
    throw new UnavailableError(
      'The previous execution attempt has an unknown outcome. Manual recovery is required before retrying.',
      error,
    )
  }

  const validatedHash = validateTransactionHash(hash, 'transactionHash') as `0x${string}`
  try {
    const transaction = await withDatabaseTransaction(pool, async (transactionClient) => {
      const persistDb = transactionClient as unknown as Queryable
      const attempts = createExecutionSubmissionAttemptRepository(transactionClient)
      const attempt = await attempts.findByExecutionRequestForUser(execution.id, request.userId)
      if (!attempt) throw new UnavailableError('The submission attempt requires manual recovery.')
      if (attempt.txHash && attempt.txHash.toLowerCase() !== validatedHash.toLowerCase()) {
        throw new ConflictError('The submission attempt already has a different transaction hash.')
      }

      const created = await new TransactionRepository(persistDb).createForTask(request.taskId, request.userId, {
        txHash: validatedHash, fromAddress: senderAddress, toAddress: request.destination,
        value: request.amount, status: 'pending', executionMode: options.transactionExecutionMode ?? 'real',
        idempotencyKey: request.idempotencyKey,
      })
      if (!created) throw new NotFoundError('Task was not found.')
      const updatedAttempt = await attempts.updateStatusForUser(attempt.id, request.userId, 'submitted', {
        txHash: validatedHash,
        broadcastAt: new Date(),
      })
      if (!updatedAttempt) throw new UnavailableError('The submission attempt requires persistence recovery.')
      const updatedExecution = await new ExecutionRequestRepository(persistDb)
        .updateSubmittedForUser(execution.id, request.userId, validatedHash)
      if (!updatedExecution) throw new UnavailableError('The execution request requires persistence recovery.')
      return created
    })
    return { transaction, executionId: execution.id, duplicate: false }
  } catch (persistenceError) {
    throw new UnavailableError(
      'The blockchain submission succeeded but its result could not be persisted. Manual recovery is required before retrying.',
      persistenceError,
    )
  }
}

export async function trackArcUsdcTransaction(
  pool: Pick<Pool, 'connect'>,
  adapter: ArcReceiptVerifier,
  input: { userId: string; txHash: `0x${string}` },
): Promise<TransactionRecord> {
  const persisted = await withDatabaseClient(pool, async (client) => {
    const db = client as Queryable
    const transaction = await new TransactionRepository(db).findByHashForUser(input.txHash, input.userId)
    if (!transaction) return null
    const execution = await new ExecutionRequestRepository(db).findByTxHashForUser(input.userId, input.txHash)
    return { transaction, execution }
  })
  if (!persisted?.execution || !persisted.transaction) throw new NotFoundError('Transaction was not found.')
  const execution = persisted.execution

  const attempt = await withDatabaseTransaction(pool, async (transactionClient) => {
    return createExecutionSubmissionAttemptRepository(transactionClient)
      .findByExecutionRequestForUser(execution.id, input.userId)
  })
  if (!attempt || attempt.userId !== input.userId || attempt.executionRequestId !== persisted.execution.id) {
    throw new UnavailableError('The persisted submission attempt could not be verified.')
  }
  if (!attempt.txHash || attempt.txHash.toLowerCase() !== input.txHash.toLowerCase()) {
    throw new ConflictError('The tracking hash does not match the persisted submission attempt.')
  }

  const expectation = buildPersistedArcReceiptExpectation(execution, attempt)

  if (attempt.status === 'confirmed' && persisted.transaction.status === 'success') return persisted.transaction
  if (attempt.status === 'reverted' && persisted.transaction.status === 'failed') return persisted.transaction
  if (attempt.status === 'broadcast_unknown') {
    throw new UnavailableError('This execution has an unknown broadcast outcome and requires manual recovery.')
  }
  if (attempt.status !== 'submitted' && attempt.status !== 'pending') {
    throw new UnavailableError('This execution is not eligible for receipt settlement.')
  }

  const verification = await adapter.verifyUsdcTransferReceipt(input.txHash as `0x${string}`, expectation)
  if (verification.kind === 'pending' || verification.kind === 'unavailable') {
    throw new UnavailableError('The transaction receipt is not available for settlement yet.')
  }
  if (verification.kind === 'invalid') {
    throw new UnavailableError('The transaction receipt did not prove the persisted USDC payment.')
  }

  return withDatabaseTransaction(pool, async (transactionClient) => {
    const db = transactionClient as unknown as Queryable
    const executions = new ExecutionRequestRepository(db)
    const attempts = createExecutionSubmissionAttemptRepository(transactionClient)
    const transactions = new TransactionRepository(db)
    const lockedExecution = await executions.findByIdForUserForUpdate(execution.id, input.userId)
    const lockedAttempt = await attempts.findByExecutionRequestForUserForUpdate(execution.id, input.userId)
    const lockedTransaction = await transactions.findByIdForUserForUpdate(persisted.transaction.id, input.userId)
    if (!lockedExecution || !lockedAttempt || !lockedTransaction) {
      throw new UnavailableError('The execution settlement records could not be locked.')
    }
    if (!lockedAttempt.txHash || lockedAttempt.txHash.toLowerCase() !== input.txHash.toLowerCase()
      || lockedExecution.txHash?.toLowerCase() !== input.txHash.toLowerCase()
      || lockedTransaction.txHash?.toLowerCase() !== input.txHash.toLowerCase()) {
      throw new ConflictError('The persisted transaction identity changed before settlement.')
    }
    if (lockedTransaction.userId !== lockedExecution.userId
      || lockedTransaction.userId !== lockedAttempt.userId
      || lockedTransaction.taskId !== lockedExecution.taskId
      || lockedTransaction.taskId !== lockedAttempt.taskId
      || lockedAttempt.executionRequestId !== lockedExecution.id
      || lockedTransaction.network !== 'arc-testnet'
      || lockedTransaction.currency !== 'USDC'
      || lockedTransaction.value === null) {
      throw new ConflictError('The persisted settlement records are not associated with the same payment.')
    }
    let transactionAmountBaseUnits: string
    try {
      transactionAmountBaseUnits = decimalUsdcToBaseUnits(lockedTransaction.value)
    } catch {
      throw new ConflictError('The persisted transaction amount is invalid.')
    }
    if (transactionAmountBaseUnits !== lockedAttempt.amountBaseUnits) {
      throw new ConflictError('The persisted transaction amount does not match the intended payment.')
    }
    const lockedExpectation = buildPersistedArcReceiptExpectation(lockedExecution, lockedAttempt)
    if (!sameReceiptExpectation(expectation, lockedExpectation)) {
      throw new ConflictError('The persisted payment intent changed before settlement.')
    }
    if (verification.kind === 'verified'
      && (verification.transfer.tokenAddress.toLowerCase() !== lockedExpectation.tokenAddress.toLowerCase()
        || verification.transfer.senderAddress.toLowerCase() !== lockedExpectation.senderAddress.toLowerCase()
        || verification.transfer.destinationAddress.toLowerCase() !== lockedExpectation.destinationAddress.toLowerCase()
        || verification.transfer.amountBaseUnits.toString() !== String(lockedExpectation.amountBaseUnits))) {
      throw new ConflictError('The verified transfer no longer matches the persisted payment intent.')
    }
    if (lockedAttempt.status === 'confirmed' && lockedTransaction.status === 'success') return lockedTransaction
    if (lockedAttempt.status === 'reverted' && lockedTransaction.status === 'failed') return lockedTransaction
    if (lockedAttempt.status !== 'submitted' && lockedAttempt.status !== 'pending') {
      throw new UnavailableError('The execution is no longer eligible for settlement.')
    }
    if (lockedTransaction.status !== 'pending') {
      throw new ConflictError('The transaction has already been settled inconsistently.')
    }

    const success = verification.kind === 'verified'
    const saved = await transactions.updateStatusForUser(lockedTransaction.id, input.userId, {
      status: success ? 'success' : 'failed',
      gasUsdc: verification.receipt.feeUsdc,
      blockNumber: verification.receipt.blockNumber,
      confirmedAt: new Date(),
    })
    if (!saved) throw new UnavailableError('The transaction settlement could not be persisted.')

    const task = new TaskRepository(db)
    const updatedTask = success
      ? await task.settleReservedSpendForUser(
        lockedExecution.taskId,
        input.userId,
        lockedExecution.reservedAmount,
        calculateActualExecutionCost(lockedTransaction.value ?? '0', verification.receipt.feeUsdc),
      )
      : await task.releaseReservedSpendForUser(lockedExecution.taskId, input.userId, lockedExecution.reservedAmount)
    if (!updatedTask) throw new UnavailableError('The task reservation could not be settled.')

    if (success && Money.from(updatedTask.currentSpend).compare(Money.from(updatedTask.budget)) > 0) {
      const overrun = Money.from(updatedTask.currentSpend).subtract(Money.from(updatedTask.budget)).toString()
      const blockEventKey = `spend-blocked:${updatedTask.id}`
      const events = new ExecutionEventRepository(db)

      if (updatedTask.lifecycleStatus !== 'blocked') {
        const blockedTask = await task.transitionLifecycleForUser(
          updatedTask.id,
          input.userId,
          updatedTask.lifecycleStatus,
          'blocked',
        )
        if (!blockedTask) throw new UnavailableError('The over-budget task could not be blocked.')
      }

      const existingBlockEvent = await events.findByIdempotencyKey(
        updatedTask.id,
        input.userId,
        blockEventKey,
      )
      if (existingBlockEvent && existingBlockEvent.type !== 'SPEND_BLOCKED') {
        throw new ConflictError('The over-budget event idempotency key is already in use.')
      }
      if (!existingBlockEvent) {
        const event = await events.appendForTask(updatedTask.id, input.userId, {
          type: 'SPEND_BLOCKED',
          cost: overrun,
          description: 'Confirmed execution exceeded the task budget.',
          provider: 'costra',
          txHash: input.txHash,
          metadata: {
            executionRequestId: lockedExecution.id,
            budget: updatedTask.budget,
            actualCost: calculateActualExecutionCost(lockedTransaction.value ?? '0', verification.receipt.feeUsdc),
            overrun,
          },
          idempotencyKey: blockEventKey,
          executionMode: 'real',
        })
        if (!event) throw new UnavailableError('The over-budget event could not be persisted.')
      }
    }

    const updatedExecution = await executions.updateStatusForUser(
      lockedExecution.id,
      input.userId,
      success ? 'confirmed' : 'failed',
    )
    if (!updatedExecution) throw new UnavailableError('The execution status could not be settled.')

    const updatedAttempt = await attempts.updateStatusForUser(
      lockedAttempt.id,
      input.userId,
      success ? 'confirmed' : 'reverted',
      { resolvedAt: new Date() },
    )
    if (!updatedAttempt) throw new UnavailableError('The submission attempt status could not be settled.')
    return saved
  })
}
