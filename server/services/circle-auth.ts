import { randomUUID } from 'node:crypto'
import { initiateUserControlledWalletsClient, Blockchain } from '@circle-fin/user-controlled-wallets'
import { withDatabaseClient } from '../db/pool'
import type { Queryable } from '../repositories/types'
import { createCsrfToken, createSessionToken, hashSessionToken } from '../auth/browser-session'
import type { BrowserSessionStore } from '../auth/browser-session'
import { UnavailableError, ValidationError } from '../errors'

const SESSION_TTL_MS = 8 * 60 * 60 * 1000

export interface CircleIdentityInput {
  email: string
  circleUserToken: string
  encryptionKey?: string
  walletAddress?: string
}

export interface CircleProvisionedUser {
  id: string
  email: string
  name: string | null
  circleUserId: string
  walletAddress: string | null
}

function circleClient() {
  const apiKey = process.env.CIRCLE_API_KEY?.trim()
  if (!apiKey) throw new UnavailableError('Circle authentication is not configured.')
  return initiateUserControlledWalletsClient({ apiKey })
}

function readBodyString(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maxLength) {
    throw new ValidationError(`${field} must be a non-empty bounded string.`)
  }
  return value.trim()
}

export function validateCircleIdentityInput(body: unknown): CircleIdentityInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ValidationError('Request body must be a JSON object.')
  const input = body as Record<string, unknown>
  const email = readBodyString(input.email, 'email', 320).toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ValidationError('email must be valid.')
  const circleUserToken = readBodyString(input.circleUserToken, 'circleUserToken', 8_192)
  const encryptionKey = input.encryptionKey === undefined ? undefined : readBodyString(input.encryptionKey, 'encryptionKey', 8_192)
  const walletAddress = input.walletAddress === undefined ? undefined : readBodyString(input.walletAddress, 'walletAddress', 42)
  if (walletAddress && !/^0x[0-9a-fA-F]{40}$/.test(walletAddress)) throw new ValidationError('walletAddress must be a valid EVM address.')
  return { email, circleUserToken, encryptionKey, walletAddress }
}

export async function provisionCircleUser(
  db: Pick<import('pg').Pool, 'connect'>,
  sessions: BrowserSessionStore,
  input: CircleIdentityInput,
  requestContext: { userAgent?: string; ipAddress?: string },
) {
  let circleUser: { id?: string }
  let walletAddress = input.walletAddress ?? null
  try {
    const client = circleClient()
    const response = await client.getUserStatus({ userToken: input.circleUserToken })
    circleUser = response.data ?? {}
    if (!circleUser.id) throw new Error('Circle did not return a user identity.')
    if (!walletAddress) {
      const wallets = await client.listWallets({ userToken: input.circleUserToken, blockchain: Blockchain.ArcTestnet })
      const wallet = wallets.data?.wallets?.[0] as { address?: string } | undefined
      walletAddress = wallet?.address ?? null
    }
  } catch (error) {
    if (error instanceof ValidationError || error instanceof UnavailableError) throw error
    throw new UnavailableError('Circle authentication could not be verified.', error)
  }

  const user = await withDatabaseClient(db, async (client) => {
    const query = client as Queryable
    const result = await query.query<CircleProvisionedUser>(
      `INSERT INTO users (email, name, circle_user_id, wallet_address)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (circle_user_id) DO UPDATE SET
         email = EXCLUDED.email,
         name = COALESCE(EXCLUDED.name, users.name),
         wallet_address = COALESCE(EXCLUDED.wallet_address, users.wallet_address),
         updated_at = NOW()
       RETURNING id::text AS id, email, name, circle_user_id AS "circleUserId", wallet_address AS "walletAddress"`,
      [input.email, null, circleUser.id, walletAddress],
    )
    const row = result.rows[0]
    if (!row) throw new Error('Circle user provisioning returned no user.')
    await query.query(
      `INSERT INTO agents (user_id, name, description, wallet_address)
       SELECT $1, 'COSTRA Research Agent', 'Default in-house research agent.', $2
       WHERE NOT EXISTS (
         SELECT 1 FROM agents WHERE user_id = $1 AND name = 'COSTRA Research Agent'
       )`,
      [row.id, row.walletAddress],
    )
    return row
  })

  const token = createSessionToken()
  const csrfToken = createCsrfToken()
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS)
  const session = await sessions.createSession({
    userId: user.id,
    tokenHash: hashSessionToken(token),
    csrfToken,
    expiresAt,
    userAgent: requestContext.userAgent?.slice(0, 512),
    ipAddress: requestContext.ipAddress,
  })
  return { user, token, csrfToken, expiresAt: session.expiresAt }
}

export async function requestCircleEmailOtp(email: string, deviceId: string) {
  const client = circleClient()
  return client.createDeviceTokenForEmailLogin({ email, deviceId, idempotencyKey: randomUUID() }).catch((error: unknown) => {
    console.error('Circle OTP request failed:', error)
    throw error
  })
}
