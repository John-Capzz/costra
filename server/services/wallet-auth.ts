import { randomUUID } from 'node:crypto'
import { verifyMessage } from 'viem'
import { withDatabaseClient } from '../db/pool'
import type { Queryable } from '../repositories/types'
import type { BrowserSessionStore } from '../auth/browser-session'
import { createCsrfToken, createSessionToken, hashSessionToken } from '../auth/browser-session'
import { ValidationError, AuthenticationError } from '../errors'

const NONCE_TTL_MS = 5 * 60 * 1000
const SESSION_TTL_MS = 8 * 60 * 60 * 1000

export interface WalletAuthInput {
  address: string
  nonce: string
  signature: `0x${string}`
}

function address(value: unknown): string {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(value)) throw new ValidationError('A valid EVM wallet address is required.')
  return value.toLowerCase()
}

export function validateWalletAddress(value: unknown): string {
  return address(value)
}

export function validateWalletAuthInput(body: unknown): WalletAuthInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ValidationError('Request body must be a JSON object.')
  const input = body as Record<string, unknown>
  const walletAddress = address(input.address)
  if (typeof input.nonce !== 'string' || input.nonce.length < 20 || input.nonce.length > 128) throw new ValidationError('nonce is invalid.')
  if (typeof input.signature !== 'string' || !/^0x[0-9a-fA-F]+$/.test(input.signature)) throw new ValidationError('signature is invalid.')
  return { address: walletAddress, nonce: input.nonce, signature: input.signature as `0x${string}` }
}

export async function createWalletAuthChallenge(db: Pick<import('pg').Pool, 'query'>, walletAddress: string) {
  const nonce = randomUUID()
  const message = `COSTRA wallet sign-in\nNonce: ${nonce}\nWallet: ${walletAddress}`
  const expiresAt = new Date(Date.now() + NONCE_TTL_MS)
  await db.query(
    `INSERT INTO wallet_auth_nonces (wallet_address, nonce, message, expires_at)
     VALUES ($1, $2, $3, $4)`,
    [walletAddress, nonce, message, expiresAt],
  )
  return { nonce, message, expiresAt: expiresAt.toISOString() }
}

export async function authenticateWallet(
  db: Pick<import('pg').Pool, 'connect' | 'query'>,
  sessions: BrowserSessionStore,
  input: WalletAuthInput,
  requestContext: { userAgent?: string; ipAddress?: string },
) {
  const challenge = await withDatabaseClient(db, async (client) => {
    const result = await (client as Queryable).query<{ message: string }>(
      `UPDATE wallet_auth_nonces
          SET used_at = NOW()
        WHERE wallet_address = $1 AND nonce = $2 AND used_at IS NULL AND expires_at > NOW()
      RETURNING message`,
      [input.address, input.nonce],
    )
    return result.rows[0] ?? null
  })
  if (!challenge) throw new AuthenticationError('The wallet sign-in challenge is invalid or expired.')

  let valid = false
  try { valid = await verifyMessage({ address: input.address as `0x${string}`, message: challenge.message, signature: input.signature }) } catch { valid = false }
  if (!valid) throw new AuthenticationError('The wallet signature could not be verified.')

  const user = await db.query<{ id: string; email: string | null; name: string | null }>(
    `INSERT INTO users (wallet_address)
     VALUES ($1)
     ON CONFLICT (wallet_address) DO UPDATE SET updated_at = NOW()
     RETURNING id::text AS id, email, name`,
    [input.address],
  )
  const row = user.rows[0]
  if (!row) throw new AuthenticationError('The wallet identity could not be provisioned.')
  await db.query(
    `INSERT INTO agents (user_id, name, description, wallet_address)
     SELECT $1, 'COSTRA Research Agent', 'Default in-house research agent.', $2
     WHERE NOT EXISTS (SELECT 1 FROM agents WHERE user_id = $1 AND name = 'COSTRA Research Agent')`,
    [row.id, input.address],
  )

  const token = createSessionToken()
  const csrfToken = createCsrfToken()
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS)
  const session = await sessions.createSession({ userId: row.id, tokenHash: hashSessionToken(token), csrfToken, expiresAt, userAgent: requestContext.userAgent?.slice(0, 512), ipAddress: requestContext.ipAddress })
  return { user: row, token, csrfToken, expiresAt: session.expiresAt }
}
