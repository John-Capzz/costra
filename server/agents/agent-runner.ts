// ============================================================
// COSTRA — Agent runner contract
//
// An agent performs the work of a task. It never touches the database or a
// chain directly: every cost and payment goes through the AgentContext, which
// the task worker implements on top of COSTRA's existing guarded services.
// Step names must be stable for a given task so retries are idempotent.
// ============================================================

export interface AgentTaskView {
  id: string
  description: string
  budget: string
  estimated: string | null
}

export interface AgentCostInput {
  /** Stable step name, unique within the task (used for the idempotency key). */
  step: string
  type: 'API_CALL' | 'RETRY'
  cost: string
  provider: string
  description: string
}

export interface AgentPaymentInput {
  /** Stable step name, unique within the task (used for the idempotency key). */
  step: string
  amount: string
  destination: string
  description: string
}

export interface AgentContext {
  readonly task: AgentTaskView
  /** Records a non-chain cost (inference, API). Throws if the task must stop. */
  recordCost(input: AgentCostInput): Promise<void>
  /** Pays through the guarded execution path and settles it. Throws if the task must stop. */
  pay(input: AgentPaymentInput): Promise<void>
}

export interface AgentRunResult {
  result: string
}

export interface AgentRunner {
  readonly name: string
  run(context: AgentContext): Promise<AgentRunResult>
}
