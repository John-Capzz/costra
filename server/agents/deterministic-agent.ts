// ============================================================
// COSTRA — Deterministic local agent
//
// A scripted, offline agent used to exercise the full task loop without any
// LLM or network call. Given the same task and options it always produces the
// same steps, costs, payment, and result text.
// ============================================================

import { createHash } from 'node:crypto'
import { Money } from '../../src/lib/money'
import type { AgentContext, AgentRunResult, AgentRunner } from './agent-runner'

export interface DeterministicAgentOptions {
  /** Simulated inference cost for the research step. Default 0.002000 USDC. */
  researchCost?: string
  /** Simulated inference cost for the summary step. Default 0.001000 USDC. */
  summaryCost?: string
  /** Controlled payment amount. Default 0.010000 USDC. Set to '0' to skip the payment. */
  paymentAmount?: string
  /** Payment destination. Required when a payment is made. */
  paymentDestination?: string
}

export const DETERMINISTIC_AGENT_PROVIDER = 'costra-local-deterministic'

export class DeterministicAgent implements AgentRunner {
  readonly name = 'deterministic-local-agent'
  private readonly researchCost: string
  private readonly summaryCost: string
  private readonly paymentAmount: string
  private readonly paymentDestination: string | null

  constructor(options: DeterministicAgentOptions = {}) {
    this.researchCost = Money.from(options.researchCost ?? '0.002000').toString()
    this.summaryCost = Money.from(options.summaryCost ?? '0.001000').toString()
    this.paymentAmount = Money.from(options.paymentAmount ?? '0.010000').toString()
    this.paymentDestination = options.paymentDestination ?? null
    if (!Money.from(this.paymentAmount).isZero() && !this.paymentDestination) {
      throw new Error('DeterministicAgent requires paymentDestination when paymentAmount is non-zero.')
    }
  }

  async run(context: AgentContext): Promise<AgentRunResult> {
    const { task } = context
    const fingerprint = createHash('sha256').update(task.description).digest('hex').slice(0, 12)

    await context.recordCost({
      step: 'research-inference',
      type: 'API_CALL',
      cost: this.researchCost,
      provider: DETERMINISTIC_AGENT_PROVIDER,
      description: 'Deterministic research step (simulated inference)',
    })

    await context.recordCost({
      step: 'summary-inference',
      type: 'API_CALL',
      cost: this.summaryCost,
      provider: DETERMINISTIC_AGENT_PROVIDER,
      description: 'Deterministic summary step (simulated inference)',
    })

    if (!Money.from(this.paymentAmount).isZero() && this.paymentDestination) {
      await context.pay({
        step: 'service-payment',
        amount: this.paymentAmount,
        destination: this.paymentDestination,
        description: 'Deterministic service payment through the guarded path',
      })
    }

    return {
      result: [
        `# Deterministic agent result`,
        ``,
        `Task: ${task.description}`,
        `Fingerprint: ${fingerprint}`,
        ``,
        `This result was produced by COSTRA's offline deterministic agent. No LLM,`,
        `external API, or blockchain transaction was used.`,
      ].join('\n'),
    }
  }
}
