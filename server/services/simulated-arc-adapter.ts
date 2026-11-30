// ============================================================
// COSTRA — Simulated Arc Testnet adapter (local development and tests only)
//
// Implements the same submission and receipt-verification surface as
// ArcAdapter so the real guarded execution pipeline (reservation, durable
// attempt, settlement, overrun blocking) can run end-to-end with NO network
// access and NO funds. It never signs or broadcasts anything.
//
// A "verified" simulated receipt echoes the persisted expectation. It proves
// nothing about a blockchain; it only exercises COSTRA's accounting path.
// ============================================================

import { randomUUID } from 'node:crypto'
import { keccak256, stringToHex, type Address, type Hash } from 'viem'
import {
  ARC_TESTNET_CHAIN_ID,
  type ArcReceiptVerification,
  type ArcUsdcTransferExpectation,
  type UsdcTransferRequest,
} from '../../src/lib/arc-adapter'
import { Money } from '../../src/lib/money'
import type { ArcExecutionSubmitter, ArcReceiptVerifier } from './arc-execution'

export type SimulatedSettlementOutcome = 'verified' | 'reverted' | 'pending' | 'submit-ambiguous'

export const SIMULATED_SETTLEMENT_OUTCOMES: readonly SimulatedSettlementOutcome[] = [
  'verified', 'reverted', 'pending', 'submit-ambiguous',
]

/** Recognisable, non-zero, never-funded sender used for every simulated payment. */
export const SIMULATED_EXECUTION_ADDRESS = '0x00000000000000000000000000000000c0057a51' as Address

const ALLOWED_ENVIRONMENTS = new Set(['development', 'test'])

export class SimulatedArcAdapterForbiddenError extends Error {
  constructor(environment: string) {
    super(`The simulated Arc adapter is disabled when COSTRA_ENV=${environment}.`)
    this.name = 'SimulatedArcAdapterForbiddenError'
  }
}

export interface SimulatedArcAdapterOptions {
  /** Defaults to process.env.COSTRA_ENV, and to 'development' when unset (matching runtime-config). */
  environment?: string
  /** Outcome for every submission, or a function choosing one per transfer request. */
  outcome?: SimulatedSettlementOutcome | ((request: UsdcTransferRequest) => SimulatedSettlementOutcome)
  /** Fee reported by simulated receipts. Defaults to 0.001000 USDC. */
  feeUsdc?: string
}

export class SimulatedArcAdapter implements ArcExecutionSubmitter, ArcReceiptVerifier {
  private readonly outcomes = new Map<string, SimulatedSettlementOutcome>()
  private readonly chooseOutcome: (request: UsdcTransferRequest) => SimulatedSettlementOutcome
  private readonly feeUsdc: string
  private readonly restartOutcome: Exclude<SimulatedSettlementOutcome, 'submit-ambiguous'>
  readonly submissions: Array<{ hash: Hash | null; request: UsdcTransferRequest; outcome: SimulatedSettlementOutcome }> = []

  constructor(options: SimulatedArcAdapterOptions = {}) {
    const environment = (options.environment ?? process.env.COSTRA_ENV ?? '').trim() || 'development'
    if (!ALLOWED_ENVIRONMENTS.has(environment)) throw new SimulatedArcAdapterForbiddenError(environment)
    const outcome = options.outcome ?? 'verified'
    this.chooseOutcome = typeof outcome === 'function' ? outcome : () => outcome
    this.restartOutcome = typeof outcome === 'string' && outcome !== 'submit-ambiguous' ? outcome : 'pending'
    this.feeUsdc = Money.from(options.feeUsdc ?? '0.001000').toString()
  }

  executionFeeReserveUsdc(): string {
    return '0.006000'
  }

  getExecutionAddress(): Address {
    return SIMULATED_EXECUTION_ADDRESS
  }

  async submitUsdcTransfer(request: UsdcTransferRequest): Promise<Hash> {
    const outcome = this.chooseOutcome(request)
    if (outcome === 'submit-ambiguous') {
      this.submissions.push({ hash: null, request, outcome })
      // Mirrors a provider error after which COSTRA cannot prove whether a broadcast happened.
      throw new Error('Simulated ambiguous broadcast outcome.')
    }
    const hash = keccak256(stringToHex(`costra-simulated-transfer:${randomUUID()}`))
    this.outcomes.set(hash.toLowerCase(), outcome)
    this.submissions.push({ hash, request, outcome })
    return hash
  }

  async verifyUsdcTransferReceipt(hash: Hash, expectation: ArcUsdcTransferExpectation): Promise<ArcReceiptVerification> {
    // A hash unknown to this process (for example after a worker restart) uses
    // the configured constant outcome, or stays pending when the outcome was
    // chosen per request: the simulator never invents a result it did not script.
    const outcome = this.outcomes.get(hash.toLowerCase()) ?? this.restartOutcome
    const receipt = {
      hash,
      blockNumber: '1',
      gasUsed: '1',
      effectiveGasPrice: '1',
      feeUsdc: this.feeUsdc,
    }
    if (outcome === 'verified') {
      return {
        kind: 'verified',
        receipt: { ...receipt, status: 'success' },
        transfer: {
          tokenAddress: expectation.tokenAddress,
          senderAddress: expectation.senderAddress,
          destinationAddress: expectation.destinationAddress,
          amountBaseUnits: BigInt(expectation.amountBaseUnits),
        },
      }
    }
    if (outcome === 'reverted') return { kind: 'reverted', receipt: { ...receipt, status: 'failed' } }
    return { kind: 'pending', hash, chainId: ARC_TESTNET_CHAIN_ID }
  }
}
