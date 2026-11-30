// Roadmap Phase 2 — core task loop: unit tests (no database, no network).
import { describe, expect, test } from 'bun:test'
import { validateTaskBody } from '../server/validation'
import { DeterministicAgent } from '../server/agents/deterministic-agent'
import type { AgentContext, AgentCostInput, AgentPaymentInput } from '../server/agents/agent-runner'
import {
  SIMULATED_EXECUTION_ADDRESS,
  SimulatedArcAdapter,
  SimulatedArcAdapterForbiddenError,
} from '../server/services/simulated-arc-adapter'
import { ARC_TESTNET_USDC_ADDRESS } from '../src/lib/arc-adapter'
import { workerStepKey } from '../server/workers/task-worker'

const expectation = {
  chainId: 5042002,
  tokenAddress: ARC_TESTNET_USDC_ADDRESS,
  senderAddress: SIMULATED_EXECUTION_ADDRESS,
  destinationAddress: `0x${'4'.repeat(40)}`,
  amountBaseUnits: '10000',
}

describe('Phase 2 task spending mode validation', () => {
  test('defaults to observe for backward compatibility', () => {
    expect(validateTaskBody({ description: 'x', budget: '1.000000' }).spendingMode).toBe('observe')
  })

  test('accepts guarded and rejects unknown modes', () => {
    expect(validateTaskBody({ description: 'x', budget: '1.000000', spendingMode: 'guarded' }).spendingMode).toBe('guarded')
    expect(() => validateTaskBody({ description: 'x', budget: '1.000000', spendingMode: 'custodial' })).toThrow('spendingMode')
  })
})

describe('Phase 2 simulated Arc adapter', () => {
  test('refuses to exist in staging or production', () => {
    expect(() => new SimulatedArcAdapter({ environment: 'staging' })).toThrow(SimulatedArcAdapterForbiddenError)
    expect(() => new SimulatedArcAdapter({ environment: 'production' })).toThrow(SimulatedArcAdapterForbiddenError)
    expect(() => new SimulatedArcAdapter({ environment: 'test' })).not.toThrow()
    expect(() => new SimulatedArcAdapter({ environment: 'development' })).not.toThrow()
  })

  test('verified receipts echo the persisted expectation with the configured fee', async () => {
    const adapter = new SimulatedArcAdapter({ environment: 'test', feeUsdc: '0.002' })
    const hash = await adapter.submitUsdcTransfer({ destination: expectation.destinationAddress, amount: '0.010000' })
    expect(hash).toMatch(/^0x[0-9a-f]{64}$/)
    const result = await adapter.verifyUsdcTransferReceipt(hash, expectation)
    expect(result.kind).toBe('verified')
    if (result.kind !== 'verified') return
    expect(result.receipt.feeUsdc).toBe('0.002000')
    expect(result.transfer.amountBaseUnits).toBe(10000n)
    expect(result.transfer.destinationAddress).toBe(expectation.destinationAddress)
  })

  test('scripted reverted, pending, and ambiguous outcomes', async () => {
    const reverted = new SimulatedArcAdapter({ environment: 'test', outcome: 'reverted' })
    const revertedHash = await reverted.submitUsdcTransfer({ destination: expectation.destinationAddress, amount: '1' })
    expect((await reverted.verifyUsdcTransferReceipt(revertedHash, expectation)).kind).toBe('reverted')

    const pending = new SimulatedArcAdapter({ environment: 'test', outcome: 'pending' })
    const pendingHash = await pending.submitUsdcTransfer({ destination: expectation.destinationAddress, amount: '1' })
    expect((await pending.verifyUsdcTransferReceipt(pendingHash, expectation)).kind).toBe('pending')

    const ambiguous = new SimulatedArcAdapter({ environment: 'test', outcome: 'submit-ambiguous' })
    await expect(ambiguous.submitUsdcTransfer({ destination: expectation.destinationAddress, amount: '1' })).rejects.toThrow('ambiguous')
    expect(ambiguous.submissions).toEqual([{ hash: null, request: { destination: expectation.destinationAddress, amount: '1' }, outcome: 'submit-ambiguous' }])
  })

  test('unknown hashes use a constant outcome, or stay pending for per-request outcomes', async () => {
    const unknown = `0x${'a'.repeat(64)}` as const
    expect((await new SimulatedArcAdapter({ environment: 'test', outcome: 'verified' }).verifyUsdcTransferReceipt(unknown, expectation)).kind).toBe('verified')
    expect((await new SimulatedArcAdapter({ environment: 'test', outcome: () => 'verified' }).verifyUsdcTransferReceipt(unknown, expectation)).kind).toBe('pending')
    expect((await new SimulatedArcAdapter({ environment: 'test', outcome: 'submit-ambiguous' }).verifyUsdcTransferReceipt(unknown, expectation)).kind).toBe('pending')
  })

  test('never reports a real-looking sender', () => {
    expect(new SimulatedArcAdapter({ environment: 'test' }).getExecutionAddress()).toBe(SIMULATED_EXECUTION_ADDRESS)
  })
})

describe('Phase 2 deterministic agent', () => {
  function recordingContext() {
    const calls: Array<{ kind: 'cost'; input: AgentCostInput } | { kind: 'pay'; input: AgentPaymentInput }> = []
    const context: AgentContext = {
      task: { id: 'task-1', description: 'Research Arc fees', budget: '1.000000', estimated: '0.014000' },
      async recordCost(input) { calls.push({ kind: 'cost', input }) },
      async pay(input) { calls.push({ kind: 'pay', input }) },
    }
    return { calls, context }
  }

  test('produces the same steps and result for the same task', async () => {
    const first = recordingContext()
    const second = recordingContext()
    const agent = new DeterministicAgent({ paymentDestination: expectation.destinationAddress })
    const a = await agent.run(first.context)
    const b = await agent.run(second.context)
    expect(a).toEqual(b)
    expect(first.calls).toEqual(second.calls)
    expect(first.calls.map((call) => `${call.kind}:${call.input.step}`)).toEqual([
      'cost:research-inference', 'cost:summary-inference', 'pay:service-payment',
    ])
    expect(a.result).toContain('No LLM')
  })

  test('skips the payment when the amount is zero and requires a destination otherwise', async () => {
    const { calls, context } = recordingContext()
    await new DeterministicAgent({ paymentAmount: '0' }).run(context)
    expect(calls.some((call) => call.kind === 'pay')).toBe(false)
    expect(() => new DeterministicAgent({})).toThrow('paymentDestination')
  })

  test('worker step keys are stable per task and step', () => {
    expect(workerStepKey('t1', 'service-payment')).toBe('worker:t1:service-payment')
  })
})
