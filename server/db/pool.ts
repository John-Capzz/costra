import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg'
import { getDatabaseConfig, type DatabaseEnvironment } from './config'
import type { TransactionClient } from '../repositories/types'

export type DatabasePool = Pick<Pool, 'connect' | 'query' | 'end'>

export function createDatabasePool(environment: DatabaseEnvironment = process.env): Pool {
  return new Pool(getDatabaseConfig(environment))
}

const TRANSACTION_CONTROL = /^(BEGIN|START|COMMIT|END|ROLLBACK|ABORT|SAVEPOINT|RELEASE)\b/i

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

function assertScopedQuery(sql: unknown): asserts sql is string {
  if (typeof sql !== 'string') {
    throw new TypeError('Transaction-scoped queries must use a SQL string.')
  }
  if (sql.includes(';')) {
    throw new Error('Multi-statement SQL is not allowed through the transaction-scoped client.')
  }
  if (TRANSACTION_CONTROL.test(stripLeadingSqlComments(sql))) {
    throw new Error('Transaction control is owned by withDatabaseTransaction().')
  }
}

export async function withDatabaseClient<T>(
  pool: Pick<Pool, 'connect'>,
  operation: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect()
  try {
    return await operation(client)
  } finally {
    client.release()
  }
}

/** Runs one operation on one client with an explicit transaction boundary. */
export async function withDatabaseTransaction<T>(
  pool: Pick<Pool, 'connect'>,
  operation: (client: TransactionClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect()
  let destroyClient = false
  let active = true
  try {
    try {
      await client.query('BEGIN')
    } catch (error) {
      destroyClient = true
      throw error
    }

    const transactionClient = {
      async query<R extends QueryResultRow = QueryResultRow>(text: string, values?: readonly unknown[]): Promise<QueryResult<R>> {
        if (!active) throw new Error('The transaction-scoped client is no longer active.')
        assertScopedQuery(text)
        return (client.query as unknown as (queryText: string, queryValues?: readonly unknown[]) => Promise<QueryResult<R>>)(text, values)
      },
    } as unknown as TransactionClient

    let result: T
    try {
      result = await operation(transactionClient)
    } catch (error) {
      try {
        await client.query('ROLLBACK')
      } catch {
        destroyClient = true
      }
      throw error
    }

    try {
      await client.query('COMMIT')
    } catch (error) {
      // COMMIT may have reached PostgreSQL before the connection failed.
      // Never reuse a client with an uncertain transaction outcome.
      destroyClient = true
      throw error
    }
    return result
  } finally {
    active = false
    try {
      client.release(destroyClient)
    } catch {
      // Cleanup errors must not replace the original operation error.
    }
  }
}

let defaultPool: Pool | undefined

export function getDefaultDatabasePool(): Pool {
  defaultPool ??= createDatabasePool()
  return defaultPool
}

export async function closeDefaultDatabasePool(): Promise<void> {
  if (!defaultPool) return
  const pool = defaultPool
  defaultPool = undefined
  await pool.end()
}
