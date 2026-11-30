import type { QueryResultRow } from 'pg'
import type {
  ExecutionSubmissionAttemptRecord,
  ExecutionSubmissionAttemptStatus,
  TransactionClient,
} from './types'
import {
  assertExpectedIntentHash,
  buildExecutionIntent,
  ExecutionIntentValidationError,
} from '../services/execution-intent'
import { ExecutionRequestRepository } from './execution-requests'

interface AttemptRow extends QueryResultRow {
  id: string
  execution_request_id: string
  user_id: string
  task_id: string
  chain_id: string | number
  token_address: string
  sender_address: string
  destination_address: string
  amount_base_units: string
  reserved_amount: string
  nonce: string | null
  intent_hash: string
  tx_hash: string | null
  status: ExecutionSubmissionAttemptStatus
  last_error: string | null
  recovery_metadata: Record<string, unknown> | null
  created_at: Date
  updated_at: Date
  broadcast_at: Date | null
  resolved_at: Date | null
}

export interface CreateExecutionSubmissionAttemptInput {
  userId: string
  executionRequestId: string
  senderAddress: string
  tokenAddress: string
  expectedIntentHash?: string
  nonce?: string | null
  recoveryMetadata?: Record<string, unknown> | null
}

export class ExecutionSubmissionAttemptConflictError extends Error {
  constructor(message = 'An execution submission attempt already exists for this request.') {
    super(message)
    this.name = 'ExecutionSubmissionAttemptConflictError'
  }
}

export interface UpdateExecutionSubmissionAttemptInput {
  txHash?: string
  lastError?: string | null
  recoveryMetadata?: Record<string, unknown> | null
  broadcastAt?: Date | null
  resolvedAt?: Date | null
}

export const EXECUTION_SUBMISSION_ATTEMPT_RECOVERABLE_STATUSES: readonly ExecutionSubmissionAttemptStatus[] = [
  'prepared', 'broadcast_unknown', 'submitted', 'pending',
]

const transitions: Record<ExecutionSubmissionAttemptStatus, readonly ExecutionSubmissionAttemptStatus[]> = {
  prepared: ['broadcast_unknown', 'submitted', 'failed', 'manual_review'],
  broadcast_unknown: ['submitted', 'pending', 'confirmed', 'reverted', 'manual_review'],
  submitted: ['pending', 'confirmed', 'reverted', 'manual_review'],
  pending: ['confirmed', 'reverted', 'manual_review'],
  confirmed: [],
  reverted: [],
  failed: [],
  manual_review: [],
}

export function canTransitionExecutionSubmissionAttempt(
  from: ExecutionSubmissionAttemptStatus,
  to: ExecutionSubmissionAttemptStatus,
): boolean {
  return transitions[from].includes(to)
}

const columns = `id, execution_request_id, user_id, task_id, chain_id,
  token_address, sender_address, destination_address, amount_base_units,
  reserved_amount, nonce, intent_hash, tx_hash, status, last_error,
  recovery_metadata, created_at, updated_at, broadcast_at, resolved_at`

function mapAttempt(row: AttemptRow): ExecutionSubmissionAttemptRecord {
  return {
    id: row.id,
    executionRequestId: row.execution_request_id,
    userId: row.user_id,
    taskId: row.task_id,
    chainId: Number(row.chain_id),
    tokenAddress: row.token_address,
    senderAddress: row.sender_address,
    destinationAddress: row.destination_address,
    amountBaseUnits: row.amount_base_units,
    reservedAmount: row.reserved_amount,
    nonce: row.nonce,
    intentHash: row.intent_hash,
    txHash: row.tx_hash,
    status: row.status,
    lastError: row.last_error,
    recoveryMetadata: row.recovery_metadata,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    broadcastAt: row.broadcast_at,
    resolvedAt: row.resolved_at,
  }
}

function boundedLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1) return 1
  return Math.min(limit, 100)
}

export interface ExecutionSubmissionAttemptRepository {
  create(input: CreateExecutionSubmissionAttemptInput): Promise<ExecutionSubmissionAttemptRecord | null>
  findByIdForUser(id: string, userId: string): Promise<ExecutionSubmissionAttemptRecord | null>
  findByExecutionRequestForUser(executionRequestId: string, userId: string): Promise<ExecutionSubmissionAttemptRecord | null>
  findByExecutionRequestForUserForUpdate(executionRequestId: string, userId: string): Promise<ExecutionSubmissionAttemptRecord | null>
  findByTransactionHashForUser(txHash: string, userId: string): Promise<ExecutionSubmissionAttemptRecord | null>
  updateStatusForUser(id: string, userId: string, status: ExecutionSubmissionAttemptStatus, input?: UpdateExecutionSubmissionAttemptInput): Promise<ExecutionSubmissionAttemptRecord | null>
  listRecoverableForUser(userId: string, limit?: number): Promise<ExecutionSubmissionAttemptRecord[]>
  claimNextForRecovery(limit?: number): Promise<ExecutionSubmissionAttemptRecord | null>
}

class ExecutionSubmissionAttemptRepositoryImpl implements ExecutionSubmissionAttemptRepository {
  constructor(private readonly db: TransactionClient) {}

  /**
   * Must be called with the same transaction-bound client used by the caller's
   * surrounding transaction. This method intentionally does not BEGIN/COMMIT.
   */
  async create(input: CreateExecutionSubmissionAttemptInput): Promise<ExecutionSubmissionAttemptRecord | null> {
    const request = await new ExecutionRequestRepository(this.db as unknown as import('./types').Queryable)
      .findByIdForUserForUpdate(input.executionRequestId, input.userId)
    if (!request) return null

    const intent = buildExecutionIntent(request, input.senderAddress, input.tokenAddress)
    assertExpectedIntentHash(input.expectedIntentHash, intent.intentHash)

    const existing = await this.findByExecutionRequestForUser(input.executionRequestId, input.userId)
    if (existing) {
      const consistent = existing.userId === intent.intent.userId
        && existing.executionRequestId === intent.intent.executionRequestId
        && existing.taskId === intent.intent.taskId
        && existing.chainId === intent.intent.chainId
        && existing.tokenAddress.toLowerCase() === intent.intent.tokenAddress
        && existing.senderAddress.toLowerCase() === intent.intent.senderAddress
        && existing.destinationAddress.toLowerCase() === intent.intent.destinationAddress
        && existing.amountBaseUnits === intent.intent.amountBaseUnits
        && existing.reservedAmount === intent.intent.reservedAmount
        && existing.intentHash.toLowerCase() === intent.intentHash.toLowerCase()
      if (!consistent) {
        throw new ExecutionIntentValidationError('The existing submission attempt does not match the canonical execution intent.')
      }
      return existing
    }

    try {
      const result = await this.db.query<AttemptRow>(
        `INSERT INTO execution_submission_attempts (
           execution_request_id, user_id, task_id, chain_id, token_address,
           sender_address, destination_address, amount_base_units,
           reserved_amount, nonce, intent_hash, recovery_metadata
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING ${columns}`,
         [intent.intent.executionRequestId, intent.intent.userId, intent.intent.taskId, intent.intent.chainId, intent.intent.tokenAddress,
           intent.intent.senderAddress, intent.intent.destinationAddress, intent.intent.amountBaseUnits,
           intent.intent.reservedAmount, input.nonce ?? null, intent.intentHash,
          input.recoveryMetadata ?? null],
      )
      return mapAttempt(result.rows[0])
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505') {
        throw new ExecutionSubmissionAttemptConflictError()
      }
      throw error
    }
  }

  async findByIdForUser(id: string, userId: string): Promise<ExecutionSubmissionAttemptRecord | null> {
    const result = await this.db.query<AttemptRow>(
      `SELECT ${columns} FROM execution_submission_attempts
       WHERE id = $1 AND user_id = $2 LIMIT 1`, [id, userId],
    )
    return result.rows[0] ? mapAttempt(result.rows[0]) : null
  }

  async findByExecutionRequestForUser(
    executionRequestId: string,
    userId: string,
  ): Promise<ExecutionSubmissionAttemptRecord | null> {
    const result = await this.db.query<AttemptRow>(
      `SELECT ${columns} FROM execution_submission_attempts
       WHERE execution_request_id = $1 AND user_id = $2 LIMIT 1`, [executionRequestId, userId],
    )
    return result.rows[0] ? mapAttempt(result.rows[0]) : null
  }

  async findByExecutionRequestForUserForUpdate(
    executionRequestId: string,
    userId: string,
  ): Promise<ExecutionSubmissionAttemptRecord | null> {
    const result = await this.db.query<AttemptRow>(
      `SELECT ${columns} FROM execution_submission_attempts
       WHERE execution_request_id = $1 AND user_id = $2
       LIMIT 1 FOR UPDATE`, [executionRequestId, userId],
    )
    return result.rows[0] ? mapAttempt(result.rows[0]) : null
  }

  async findByTransactionHashForUser(
    txHash: string,
    userId: string,
  ): Promise<ExecutionSubmissionAttemptRecord | null> {
    const result = await this.db.query<AttemptRow>(
      `SELECT ${columns} FROM execution_submission_attempts
       WHERE tx_hash = $1 AND user_id = $2 LIMIT 1`, [txHash, userId],
    )
    return result.rows[0] ? mapAttempt(result.rows[0]) : null
  }

  async updateStatusForUser(
    id: string,
    userId: string,
    status: ExecutionSubmissionAttemptStatus,
    input: UpdateExecutionSubmissionAttemptInput = {},
  ): Promise<ExecutionSubmissionAttemptRecord | null> {
    const previousStatuses = Object.entries(transitions)
      .filter(([, next]) => next.includes(status))
      .map(([previous]) => previous)
    if (previousStatuses.length === 0) return null

    const result = await this.db.query<AttemptRow>(
      `UPDATE execution_submission_attempts
          SET status = $3,
              tx_hash = COALESCE($4, tx_hash),
              last_error = COALESCE($5, last_error),
              recovery_metadata = COALESCE($6, recovery_metadata),
              broadcast_at = COALESCE($7, broadcast_at),
              resolved_at = CASE
                WHEN $3 IN ('confirmed', 'reverted', 'failed') THEN COALESCE($8, NOW())
                ELSE resolved_at
              END,
              updated_at = NOW()
        WHERE id = $1 AND user_id = $2 AND status = ANY($9::text[])
       RETURNING ${columns}`,
      [id, userId, status, input.txHash ?? null, input.lastError ?? null,
        input.recoveryMetadata ?? null, input.broadcastAt ?? null,
        input.resolvedAt ?? null, previousStatuses],
    )
    return result.rows[0] ? mapAttempt(result.rows[0]) : null
  }

  async listRecoverableForUser(
    userId: string,
    limit = 50,
  ): Promise<ExecutionSubmissionAttemptRecord[]> {
    const result = await this.db.query<AttemptRow>(
      `SELECT ${columns} FROM execution_submission_attempts
       WHERE user_id = $1 AND status = ANY($2::text[])
       ORDER BY created_at ASC LIMIT $3`,
      [userId, EXECUTION_SUBMISSION_ATTEMPT_RECOVERABLE_STATUSES, boundedLimit(limit)],
    )
    return result.rows.map(mapAttempt)
  }

  /** The caller must hold a transaction while processing the returned row. */
  async claimNextForRecovery(limit = 1): Promise<ExecutionSubmissionAttemptRecord | null> {
    const result = await this.db.query<AttemptRow>(
      `SELECT ${columns} FROM execution_submission_attempts
       WHERE status = ANY($1::text[])
       ORDER BY created_at ASC
       LIMIT $2
       FOR UPDATE SKIP LOCKED`,
      [EXECUTION_SUBMISSION_ATTEMPT_RECOVERABLE_STATUSES, boundedLimit(limit)],
    )
    return result.rows[0] ? mapAttempt(result.rows[0]) : null
  }
}

/**
 * The implementation class is private to this module. Callers obtain the
 * repository only from a branded transaction client; repository methods expose
 * query operations and no transaction-control methods.
 */
export function createExecutionSubmissionAttemptRepository(
  client: TransactionClient,
): ExecutionSubmissionAttemptRepository {
  return new ExecutionSubmissionAttemptRepositoryImpl(client)
}
