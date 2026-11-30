import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg'
import { createDatabasePool } from '../../server/db/pool'
import type { ExecutionRequestRecord } from '../../server/repositories/types'
import { trackArcUsdcTransaction, type ArcReceiptVerifier } from '../../server/services/arc-execution'
import { buildExecutionIntent } from '../../server/services/execution-intent'
import { ARC_TESTNET_CHAIN_ID, ARC_TESTNET_USDC_ADDRESS } from '../../src/lib/arc-adapter'

const RUN_VALUE = 'true'
const CONFIRM_VALUE = 'costra-arc-settlement-disposable'
const TRANSACTION_STATEMENT_TIMEOUT_MS = 5_000
const TRANSACTION_LOCK_TIMEOUT_MS = 1_000
const enabled = process.env.RUN_ARC_SETTLEMENT_POSTGRES_TEST === RUN_VALUE
const integration = enabled ? describe : describe.skip

const localDatabaseNames = /^costra_settlement_test_[a-z0-9_-]+$/i
const localHosts = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

function normalizeConstraintDefinition(definition: string): string {
  let normalized = definition
    .toLowerCase()
    .replace(/::text\[\]/g, '[]')
    .replace(/::text/g, '')
    .replace(/::numeric/g, '')
    .replace(/::integer/g, '')
    .replace(/::bigint/g, '')
    .replace(/public\./g, '')
    .replace(/\s+/g, '')
    .replace(/\((\d+)\)/g, '$1')
    .replace(/=any\(array\[(.*?)\](?:\[\])?\)/g, 'in($1)')

  while (normalized.startsWith('check((') && normalized.endsWith('))')) {
    const body = normalized.slice('check('.length, -1)
    let depth = 0
    let closesAtEnd = true
    let inString = false
    for (let index = 0; index < body.length; index += 1) {
      const character = body[index]
      if (character === "'") {
        if (inString && body[index + 1] === "'") {
          index += 1
          continue
        }
        inString = !inString
        continue
      }
      if (inString) continue
      if (character === '(') depth += 1
      if (character === ')') {
        depth -= 1
        if (depth === 0 && index !== body.length - 1) {
          closesAtEnd = false
          break
        }
      }
    }
    if (!closesAtEnd || inString || depth !== 0) break
    normalized = `check(${body.slice(1, -1)})`
  }

  // pg_get_constraintdef() wraps both operands of a boolean OR in parentheses.
  // Remove only that redundant grouping; the expression and its value lists
  // remain exact for comparison purposes.
  normalized = normalized.replace(/^check\(\((.*?)\)or\((.*?)\)\)$/, 'check($1or$2)')

  return normalized
}

function hasExactConstraint(definitions: readonly string[], expected: string): boolean {
  const normalizedExpected = normalizeConstraintDefinition(expected)
  return definitions.some((definition) => normalizeConstraintDefinition(definition) === normalizedExpected)
}

type SettlementTransactionClient = {
  query<R extends QueryResultRow = QueryResultRow>(text: string, values?: readonly unknown[]): Promise<QueryResult<R>>
}

interface SettlementQueryDiagnostic {
  sql: string
  placeholderMax: number
  parameterCount: number
  errorCode: string | null
  callSite: string | undefined
}

type SettlementQueryFunction = (...args: unknown[]) => unknown
type SettlementDiagnosticSink = (diagnostic: SettlementQueryDiagnostic) => void

function scanSettlementSql(sql: string): { structure: string; placeholderMax: number } {
  let structure = ''
  let placeholderMax = 0
  let index = 0

  while (index < sql.length) {
    if (sql.startsWith('--', index)) {
      const end = sql.indexOf('\n', index + 2)
      structure += '--[comment]'
      index = end < 0 ? sql.length : end
      continue
    }
    if (sql.startsWith('/*', index)) {
      let depth = 1
      let cursor = index + 2
      while (cursor < sql.length && depth > 0) {
        if (sql.startsWith('/*', cursor)) {
          depth += 1
          cursor += 2
        } else if (sql.startsWith('*/', cursor)) {
          depth -= 1
          cursor += 2
        } else {
          cursor += 1
        }
      }
      structure += '/*[comment]*/'
      index = cursor
      continue
    }
    if (sql[index] === "'" || sql[index] === '"') {
      const quote = sql[index]
      let cursor = index + 1
      while (cursor < sql.length) {
        if (sql[cursor] === '\\') {
          cursor += 2
          continue
        }
        if (sql[cursor] === quote) {
          if (sql[cursor + 1] === quote) {
            cursor += 2
            continue
          }
          cursor += 1
          break
        }
        cursor += 1
      }
      structure += `${quote}[quoted]${quote}`
      index = cursor
      continue
    }
    if (sql[index] === '$') {
      const delimiter = sql.slice(index).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/)?.[0]
      if (delimiter) {
        const end = sql.indexOf(delimiter, index + delimiter.length)
        structure += `${delimiter}[dollar-quoted]${delimiter}`
        index = end < 0 ? sql.length : end + delimiter.length
        continue
      }
      const placeholder = sql.slice(index).match(/^\$(\d+)/)?.[1]
      if (placeholder) {
        placeholderMax = Math.max(placeholderMax, Number(placeholder))
        structure += `$${placeholder}`
        index += placeholder.length + 1
        continue
      }
    }
    structure += sql[index]
    index += 1
  }

  return {
    structure: structure.replace(/\s+/g, ' ').trim().slice(0, 2_000),
    placeholderMax,
  }
}

function queryDetails(args: readonly unknown[]): { sql: string; placeholderMax: number; parameterCount: number } {
  const query = args[0]
  const config = typeof query === 'object' && query !== null ? query as { text?: unknown; values?: unknown } : null
  const sql = typeof query === 'string' ? query : typeof config?.text === 'string' ? config.text : '[unsupported query shape]'
  const values = config ? config.values : args[1]
  const scanned = scanSettlementSql(sql)
  return {
    sql: scanned.structure,
    placeholderMax: scanned.placeholderMax,
    parameterCount: Array.isArray(values) ? values.length : 0,
  }
}

function errorCode(error: unknown): string | null {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : null
  }
  return null
}

function instrumentSettlementQuery(
  query: SettlementQueryFunction,
  sink: SettlementDiagnosticSink = (diagnostic) => console.error('[settlement query diagnostic]', diagnostic),
): SettlementQueryFunction {
  return (...args: unknown[]) => {
    const details = queryDetails(args)
    const callSite = new Error().stack
    const report = (error: unknown): never => {
      sink({ ...details, errorCode: errorCode(error), callSite })
      throw error
    }
    try {
      const result = query(...args)
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        return (result as Promise<unknown>).catch(report)
      }
      return result
    } catch (error) {
      return report(error)
    }
  }
}

function instrumentSettlementPool(
  database: Pool,
  sink?: SettlementDiagnosticSink,
): Pool {
  const query = instrumentSettlementQuery(database.query.bind(database) as unknown as SettlementQueryFunction, sink)
  const connect = database.connect.bind(database) as unknown as SettlementQueryFunction
  return new Proxy(database, {
    get(target, property, receiver) {
      if (property === 'query') return query
      if (property === 'connect') {
        return async (...args: unknown[]) => {
          const client = await connect(...args) as PoolClient
          const clientQuery = instrumentSettlementQuery(
            client.query.bind(client) as unknown as SettlementQueryFunction,
            sink,
          )
          return new Proxy(client, {
            get(clientTarget, clientProperty, clientReceiver) {
              if (clientProperty === 'query') return clientQuery
              return Reflect.get(clientTarget, clientProperty, clientReceiver)
            },
          })
        }
      }
      return Reflect.get(target, property, receiver)
    },
  })
}

const transactionControl = /^(BEGIN|START|COMMIT|END|ROLLBACK|ABORT|SAVEPOINT|RELEASE)\b/i

function stripLeadingSqlComments(sql: string): string {
  let remaining = sql.trimStart()
  let changed = true
  while (changed) {
    changed = false
    if (remaining.startsWith('--')) {
      const newline = remaining.indexOf('\n')
      remaining = (newline < 0 ? '' : remaining.slice(newline + 1)).trimStart()
      changed = true
    } else if (remaining.startsWith('/*')) {
      const end = remaining.indexOf('*/', 2)
      remaining = (end < 0 ? '' : remaining.slice(end + 2)).trimStart()
      changed = true
    }
  }
  return remaining
}

function assertSettlementQuery(text: unknown, values: unknown): asserts text is string {
  if (typeof text !== 'string') throw new TypeError('Settlement transaction queries must use a SQL string.')
  if (values !== undefined && !Array.isArray(values)) {
    throw new TypeError('Settlement transaction query values must be an array.')
  }
  if (text.includes(';')) throw new Error('Multi-statement SQL is not allowed through the settlement transaction client.')
  if (transactionControl.test(stripLeadingSqlComments(text))) {
    throw new Error('Transaction control is owned by withSettlementTransaction().')
  }
}

function requireSafeTestDatabaseUrl(): string {
  if (process.env.COSTRA_SETTLEMENT_TEST_DATABASE_CONFIRM !== CONFIRM_VALUE) {
    throw new Error('COSTRA_SETTLEMENT_TEST_DATABASE_CONFIRM must explicitly identify a disposable settlement database.')
  }

  const value = process.env.COSTRA_SETTLEMENT_TEST_DATABASE_URL?.trim()
  if (!value) throw new Error('COSTRA_SETTLEMENT_TEST_DATABASE_URL is required for this opt-in test.')

  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error('COSTRA_SETTLEMENT_TEST_DATABASE_URL must be a valid PostgreSQL URL.')
  }

  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\//, ''))
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
    throw new Error('The settlement test accepts PostgreSQL URLs only.')
  }
  if (!localHosts.has(parsed.hostname.toLowerCase())) {
    throw new Error('The settlement test accepts loopback PostgreSQL targets only.')
  }
  if (!localDatabaseNames.test(databaseName)) {
    throw new Error('The settlement test accepts only an explicitly named disposable database.')
  }
  return value
}

const requiredColumns: Record<string, readonly string[]> = {
  users: ['id', 'email'],
  agents: ['id', 'user_id'],
  cost_plans: ['id', 'agent_id'],
  tasks: [
    'id', 'agent_id', 'plan_id', 'budget', 'current_spend', 'reserved_spend',
    'currency', 'network', 'status', 'lifecycle_status', 'spending_mode',
  ],
  execution_requests: [
    'id', 'user_id', 'agent_id', 'task_id', 'plan_id', 'amount', 'reserved_amount',
    'currency', 'network', 'destination', 'mode', 'status', 'idempotency_key', 'tx_hash',
  ],
  execution_submission_attempts: [
    'id', 'execution_request_id', 'user_id', 'task_id', 'chain_id', 'token_address',
    'sender_address', 'destination_address', 'amount_base_units', 'reserved_amount',
    'intent_hash', 'tx_hash', 'status', 'resolved_at',
  ],
  transactions: [
    'id', 'task_id', 'tx_hash', 'network', 'from_addr', 'to_addr', 'value', 'currency',
    'gas_usdc', 'status', 'block_number', 'confirmed_at', 'execution_mode', 'idempotency_key',
  ],
  execution_events: [
    'id', 'task_id', 'type', 'timestamp', 'cost', 'currency', 'description', 'provider',
    'tx_hash', 'metadata', 'idempotency_key', 'execution_mode',
  ],
}

async function requireSettlementSchema(pool: Pool): Promise<void> {
  const tableNames = Object.keys(requiredColumns)
  const tables = await pool.query<{ table_name: string }>(
    `SELECT table_name
       FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
    [tableNames],
  )
  const foundTables = new Set(tables.rows.map((row) => row.table_name))
  const missingTables = tableNames.filter((table) => !foundTables.has(table))
  if (missingTables.length) throw new Error(`Settlement tables are missing: ${missingTables.join(', ')}`)

  const columns = await pool.query<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
    [tableNames],
  )
  const foundColumns = new Set(columns.rows.map((row) => `${row.table_name}.${row.column_name}`))
  const missingColumns = Object.entries(requiredColumns).flatMap(([table, names]) =>
    names.filter((name) => !foundColumns.has(`${table}.${name}`)).map((name) => `${table}.${name}`),
  )
  if (missingColumns.length) throw new Error(`Settlement columns are missing: ${missingColumns.join(', ')}`)

  const constraints = await pool.query<{ table_name: string; definition: string }>(
    `SELECT cls.relname AS table_name, pg_get_constraintdef(con.oid) AS definition
       FROM pg_constraint AS con
       JOIN pg_class AS cls ON cls.oid = con.conrelid
       JOIN pg_namespace AS ns ON ns.oid = cls.relnamespace
      WHERE ns.nspname = 'public' AND cls.relname = ANY($1::text[])`,
    [tableNames],
  )
  const definitions = new Map<string, string[]>()
  for (const row of constraints.rows) {
    const entries = definitions.get(row.table_name) ?? []
    entries.push(row.definition)
    definitions.set(row.table_name, entries)
  }

  const requireExactConstraint = (table: string, expected: string): void => {
    if (!hasExactConstraint(definitions.get(table) ?? [], expected)) {
      throw new Error(`Settlement schema constraint is missing or incompatible: ${table} ${expected}`)
    }
  }

  requireExactConstraint('tasks', "CHECK ((currency = 'USDC'::text))")
  requireExactConstraint('tasks', "CHECK ((network = 'arc-testnet'::text))")
  requireExactConstraint('tasks', "CHECK ((status = ANY (ARRAY['pending'::text, 'executing'::text, 'completed'::text, 'failed'::text, 'blocked'::text])))")
  requireExactConstraint('tasks', "CHECK ((lifecycle_status = ANY (ARRAY['planned'::text, 'budgeted'::text, 'executing'::text, 'tracked'::text, 'reconciled'::text, 'failed'::text, 'blocked'::text])))")
  requireExactConstraint('tasks', "CHECK ((spending_mode = ANY (ARRAY['observe'::text, 'guarded'::text])))")
  requireExactConstraint('execution_requests', 'UNIQUE (id, user_id, task_id)')
  requireExactConstraint('execution_requests', "CHECK ((currency = 'USDC'::text))")
  requireExactConstraint('execution_requests', "CHECK ((network = 'arc-testnet'::text))")
  requireExactConstraint('execution_requests', "CHECK ((mode = 'guarded'::text))")
  requireExactConstraint('execution_requests', "CHECK ((status = ANY (ARRAY['approved'::text, 'submitted'::text, 'confirmed'::text, 'failed'::text, 'rejected'::text])))")
  requireExactConstraint('execution_submission_attempts', 'FOREIGN KEY (execution_request_id, user_id, task_id) REFERENCES execution_requests(id, user_id, task_id) ON DELETE CASCADE')
  requireExactConstraint('execution_submission_attempts', 'UNIQUE (execution_request_id)')
  requireExactConstraint('execution_submission_attempts', 'UNIQUE (intent_hash)')
  requireExactConstraint('execution_submission_attempts', `CHECK ((chain_id = ${ARC_TESTNET_CHAIN_ID}))`)
  requireExactConstraint('execution_submission_attempts', "CHECK ((resolved_at IS NULL) OR (status = ANY (ARRAY['confirmed'::text, 'reverted'::text, 'failed'::text])))")
  requireExactConstraint('execution_submission_attempts', "CHECK ((status = ANY (ARRAY['prepared'::text, 'broadcast_unknown'::text, 'submitted'::text, 'pending'::text, 'confirmed'::text, 'reverted'::text, 'failed'::text, 'manual_review'::text])))")
  requireExactConstraint('transactions', "CHECK ((network = 'arc-testnet'::text))")
  requireExactConstraint('transactions', "CHECK ((status = ANY (ARRAY['pending'::text, 'success'::text, 'failed'::text])))")
  requireExactConstraint('transactions', "CHECK ((execution_mode = ANY (ARRAY['simulated'::text, 'observed'::text, 'real'::text])))")
  requireExactConstraint('transactions', "CHECK (((execution_mode = 'simulated'::text) OR (tx_hash IS NOT NULL)))")
  requireExactConstraint('execution_events', "CHECK ((type = ANY (ARRAY['TASK_CREATED'::text, 'PLAN_GENERATED'::text, 'BUDGET_APPROVED'::text, 'TASK_BUDGETED'::text, 'TASK_EXECUTING'::text, 'TASK_TRACKED'::text, 'TASK_RECONCILED'::text, 'API_CALL'::text, 'SERVICE_PAYMENT'::text, 'ARC_TRANSACTION'::text, 'RETRY'::text, 'SPEND_BLOCKED'::text, 'TASK_COMPLETED'::text, 'TASK_FAILED'::text])))")
  requireExactConstraint('execution_events', "CHECK ((currency = 'USDC'::text))")
  requireExactConstraint('execution_events', "CHECK ((execution_mode = ANY (ARRAY['simulated'::text, 'observed'::text, 'real'::text])))")

  requireExactConstraint('tasks', 'CHECK ((budget >= 0))')
  requireExactConstraint('tasks', 'CHECK ((current_spend >= 0))')
  requireExactConstraint('tasks', 'CHECK ((reserved_spend >= 0))')
  requireExactConstraint('transactions', "CHECK ((currency = 'USDC'::text))")
  requireExactConstraint('execution_submission_attempts', "CHECK ((token_address ~ '^0x[0-9a-fA-F]{40}$'::text))")
  requireExactConstraint('execution_submission_attempts', "CHECK ((sender_address ~ '^0x[0-9a-fA-F]{40}$'::text))")
  requireExactConstraint('execution_submission_attempts', "CHECK ((destination_address ~ '^0x[0-9a-fA-F]{40}$'::text))")
  requireExactConstraint('execution_submission_attempts', 'CHECK ((amount_base_units > 0))')
  requireExactConstraint('execution_submission_attempts', 'CHECK ((reserved_amount > 0))')
  requireExactConstraint('execution_submission_attempts', 'CHECK (((nonce IS NULL) OR (nonce >= 0)))')
  requireExactConstraint('execution_submission_attempts', 'CHECK (((last_error IS NULL) OR (length(last_error) <= 4000)))')

  const foreignKeys = await pool.query<{ table_name: string; definition: string }>(
    `SELECT cls.relname AS table_name, pg_get_constraintdef(con.oid) AS definition
       FROM pg_constraint AS con
       JOIN pg_class AS cls ON cls.oid = con.conrelid
       JOIN pg_namespace AS ns ON ns.oid = cls.relnamespace
      WHERE ns.nspname = 'public' AND con.contype = 'f' AND cls.relname = ANY($1::text[])`,
    [tableNames],
  )
  const requireForeignKey = (table: string, expected: string): void => {
    if (!foreignKeys.rows.some((row) => row.table_name === table && hasExactConstraint([row.definition], expected))) {
      throw new Error(`Settlement foreign key is missing or incompatible: ${table} ${expected}`)
    }
  }

  requireForeignKey('tasks', 'FOREIGN KEY (agent_id) REFERENCES agents(id)')
  requireForeignKey('tasks', 'FOREIGN KEY (plan_id) REFERENCES cost_plans(id)')
  requireForeignKey('execution_requests', 'FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE')
  requireForeignKey('execution_requests', 'FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE')
  requireForeignKey('execution_requests', 'FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE')
  requireForeignKey('execution_requests', 'FOREIGN KEY (plan_id) REFERENCES cost_plans(id) ON DELETE CASCADE')
  requireForeignKey('execution_submission_attempts', 'FOREIGN KEY (execution_request_id, user_id, task_id) REFERENCES execution_requests(id, user_id, task_id) ON DELETE CASCADE')
  requireForeignKey('transactions', 'FOREIGN KEY (task_id) REFERENCES tasks(id)')
  requireForeignKey('execution_events', 'FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE')

  const indexes = await pool.query<{ indexname: string; indexdef: string }>(
    `SELECT indexes.indexname, indexes.indexdef
       FROM pg_indexes AS indexes
      WHERE indexes.schemaname = 'public'
        AND indexes.indexname IN ('events_task_idempotency_key_unique', 'execution_submission_attempts_tx_hash_unique')`,
  )
  const expectedIndexes = new Map([
    ['events_task_idempotency_key_unique', 'CREATE UNIQUE INDEX events_task_idempotency_key_unique ON public.execution_events USING btree (task_id, idempotency_key)'],
    ['execution_submission_attempts_tx_hash_unique', 'CREATE UNIQUE INDEX execution_submission_attempts_tx_hash_unique ON public.execution_submission_attempts USING btree (tx_hash) WHERE (tx_hash IS NOT NULL)'],
  ])
  const foundIndexes = new Map(indexes.rows.map((row) => [row.indexname, normalizeConstraintDefinition(row.indexdef)]))
  for (const [name, expected] of expectedIndexes) {
    if (foundIndexes.get(name) !== normalizeConstraintDefinition(expected)) {
      throw new Error(`Settlement unique index is missing or incompatible: ${name}`)
    }
  }
}

interface SettlementFixtureIds {
  userId: string
  email: string
  agentId: string
  planId: string
  taskId: string
  executionRequestId: string
  attemptId: string
  transactionId: string
  transactionHash: string
  eventIdempotencyKey: string
}

let pool: Pool | undefined
let identityVerified = false
let schemaVerified = false
const fixtures: SettlementFixtureIds[] = []

function assertHarnessReady(): Pool {
  if (!pool || !identityVerified || !schemaVerified) {
    throw new Error('Settlement fixture operations require successful database identity and schema preflight.')
  }
  return pool
}

function newFixtureIds(): SettlementFixtureIds {
  const suffix = randomUUID()
  const taskId = randomUUID()
  return {
    userId: randomUUID(),
    email: `arc-settlement-${suffix}@example.invalid`,
    agentId: randomUUID(),
    planId: randomUUID(),
    taskId,
    executionRequestId: randomUUID(),
    attemptId: randomUUID(),
    transactionId: randomUUID(),
    transactionHash: `0x${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`,
    eventIdempotencyKey: `spend-blocked:${taskId}`,
  }
}

/** Apply bounded database-side limits inside a settlement transaction. */
async function configureSettlementTransactionTimeouts(client: Pick<PoolClient, 'query'>): Promise<void> {
  await client.query(`SET LOCAL statement_timeout = '${TRANSACTION_STATEMENT_TIMEOUT_MS}ms'`)
  await client.query(`SET LOCAL lock_timeout = '${TRANSACTION_LOCK_TIMEOUT_MS}ms'`)
}

async function withSettlementTransaction<T>(
  database: Pool,
  operation: (client: SettlementTransactionClient) => Promise<T>,
): Promise<T> {
  const client = await database.connect()
  let destroyClient = false
  let operationFailed = false
  try {
    await client.query('BEGIN')
    try {
      await configureSettlementTransactionTimeouts(client)
      const transactionClient: SettlementTransactionClient = {
        query: async function <R extends QueryResultRow = QueryResultRow>(text?: unknown, values?: unknown) {
          if (arguments.length < 1 || arguments.length > 2) {
            throw new TypeError('Settlement transaction queries accept one or two arguments.')
          }
          assertSettlementQuery(text, values)
          return client.query<R>(text, values as readonly unknown[] | undefined)
        },
      }
      const result = await operation(transactionClient)
      await client.query('COMMIT')
      return result
    } catch (error) {
      try {
        await client.query('ROLLBACK')
      } catch {
        destroyClient = true
      }
      throw error
    }
  } catch (error) {
    operationFailed = true
    destroyClient = true
    throw error
  } finally {
    try {
      client.release(destroyClient)
    } catch (releaseError) {
      if (!operationFailed) throw releaseError
    }
  }
}

/**
 * Fixture creation is intentionally unused until settlement scenarios are added.
 * Every statement is keyed to this fixture's generated identifiers.
 */
const taskFixtureInsertSql = `INSERT INTO tasks (
       id, agent_id, plan_id, description, budget, current_spend, reserved_spend,
       spending_mode, status, lifecycle_status
     ) VALUES ($1, $2, $3, $4, 10.000000, 0.000000, 1.006000,
       'guarded', 'pending', 'budgeted')`

function taskFixtureInsertValues(ids: SettlementFixtureIds): readonly unknown[] {
  return [ids.taskId, ids.agentId, ids.planId, 'Arc settlement integration task']
}

async function createSettlementFixture(pool: Pool): Promise<SettlementFixtureIds> {
  if (pool !== assertHarnessReady()) throw new Error('Settlement fixtures must use the verified database pool.')
  const ids = newFixtureIds()
  // Register before the first write so partial fixture creation is still cleanable.
  fixtures.push(ids)
  await pool.query('INSERT INTO users (id, email, name) VALUES ($1, $2, $3)', [ids.userId, ids.email, 'Arc settlement integration test'])
  const destination = '0x3333333333333333333333333333333333333333'
  const sender = '0x2222222222222222222222222222222222222222'
  const executionForIntent: ExecutionRequestRecord = {
    id: ids.executionRequestId,
    userId: ids.userId,
    agentId: ids.agentId,
    taskId: ids.taskId,
    planId: ids.planId,
    amount: '1.000000',
    reservedAmount: '1.006000',
    currency: 'USDC',
    network: 'arc-testnet',
    destination,
    mode: 'guarded',
    status: 'approved',
    idempotencyKey: `arc-settlement-${ids.executionRequestId}`,
    txHash: ids.transactionHash,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  }
  const intent = buildExecutionIntent(executionForIntent, sender, ARC_TESTNET_USDC_ADDRESS)

  await pool.query(
    `INSERT INTO agents (id, user_id, name, status, spending_mode, budget_limit)
     VALUES ($1, $2, $3, 'active', 'guarded', 10.000000)`,
    [ids.agentId, ids.userId, `Arc settlement agent ${ids.agentId}`],
  )
  await pool.query(
    `INSERT INTO cost_plans (id, agent_id, task_description, max_budget, status)
     VALUES ($1, $2, $3, 10.000000, 'approved')`,
    [ids.planId, ids.agentId, 'Arc settlement integration plan'],
  )
  await pool.query(taskFixtureInsertSql, taskFixtureInsertValues(ids))
  await pool.query(
    `INSERT INTO execution_requests (
       id, user_id, agent_id, task_id, plan_id, amount, reserved_amount,
        currency, network, destination, mode, status, idempotency_key, tx_hash
     ) VALUES ($1, $2, $3, $4, $5, 1.000000, 1.006000,
        'USDC', 'arc-testnet', $6, 'guarded', 'submitted', $7, $8)`,
    [ids.executionRequestId, ids.userId, ids.agentId, ids.taskId, ids.planId,
      destination, `arc-settlement-${ids.executionRequestId}`, ids.transactionHash],
  )
  await pool.query(
    `INSERT INTO execution_submission_attempts (
       id, execution_request_id, user_id, task_id, chain_id, token_address,
       sender_address, destination_address, amount_base_units, reserved_amount,
       intent_hash, tx_hash, status
     ) VALUES ($1, $2, $3, $4, ${ARC_TESTNET_CHAIN_ID}, $5, $6, $7, 1000000, 1.006000, $8, $9, 'submitted')`,
    [ids.attemptId, ids.executionRequestId, ids.userId, ids.taskId,
      ARC_TESTNET_USDC_ADDRESS, sender, destination, intent.intentHash, ids.transactionHash],
  )
  await pool.query(
    `INSERT INTO transactions (
       id, task_id, tx_hash, network, from_addr, to_addr, value, currency,
       status, execution_mode, idempotency_key
     ) VALUES ($1, $2, $3, 'arc-testnet', $4, $5, 1.000000, 'USDC', 'pending', 'real', $6)`,
    [ids.transactionId, ids.taskId, ids.transactionHash, sender, destination, `arc-settlement-${ids.executionRequestId}`],
  )
  await verifySettlementFixture(pool, ids, {
    destination,
    intentHash: intent.intentHash,
    sender,
  })
  return ids
}

async function verifySettlementFixture(
  pool: Pool,
  ids: SettlementFixtureIds,
  expected: { destination: string; intentHash: string; sender: string },
): Promise<void> {
  const result = await pool.query<{
    user_id: string
    agent_user_id: string
    plan_agent_id: string
    task_agent_id: string
    task_plan_id: string
    execution_user_id: string
    execution_task_id: string
    execution_plan_id: string
    execution_amount: string
    execution_reserved_amount: string
    execution_currency: string
    execution_network: string
    execution_tx_hash: string
    attempt_user_id: string
    attempt_task_id: string
    attempt_chain_id: string
    attempt_token_address: string
    attempt_sender_address: string
    attempt_destination_address: string
    attempt_amount: string
    attempt_reserved_amount: string
    attempt_intent_hash: string
    attempt_tx_hash: string
    transaction_task_id: string
    transaction_tx_hash: string
    transaction_network: string
    transaction_currency: string
    transaction_sender: string
    transaction_recipient: string
    transaction_value: string
  }>(
    `SELECT u.id AS user_id, a.user_id AS agent_user_id, p.agent_id AS plan_agent_id,
            t.agent_id AS task_agent_id, t.plan_id AS task_plan_id,
            er.user_id AS execution_user_id, er.task_id AS execution_task_id,
            er.plan_id AS execution_plan_id, er.amount::text AS execution_amount,
            er.reserved_amount::text AS execution_reserved_amount,
            er.currency AS execution_currency, er.network AS execution_network,
            er.tx_hash AS execution_tx_hash,
            sa.user_id AS attempt_user_id, sa.task_id AS attempt_task_id,
            sa.chain_id::text AS attempt_chain_id, sa.token_address AS attempt_token_address,
            sa.sender_address AS attempt_sender_address, sa.destination_address AS attempt_destination_address,
            sa.amount_base_units::text AS attempt_amount, sa.reserved_amount::text AS attempt_reserved_amount,
            sa.intent_hash AS attempt_intent_hash, sa.tx_hash AS attempt_tx_hash,
            tr.task_id AS transaction_task_id, tr.tx_hash AS transaction_tx_hash,
            tr.network AS transaction_network, tr.currency AS transaction_currency,
            tr.from_addr AS transaction_sender, tr.to_addr AS transaction_recipient,
            tr.value::text AS transaction_value
       FROM users AS u
       INNER JOIN agents AS a ON a.user_id = u.id AND a.id = $2
       INNER JOIN cost_plans AS p ON p.agent_id = a.id AND p.id = $3
       INNER JOIN tasks AS t ON t.agent_id = a.id AND t.plan_id = p.id AND t.id = $4
       INNER JOIN execution_requests AS er
         ON er.user_id = u.id AND er.agent_id = a.id AND er.task_id = t.id
        AND er.plan_id = p.id AND er.id = $5
       INNER JOIN execution_submission_attempts AS sa
         ON sa.execution_request_id = er.id AND sa.user_id = u.id AND sa.task_id = t.id
        AND sa.id = $6
       INNER JOIN transactions AS tr ON tr.task_id = t.id AND tr.id = $7
      WHERE u.id = $1`,
    [ids.userId, ids.agentId, ids.planId, ids.taskId, ids.executionRequestId, ids.attemptId, ids.transactionId],
  )
  const row = result.rows[0]
  const matches = row && row.user_id === ids.userId
    && row.agent_user_id === ids.userId
    && row.plan_agent_id === ids.agentId
    && row.task_agent_id === ids.agentId
    && row.task_plan_id === ids.planId
    && row.execution_user_id === ids.userId
    && row.execution_task_id === ids.taskId
    && row.execution_plan_id === ids.planId
    && row.execution_amount === '1.000000'
    && row.execution_reserved_amount === '1.006000'
    && row.execution_currency === 'USDC'
    && row.execution_network === 'arc-testnet'
    && row.execution_tx_hash === ids.transactionHash
    && row.attempt_user_id === ids.userId
    && row.attempt_task_id === ids.taskId
    && row.attempt_chain_id === String(ARC_TESTNET_CHAIN_ID)
    && row.attempt_token_address.toLowerCase() === ARC_TESTNET_USDC_ADDRESS.toLowerCase()
    && row.attempt_sender_address.toLowerCase() === expected.sender.toLowerCase()
    && row.attempt_destination_address.toLowerCase() === expected.destination.toLowerCase()
    && row.attempt_amount === '1000000'
    && row.attempt_reserved_amount === '1.006000'
    && row.attempt_intent_hash === expected.intentHash
    && row.attempt_tx_hash === ids.transactionHash
    && row.transaction_task_id === ids.taskId
    && row.transaction_tx_hash === ids.transactionHash
    && row.transaction_network === 'arc-testnet'
    && row.transaction_currency === 'USDC'
    && row.transaction_sender.toLowerCase() === expected.sender.toLowerCase()
    && row.transaction_recipient.toLowerCase() === expected.destination.toLowerCase()
    && row.transaction_value === '1.000000'
  if (!matches) throw new Error('Settlement fixture persisted relationships or payment fields are inconsistent.')
}

async function cleanupSettlementFixture(pool: Pool, ids: SettlementFixtureIds): Promise<void> {
  if (pool !== assertHarnessReady()) throw new Error('Settlement cleanup must use the verified database pool.')
  const cleanupQueries: Array<[string, string, readonly unknown[]]> = [
    ['execution event', 'DELETE FROM execution_events WHERE task_id = $1 AND idempotency_key = $2', [ids.taskId, ids.eventIdempotencyKey]],
    ['transaction', 'DELETE FROM transactions WHERE id = $1 AND task_id = $2 AND tx_hash = $3', [ids.transactionId, ids.taskId, ids.transactionHash]],
    ['submission attempt', 'DELETE FROM execution_submission_attempts WHERE id = $1 AND execution_request_id = $2 AND user_id = $3 AND task_id = $4', [ids.attemptId, ids.executionRequestId, ids.userId, ids.taskId]],
    ['execution request', 'DELETE FROM execution_requests WHERE id = $1 AND user_id = $2 AND task_id = $3', [ids.executionRequestId, ids.userId, ids.taskId]],
    ['task', 'DELETE FROM tasks WHERE id = $1 AND agent_id = $2 AND plan_id = $3', [ids.taskId, ids.agentId, ids.planId]],
    ['cost plan', 'DELETE FROM cost_plans WHERE id = $1 AND agent_id = $2', [ids.planId, ids.agentId]],
    ['agent', 'DELETE FROM agents WHERE id = $1 AND user_id = $2', [ids.agentId, ids.userId]],
    ['user', 'DELETE FROM users WHERE id = $1 AND email = $2', [ids.userId, ids.email]],
  ]
  const errors: Error[] = []
  for (const [label, sql, values] of cleanupQueries) {
    try {
      await pool.query(sql, values)
    } catch (error) {
      errors.push(new Error(`Failed to clean up ${label} fixture record: ${error instanceof Error ? error.message : String(error)}`))
    }
  }
  try {
    await verifySettlementFixtureAbsent(pool, ids)
  } catch (error) {
    errors.push(error instanceof Error ? error : new Error(String(error)))
  }
  if (errors.length) throw new AggregateError(errors, `Settlement fixture cleanup failed for ${errors.length} operation(s).`)
}

async function verifySettlementFixtureAbsent(pool: Pool, ids: SettlementFixtureIds): Promise<void> {
  const checks: Array<[string, string, readonly unknown[]]> = [
    ['user', 'SELECT 1 FROM users WHERE id = $1', [ids.userId]],
    ['agent', 'SELECT 1 FROM agents WHERE id = $1 AND user_id = $2', [ids.agentId, ids.userId]],
    ['cost plan', 'SELECT 1 FROM cost_plans WHERE id = $1 AND agent_id = $2', [ids.planId, ids.agentId]],
    ['task', 'SELECT 1 FROM tasks WHERE id = $1 AND agent_id = $2 AND plan_id = $3', [ids.taskId, ids.agentId, ids.planId]],
    ['execution request', 'SELECT 1 FROM execution_requests WHERE id = $1 AND user_id = $2 AND task_id = $3', [ids.executionRequestId, ids.userId, ids.taskId]],
    ['submission attempt', 'SELECT 1 FROM execution_submission_attempts WHERE id = $1 AND execution_request_id = $2 AND user_id = $3 AND task_id = $4', [ids.attemptId, ids.executionRequestId, ids.userId, ids.taskId]],
    ['transaction', 'SELECT 1 FROM transactions WHERE id = $1 AND task_id = $2 AND tx_hash = $3', [ids.transactionId, ids.taskId, ids.transactionHash]],
    ['execution event', 'SELECT 1 FROM execution_events WHERE task_id = $1 AND idempotency_key = $2', [ids.taskId, ids.eventIdempotencyKey]],
  ]
  const remaining: string[] = []
  for (const [label, sql, values] of checks) {
    const result = await pool.query(sql, values)
    if (result.rows.length > 0) remaining.push(label)
  }
  if (remaining.length) throw new Error(`Settlement fixture records remain after cleanup: ${remaining.join(', ')}`)
}

integration('Arc settlement PostgreSQL harness', () => {
  beforeAll(async () => {
    const connectionString = requireSafeTestDatabaseUrl()
    pool = instrumentSettlementPool(createDatabasePool({ DATABASE_URL: connectionString, PGSSL: 'false' }))
    const identity = await pool.query<{ database: string }>('SELECT current_database() AS database')
    const expectedDatabase = decodeURIComponent(new URL(connectionString).pathname.replace(/^\//, ''))
    if (identity.rows[0]?.database !== expectedDatabase) {
      throw new Error('The connected database does not match the explicitly selected settlement test database.')
    }
    identityVerified = true
    await requireSettlementSchema(pool)
    schemaVerified = true
  })

  afterAll(async () => {
    if (!pool) return
    const cleanupErrors: Error[] = []
    if (fixtures.length && (!identityVerified || !schemaVerified)) {
      cleanupErrors.push(new Error('Settlement fixtures exist but database identity/schema preflight did not complete.'))
    } else {
      for (const fixture of fixtures) {
        try {
          await cleanupSettlementFixture(pool, fixture)
        } catch (error) {
          cleanupErrors.push(error instanceof Error ? error : new Error(String(error)))
        }
      }
    }
    try {
      await pool.end()
    } catch (error) {
      cleanupErrors.push(new Error(`Failed to close the settlement integration pool: ${error instanceof Error ? error.message : String(error)}`))
    }
    if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'Settlement integration cleanup failed.')
  })

  test('settlement scenarios are opt-in and require the dedicated safety harness', () => {
    expect(enabled).toBe(true)
  })

  test('settles a verified receipt with persisted accounting state', async () => {
    const database = assertHarnessReady()
    const ids = await createSettlementFixture(database)
    const txHash = ids.transactionHash as `0x${string}`
    const adapter: ArcReceiptVerifier = {
      async verifyUsdcTransferReceipt() {
        return {
          kind: 'verified',
          receipt: {
            hash: txHash,
            status: 'success',
            blockNumber: '123',
            gasUsed: '1',
            effectiveGasPrice: '1',
            feeUsdc: '0.001000',
          },
          transfer: {
            tokenAddress: ARC_TESTNET_USDC_ADDRESS,
            senderAddress: '0x2222222222222222222222222222222222222222',
            destinationAddress: '0x3333333333333333333333333333333333333333',
            amountBaseUnits: 1_000_000n,
          },
        }
      },
    }

    const settled = await trackArcUsdcTransaction(database, adapter, { userId: ids.userId, txHash })
    expect(settled.id).toBe(ids.transactionId)
    expect(settled.status).toBe('success')

    const state = await database.query<{
      transaction_status: string
      execution_status: string
      attempt_status: string
      attempt_resolved: boolean
      current_spend: string
      reserved_spend: string
      lifecycle_status: string
    }>(
      `SELECT tr.status AS transaction_status, er.status AS execution_status,
              sa.status AS attempt_status, sa.resolved_at IS NOT NULL AS attempt_resolved,
              t.current_spend::text AS current_spend, t.reserved_spend::text AS reserved_spend,
              t.lifecycle_status
         FROM transactions AS tr
         INNER JOIN tasks AS t ON t.id = tr.task_id
         INNER JOIN execution_requests AS er ON er.task_id = t.id AND er.user_id = $2
         INNER JOIN execution_submission_attempts AS sa
           ON sa.execution_request_id = er.id AND sa.user_id = $2
        WHERE tr.id = $1 AND tr.tx_hash = $3 AND er.tx_hash = $3
          AND sa.tx_hash = $3 AND t.agent_id = er.agent_id AND t.plan_id = er.plan_id`,
      [ids.transactionId, ids.userId, ids.transactionHash],
    )
    expect(state.rows).toHaveLength(1)
    expect(state.rows[0]).toEqual({
      transaction_status: 'success',
      execution_status: 'confirmed',
      attempt_status: 'confirmed',
      attempt_resolved: true,
      current_spend: '1.001000',
      reserved_spend: '0.000000',
      lifecycle_status: 'budgeted',
    })
  })

  void createSettlementFixture
})

function fakeSettlementPool(options: {
  rollbackFails?: boolean
  releaseFails?: boolean
  commitFails?: boolean
  timeoutSetupFails?: boolean
} = {}) {
  const calls: Array<{ text: string; values?: readonly unknown[] }> = []
  const releases: boolean[] = []
  const client = {
    async query<T extends QueryResultRow = QueryResultRow>(text: string, values?: readonly unknown[]): Promise<QueryResult<T>> {
      calls.push({ text, values })
      if (text === 'ROLLBACK' && options.rollbackFails) throw new Error('rollback failed')
      if (text === 'COMMIT' && options.commitFails) throw new Error('commit failed')
      if (text === "SET LOCAL lock_timeout = '1000ms'" && options.timeoutSetupFails) {
        throw new Error('timeout setup failed')
      }
      return { command: 'SELECT', rowCount: 0, oid: 0, fields: [], rows: [] } as QueryResult<T>
    },
    release(destroy?: boolean) {
      releases.push(destroy === true)
      if (options.releaseFails) throw new Error('release failed')
    },
  }
  const pool = { connect: async () => client } as unknown as Pool
  return { pool, calls, releases }
}

describe('settlement constraint definition normalization', () => {
  test('matches the resolved_at catalog definition to the migration form', () => {
    const migration = "CHECK (resolved_at IS NULL OR status IN ('confirmed', 'reverted', 'failed'))"
    const catalog = "CHECK (((resolved_at IS NULL) OR (status = ANY (ARRAY['confirmed'::text, 'reverted'::text, 'failed'::text]))))"
    expect(hasExactConstraint([catalog], migration)).toBe(true)
  })

  test('preserves exact IN-list matching', () => {
    const expected = "CHECK ((status IN ('confirmed', 'reverted', 'failed')))"
    expect(hasExactConstraint([expected], expected)).toBe(true)
  })

  test('normalizes PostgreSQL ANY arrays with casts', () => {
    const expected = "CHECK ((status IN ('confirmed', 'reverted', 'failed')))"
    const catalog = "CHECK ((status = ANY (ARRAY['confirmed'::text, 'reverted'::text, 'failed'::text]::text[])))"
    expect(hasExactConstraint([catalog], expected)).toBe(true)
  })

  test('rejects a different allowed status list', () => {
    const expected = "CHECK ((status IN ('confirmed', 'reverted', 'failed')))"
    const incompatible = "CHECK ((status = ANY (ARRAY['confirmed'::text, 'reverted'::text])))"
    expect(hasExactConstraint([incompatible], expected)).toBe(false)
  })

  test('rejects reordered or additional status values', () => {
    const expected = "CHECK ((status IN ('confirmed', 'reverted', 'failed')))"
    const reordered = "CHECK ((status = ANY (ARRAY['failed'::text, 'reverted'::text, 'confirmed'::text])))"
    const additional = "CHECK ((status = ANY (ARRAY['confirmed'::text, 'reverted'::text, 'failed'::text, 'pending'::text])))"
    expect(hasExactConstraint([reordered], expected)).toBe(false)
    expect(hasExactConstraint([additional], expected)).toBe(false)
  })

  test('rejects a missing constraint', () => {
    expect(hasExactConstraint([], "CHECK ((status IN ('confirmed', 'reverted', 'failed')))")).toBe(false)
  })

  test('accepts a plain receipt verifier implementation', async () => {
    const fake: ArcReceiptVerifier = {
      async verifyUsdcTransferReceipt(hash) {
        return { kind: 'pending', hash, chainId: ARC_TESTNET_CHAIN_ID }
      },
    }
    const result = await fake.verifyUsdcTransferReceipt(
      `0x${'0'.repeat(64)}`,
      {
        chainId: ARC_TESTNET_CHAIN_ID,
        tokenAddress: ARC_TESTNET_USDC_ADDRESS,
        senderAddress: '0x2222222222222222222222222222222222222222',
        destinationAddress: '0x3333333333333333333333333333333333333333',
        amountBaseUnits: 1_000_000n,
      },
    )
    expect(result.kind).toBe('pending')
  })
})

describe('Arc settlement transaction harness', () => {
  test('reports placeholder metadata without exposing parameter values', async () => {
    const diagnostics: SettlementQueryDiagnostic[] = []
    const original = Object.assign(new Error('bind message supplies 3 parameters, but prepared statement requires 4'), { code: '08P01' })
    const rawQuery: SettlementQueryFunction = async () => { throw original }
    const query = instrumentSettlementQuery(rawQuery, (diagnostic) => diagnostics.push(diagnostic))

    await expect(query('SELECT $1, $2, $3, $4', ['secret-one', 'secret-two', 'secret-three'])).rejects.toBe(original)

    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0]).toMatchObject({ placeholderMax: 4, parameterCount: 3, errorCode: '08P01' })
    expect(JSON.stringify(diagnostics)).not.toContain('secret-')
  })

  test('handles query-config diagnostics and reports a matching three-parameter query', async () => {
    const diagnostics: SettlementQueryDiagnostic[] = []
    const original = Object.assign(new Error('query failed'), { code: 'XX000' })
    const rawQuery: SettlementQueryFunction = async () => { throw original }
    const query = instrumentSettlementQuery(rawQuery, (diagnostic) => diagnostics.push(diagnostic))

    await expect(query({ text: "SELECT $1, $2, $3, '[secret-value]'", values: ['one', 'two', 'three'] })).rejects.toBe(original)

    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0]).toMatchObject({ placeholderMax: 3, parameterCount: 3, errorCode: 'XX000' })
    expect(diagnostics[0]?.sql).not.toContain('secret-value')
    expect(JSON.stringify(diagnostics)).not.toContain('one')
  })

  test('successful queries produce no diagnostics', async () => {
    const diagnostics: SettlementQueryDiagnostic[] = []
    const query = instrumentSettlementQuery(async () => ({ rows: [] }), (diagnostic) => diagnostics.push(diagnostic))

    await expect(query('SELECT $1', ['secret-value'])).resolves.toEqual({ rows: [] })
    expect(diagnostics).toEqual([])
  })

  test('ignores placeholder-like text in quoted strings, identifiers, comments, and dollar quotes', async () => {
    const cases = [
      { sql: "SELECT '$4', \"$5\", -- $6\n $1", placeholderMax: 1 },
      { sql: "SELECT 'escaped '' secret $4', $2", placeholderMax: 2 },
      { sql: '/* $4 /* nested $5 */ still $6 */ SELECT $1', placeholderMax: 1 },
      { sql: 'SELECT $tag$ secret $4 $tag$, $3', placeholderMax: 3 },
    ]

    for (const { sql, placeholderMax } of cases) {
      const diagnostics: SettlementQueryDiagnostic[] = []
      const query = instrumentSettlementQuery(async () => { throw new Error('query failed') }, (diagnostic) => diagnostics.push(diagnostic))

      await expect(query(sql, ['secret-value', 'another-secret', 'third-secret', 'fourth-secret'])).rejects.toThrow('query failed')
      expect(diagnostics[0]?.placeholderMax).toBe(placeholderMax)
      expect(JSON.stringify(diagnostics)).not.toContain('secret')
    }
  })

  test('instruments pool and connected-client queries without changing arguments', async () => {
    const diagnostics: SettlementQueryDiagnostic[] = []
    const poolCalls: unknown[][] = []
    const clientCalls: unknown[][] = []
    const poolError = new Error('pool query failed')
    const clientError = new Error('client query failed')
    let failPool = true
    let failClient = true
    const rawClient = {
      async query(...args: unknown[]) {
        clientCalls.push(args)
        if (failClient) throw clientError
        return { rows: [] } as QueryResult
      },
      release() {},
    }
    const rawPool = {
      async query(...args: unknown[]) {
        poolCalls.push(args)
        if (failPool) throw poolError
        return { rows: [] } as QueryResult
      },
      async connect() {
        return rawClient
      },
    } as unknown as Pool
    const pool = instrumentSettlementPool(rawPool, (diagnostic) => diagnostics.push(diagnostic))

    await expect(pool.query('SELECT $1', ['pool-secret'])).rejects.toBe(poolError)
    const client = await pool.connect()
    await expect(client.query('SELECT $1', ['client-secret'])).rejects.toBe(clientError)
    expect(poolCalls).toEqual([['SELECT $1', ['pool-secret']]])
    expect(clientCalls).toEqual([['SELECT $1', ['client-secret']]])
    expect(diagnostics).toHaveLength(2)
    expect(JSON.stringify(diagnostics)).not.toContain('pool-secret')
    expect(JSON.stringify(diagnostics)).not.toContain('client-secret')

    failPool = false
    failClient = false
    await pool.query('SELECT 1')
    await client.query('SELECT 1')
    expect(diagnostics).toHaveLength(2)
    expect(poolCalls).toEqual([['SELECT $1', ['pool-secret']], ['SELECT 1']])
    expect(clientCalls).toEqual([['SELECT $1', ['client-secret']], ['SELECT 1']])
  })

  test('task fixture INSERT supplies all four placeholders', () => {
    const ids = newFixtureIds()
    const details = queryDetails([taskFixtureInsertSql, taskFixtureInsertValues(ids)])

    expect(details.placeholderMax).toBe(4)
    expect(details.parameterCount).toBe(4)
    expect(taskFixtureInsertValues(ids)[2]).toBe(ids.planId)
  })

  test('controls lifecycle while allowing parameterized queries', async () => {
    const fake = fakeSettlementPool()
    const result = await withSettlementTransaction(fake.pool, async (client) => {
      await client.query('SELECT $1', ['fixture-value'])
      return 'committed'
    })

    expect(result).toBe('committed')
    expect(fake.calls.map(({ text }) => text)).toEqual([
      'BEGIN',
      "SET LOCAL statement_timeout = '5000ms'",
      "SET LOCAL lock_timeout = '1000ms'",
      'SELECT $1',
      'COMMIT',
    ])
    expect(fake.calls[3]?.values).toEqual(['fixture-value'])
    expect(fake.releases).toEqual([false])
  })

  test('rejects transaction control, multiple statements, and unsupported query shapes', async () => {
    const queries: unknown[] = [
      'COMMIT',
      '/* leading comment */ ROLLBACK',
      'SAVEPOINT settlement_savepoint',
      'START TRANSACTION',
      'SELECT 1; SELECT 2',
    ]

    for (const query of queries) {
      const fake = fakeSettlementPool()
      await expect(withSettlementTransaction(fake.pool, async (client) => {
        await client.query(query as string)
      })).rejects.toThrow()
      expect(fake.calls).toContainEqual({ text: 'ROLLBACK', values: undefined })
      expect(fake.releases).toEqual([true])
    }

    const fake = fakeSettlementPool()
    await expect(withSettlementTransaction(fake.pool, async (client) => {
      await (client.query as unknown as (query: unknown) => Promise<unknown>)({ text: 'SELECT 1' })
    })).rejects.toThrow('SQL string')
    expect(fake.releases).toEqual([true])
  })

  test('rejects extra query arguments while preserving one- and two-argument queries', async () => {
    const parameterized = fakeSettlementPool()
    await withSettlementTransaction(parameterized.pool, async (client) => {
      await client.query('SELECT 1')
      await client.query('SELECT $1', ['value'])
    })
    expect(parameterized.calls.map(({ text }) => text)).toContain('SELECT 1')
    expect(parameterized.calls.map(({ text }) => text)).toContain('SELECT $1')

    const extraArgument = fakeSettlementPool()
    await expect(withSettlementTransaction(extraArgument.pool, async (client) => {
      await (client.query as unknown as (...args: unknown[]) => Promise<unknown>)('SELECT 1', [], () => undefined)
    })).rejects.toThrow('one or two arguments')
    expect(extraArgument.releases).toEqual([true])
  })

  test('rejects zero query arguments', async () => {
    const fake = fakeSettlementPool()
    await expect(withSettlementTransaction(fake.pool, async (client) => {
      await (client.query as unknown as (...args: unknown[]) => Promise<unknown>)()
    })).rejects.toThrow('one or two arguments')
    expect(fake.releases).toEqual([true])
  })

  test('preserves callback errors when rollback also fails and destroys once', async () => {
    const fake = fakeSettlementPool({ rollbackFails: true, releaseFails: true })
    const original = new Error('callback failed')
    await expect(withSettlementTransaction(fake.pool, async () => {
      throw original
    })).rejects.toBe(original)

    expect(fake.calls).toContainEqual({ text: 'ROLLBACK', values: undefined })
    expect(fake.releases).toEqual([true])
  })

  test('preserves the callback error when client release also fails', async () => {
    const fake = fakeSettlementPool({ releaseFails: true })
    const original = new Error('callback failed')
    await expect(withSettlementTransaction(fake.pool, async () => {
      throw original
    })).rejects.toBe(original)
    expect(fake.releases).toEqual([true])
  })

  test('surfaces a release failure after a successful callback', async () => {
    const fake = fakeSettlementPool({ releaseFails: true })
    await expect(withSettlementTransaction(fake.pool, async () => 'committed'))
      .rejects.toThrow('release failed')
    expect(fake.releases).toEqual([false])
  })

  test('preserves a commit error when release also fails', async () => {
    const fake = fakeSettlementPool({ commitFails: true, releaseFails: true })
    await expect(withSettlementTransaction(fake.pool, async () => 'committed'))
      .rejects.toThrow('commit failed')
    expect(fake.calls).toContainEqual({ text: 'ROLLBACK', values: undefined })
    expect(fake.releases).toEqual([true])
  })

  test('preserves a timeout setup error when release also fails', async () => {
    const fake = fakeSettlementPool({ timeoutSetupFails: true, releaseFails: true })
    await expect(withSettlementTransaction(fake.pool, async () => 'committed'))
      .rejects.toThrow('timeout setup failed')
    expect(fake.calls).toContainEqual({ text: 'ROLLBACK', values: undefined })
    expect(fake.releases).toEqual([true])
  })

  test('releases exactly once on each lifecycle failure path', async () => {
    const cases = [
      { name: 'callback', options: {}, operation: async () => { throw new Error('callback failed') } },
      { name: 'rollback', options: { rollbackFails: true }, operation: async () => { throw new Error('callback failed') } },
      { name: 'commit', options: { commitFails: true }, operation: async () => 'committed' },
      { name: 'timeout setup', options: { timeoutSetupFails: true }, operation: async () => 'committed' },
    ] as const

    for (const lifecycleCase of cases) {
      const fake = fakeSettlementPool(lifecycleCase.options)
      await expect(withSettlementTransaction(fake.pool, lifecycleCase.operation)).rejects.toThrow()
      expect(fake.releases).toHaveLength(1)
    }
  })
})
