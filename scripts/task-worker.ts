// ============================================================
// COSTRA — Local task worker entry point (development/test only)
//
//   bun run worker:local            # poll every COSTRA_WORKER_INTERVAL_MS (default 3000)
//   bun run worker:local -- --once  # process one batch and exit
//
// Uses the deterministic offline agent and the SIMULATED Arc adapter only.
// It cannot submit a real blockchain transaction: the simulated adapter never
// signs or broadcasts, and it refuses to start when COSTRA_ENV is staging or
// production.
//
// Optional configuration:
//   COSTRA_WORKER_SIM_OUTCOME      verified | reverted | pending | submit-ambiguous (default verified)
//   COSTRA_WORKER_SIM_DESTINATION  payment destination (default 0x…dead, never funded)
//   COSTRA_WORKER_PAYMENT_AMOUNT   USDC per task (default 0.010000; '0' skips the payment)
//   COSTRA_WORKER_INTERVAL_MS      poll interval (default 3000)
// ============================================================

import { createDatabasePool } from '../server/db/pool'
import { DeterministicAgent } from '../server/agents/deterministic-agent'
import {
  SIMULATED_SETTLEMENT_OUTCOMES,
  SimulatedArcAdapter,
  type SimulatedSettlementOutcome,
} from '../server/services/simulated-arc-adapter'
import { runTaskWorkerOnce } from '../server/workers/task-worker'

const DEFAULT_DESTINATION = '0x000000000000000000000000000000000000dead'

function readOutcome(): SimulatedSettlementOutcome {
  const value = (process.env.COSTRA_WORKER_SIM_OUTCOME ?? 'verified').trim() as SimulatedSettlementOutcome
  if (!SIMULATED_SETTLEMENT_OUTCOMES.includes(value)) {
    throw new Error(`COSTRA_WORKER_SIM_OUTCOME must be one of: ${SIMULATED_SETTLEMENT_OUTCOMES.join(', ')}.`)
  }
  return value
}

async function main(): Promise<void> {
  const once = process.argv.includes('--once')
  const intervalMs = Number(process.env.COSTRA_WORKER_INTERVAL_MS ?? 3000)
  if (!Number.isFinite(intervalMs) || intervalMs < 250) throw new Error('COSTRA_WORKER_INTERVAL_MS must be at least 250.')

  const adapter = new SimulatedArcAdapter({ outcome: readOutcome() })
  const agent = new DeterministicAgent({
    paymentAmount: process.env.COSTRA_WORKER_PAYMENT_AMOUNT ?? '0.010000',
    paymentDestination: process.env.COSTRA_WORKER_SIM_DESTINATION ?? DEFAULT_DESTINATION,
  })
  const pool = createDatabasePool()
  const log = (entry: Record<string, unknown>) => console.log(JSON.stringify(entry))

  let stopping = false
  process.on('SIGINT', () => { stopping = true })
  process.on('SIGTERM', () => { stopping = true })

  log({ event: 'task_worker_started', agent: agent.name, adapter: 'simulated', once, intervalMs })
  try {
    do {
      try {
        await runTaskWorkerOnce({ pool, adapter, agent, transactionExecutionMode: 'simulated', log })
      } catch (error) {
        log({ event: 'task_worker_error', message: error instanceof Error ? error.message : String(error) })
      }
      if (once || stopping) break
      await new Promise((resolve) => setTimeout(resolve, intervalMs))
    } while (!stopping)
  } finally {
    await pool.end()
    log({ event: 'task_worker_stopped' })
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
