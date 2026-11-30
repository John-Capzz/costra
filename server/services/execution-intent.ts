import { encodeAbiParameters, getAddress, isAddress, keccak256, zeroAddress } from 'viem'
import type { ExecutionRequestRecord } from '../repositories/types'
import {
  ARC_TESTNET_CHAIN_ID,
  ARC_TESTNET_USDC_ADDRESS,
  ARC_TESTNET_USDC_DECIMALS,
} from '../../src/lib/arc-adapter'
import { Money, MoneyError } from '../../src/lib/money'

export const EXECUTION_INTENT_VERSION = 'execution-intent-v1' as const
// The approved execution request and reservation use NUMERIC(18,6). Keep the
// canonical intent within that existing domain boundary even though the
// submission-attempt amount column is deliberately wider for auditability.
const MAX_EXECUTION_BASE_UNITS = (10n ** 18n) - 1n

export class ExecutionIntentValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ExecutionIntentValidationError'
  }
}

export interface CanonicalExecutionIntent {
  userId: string
  executionRequestId: string
  taskId: string
  planId: string
  chainId: typeof ARC_TESTNET_CHAIN_ID
  tokenAddress: string
  senderAddress: string
  destinationAddress: string
  amountBaseUnits: string
  reservedAmount: string
  executionMode: 'guarded'
}

export interface ExecutionIntentResult {
  intent: CanonicalExecutionIntent
  intentHash: `0x${string}`
}

function normalizeAddress(value: string, field: string): string {
  if (typeof value !== 'string' || !isAddress(value)) {
    throw new ExecutionIntentValidationError(`${field} must be a valid EVM address.`)
  }
  const normalized = getAddress(value).toLowerCase()
  if (normalized === zeroAddress) {
    throw new ExecutionIntentValidationError(`${field} must not be the zero address.`)
  }
  return normalized
}

function normalizeMoney(value: string, field: string, requirePositive: boolean): string {
  let money: Money
  try {
    money = Money.from(value)
  } catch (error) {
    if (error instanceof MoneyError) {
      throw new ExecutionIntentValidationError(`${field} is invalid: ${error.message}`)
    }
    throw error
  }
  if (requirePositive && money.isZero()) {
    throw new ExecutionIntentValidationError(`${field} must be greater than zero.`)
  }
  return money.toString()
}

function decimalToBaseUnits(value: string, field: string): string {
  const normalized = normalizeMoney(value, field, true)
  const [whole, fraction] = normalized.split('.')
  const baseUnits = BigInt(whole) * (10n ** BigInt(ARC_TESTNET_USDC_DECIMALS)) + BigInt(fraction)
  if (baseUnits > MAX_EXECUTION_BASE_UNITS) {
    throw new ExecutionIntentValidationError(`${field} exceeds the approved execution numeric range.`)
  }
  return baseUnits.toString()
}

function assertApprovedExecutionRequest(request: ExecutionRequestRecord): void {
  if (request.status !== 'approved') {
    throw new ExecutionIntentValidationError('An execution attempt requires an approved execution request.')
  }
  if (request.mode !== 'guarded' || request.network !== 'arc-testnet' || request.currency !== 'USDC') {
    throw new ExecutionIntentValidationError('The execution request is not valid for Arc Testnet USDC execution.')
  }
  if (!request.userId || !request.id || !request.taskId || !request.planId) {
    throw new ExecutionIntentValidationError('The execution request is missing required identity fields.')
  }
}

export function buildExecutionIntent(
  request: ExecutionRequestRecord,
  senderAddress: string,
  tokenAddress: string,
): ExecutionIntentResult {
  assertApprovedExecutionRequest(request)

  const token = normalizeAddress(tokenAddress, 'tokenAddress')
  if (token !== ARC_TESTNET_USDC_ADDRESS.toLowerCase()) {
    throw new ExecutionIntentValidationError('Only the configured Arc Testnet USDC token is supported.')
  }

  const amountBaseUnits = decimalToBaseUnits(request.amount, 'amount')
  const reservedAmount = normalizeMoney(request.reservedAmount, 'reservedAmount', true)
  decimalToBaseUnits(reservedAmount, 'reservedAmount')
  if (Money.from(reservedAmount).compare(Money.from(request.amount)) < 0) {
    throw new ExecutionIntentValidationError('reservedAmount must cover the approved execution amount.')
  }

  const intent: CanonicalExecutionIntent = {
    userId: request.userId,
    executionRequestId: request.id,
    taskId: request.taskId,
    planId: request.planId,
    chainId: ARC_TESTNET_CHAIN_ID,
    tokenAddress: token,
    senderAddress: normalizeAddress(senderAddress, 'senderAddress'),
    destinationAddress: normalizeAddress(request.destination, 'destinationAddress'),
    amountBaseUnits,
    reservedAmount,
    executionMode: request.mode,
  }

  const encoded = encodeAbiParameters(
    [
      { type: 'string' }, { type: 'string' }, { type: 'string' }, { type: 'string' },
      { type: 'string' }, { type: 'uint256' }, { type: 'address' }, { type: 'address' },
      { type: 'address' }, { type: 'uint256' }, { type: 'string' }, { type: 'string' },
    ],
    [
      EXECUTION_INTENT_VERSION, intent.userId, intent.executionRequestId, intent.taskId,
      intent.planId, BigInt(intent.chainId), intent.tokenAddress as `0x${string}`,
      intent.senderAddress as `0x${string}`, intent.destinationAddress as `0x${string}`,
      BigInt(intent.amountBaseUnits), intent.reservedAmount, intent.executionMode,
    ],
  )

  return { intent, intentHash: keccak256(encoded) }
}

export function assertExpectedIntentHash(expected: string | undefined, actual: string): void {
  if (expected === undefined) return
  if (!/^0x[0-9a-fA-F]{64}$/.test(expected) || expected.toLowerCase() !== actual.toLowerCase()) {
    throw new ExecutionIntentValidationError('The supplied intent hash does not match the canonical execution intent.')
  }
}

export function decimalUsdcToBaseUnits(value: string): string {
  return decimalToBaseUnits(value, 'amount')
}
