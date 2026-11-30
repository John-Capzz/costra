import { describe, expect, test } from 'bun:test'
import { encodeAbiParameters, encodeEventTopics, TransactionReceiptNotFoundError, type Hex } from 'viem'
import {
  ARC_TESTNET_CHAIN_ID,
  ARC_TESTNET_USDC_ADDRESS,
  classifyArcReceiptLookupError,
  verifyArcUsdcReceiptEvidence,
} from '../src/lib/arc-adapter'

const transferAbi = [{
  type: 'event',
  name: 'Transfer',
  inputs: [
    { name: 'from', type: 'address', indexed: true },
    { name: 'to', type: 'address', indexed: true },
    { name: 'value', type: 'uint256', indexed: false },
  ],
  anonymous: false,
}] as const

const hash = `0x${'a'.repeat(64)}` as Hex
const sender = `0x${'1'.repeat(40)}` as const
const destination = `0x${'2'.repeat(40)}` as const

function transferLog(
  tokenAddress = ARC_TESTNET_USDC_ADDRESS,
  from = sender,
  to = destination,
  amount = 1_000_000n,
): { address: string; data: Hex; topics: readonly Hex[] } {
  return {
    address: tokenAddress,
    topics: encodeEventTopics({ abi: transferAbi, eventName: 'Transfer', args: [from, to] }),
    data: encodeAbiParameters([{ type: 'uint256' }], [amount]),
  }
}

function evidence(overrides: Partial<Parameters<typeof verifyArcUsdcReceiptEvidence>[0]> = {}) {
  return verifyArcUsdcReceiptEvidence({
    requestedHash: hash,
    chainId: ARC_TESTNET_CHAIN_ID,
    receiptHash: hash,
    receiptStatus: 'success',
    blockNumber: 12n,
    gasUsed: 21_000n,
    effectiveGasPrice: 1n,
    logs: [transferLog()],
    expectation: {
      chainId: ARC_TESTNET_CHAIN_ID,
      tokenAddress: ARC_TESTNET_USDC_ADDRESS,
      senderAddress: sender,
      destinationAddress: destination,
      amountBaseUnits: '1000000',
    },
    ...overrides,
  })
}

describe('strict Arc USDC receipt verification', () => {
  test('accepts exactly one expected Transfer event', () => {
    const result = evidence()
    expect(result.kind).toBe('verified')
    if (result.kind === 'verified') expect(result.transfer.amountBaseUnits).toBe(1_000_000n)
  })

  test.each([
    ['wrong token', { logs: [transferLog(`0x${'3'.repeat(40)}`)] }],
    ['wrong sender', { logs: [transferLog(ARC_TESTNET_USDC_ADDRESS, `0x${'4'.repeat(40)}`)] }],
    ['wrong recipient', { logs: [transferLog(ARC_TESTNET_USDC_ADDRESS, sender, `0x${'5'.repeat(40)}`)] }],
    ['wrong amount', { logs: [transferLog(ARC_TESTNET_USDC_ADDRESS, sender, destination, 1_000_001n)] }],
    ['missing event', { logs: [] }],
  ])('%s is invalid evidence', (_name, override) => {
    expect(evidence(override).kind).toBe('invalid')
  })

  test('rejects malformed and mismatched transaction hashes', () => {
    expect(evidence({ requestedHash: '0x1234' }).kind).toBe('invalid')
    expect(evidence({ receiptHash: `0x${'b'.repeat(64)}` }).kind).toBe('invalid')
  })

  test('rejects a wrong chain and a reverted transaction', () => {
    expect(evidence({ chainId: 1 }).kind).toBe('invalid')
    expect(evidence({ receiptStatus: 'reverted' }).kind).toBe('reverted')
  })

  test('rejects ambiguous duplicate matching Transfer events', () => {
    expect(evidence({ logs: [transferLog(), transferLog()] })).toMatchObject({ kind: 'invalid', reason: 'ambiguous_transfer' })
  })

  test('classifies provider and not-found errors without calling them transaction failures', () => {
    expect(classifyArcReceiptLookupError(hash, new Error('RPC unavailable')).kind).toBe('unavailable')
    expect(classifyArcReceiptLookupError(hash, new TransactionReceiptNotFoundError({ hash })).kind).toBe('pending')
  })
})
