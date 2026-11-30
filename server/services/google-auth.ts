import { createHash, createPublicKey, createVerify, randomBytes } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { BrowserSessionStore } from '../auth/browser-session'
import { createCsrfToken, createSessionToken, hashSessionToken } from '../auth/browser-session'
import { withDatabaseClient } from '../db/pool'
import type { Queryable } from '../repositories/types'
import { ConflictError, UnavailableError, ValidationError } from '../errors'

const GOOGLE_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com'])
const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth'
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token'
const GOOGLE_JWKS_ENDPOINT = 'https://www.googleapis.com/oauth2/v3/certs'
const GOOGLE_STATE_TTL_MS = 10 * 60 * 1000
const SESSION_TTL_MS = 8 * 60 * 60 * 1000

interface GoogleConfig {
  clientId: string
  clientSecret: string
  redirectUri: string
  appUrl: string
}

interface GoogleIdentity {
  subject: string
  email: string
  name: string | null
}

interface GoogleJwk {
  kid: string
  kty: string
  alg?: string
  use?: string
  n: string
  e: string
}

let jwksCache: { expiresAt: number; keys: GoogleJwk[] } | undefined

function required(name: 'GOOGLE_CLIENT_ID' | 'GOOGLE_CLIENT_SECRET'): string {
  const value = process.env[name]?.trim()
  if (!value) throw new UnavailableError(`Google authentication is not configured: ${name} is missing.`)
  return value
}

function appUrl(): string {
  return (process.env.COSTRA_APP_URL?.trim() || process.env.CORS_ORIGIN?.trim() || 'http://localhost:5173').replace(/\/$/, '')
}

function config(): GoogleConfig {
  return {
    clientId: required('GOOGLE_CLIENT_ID'),
    clientSecret: required('GOOGLE_CLIENT_SECRET'),
    redirectUri: process.env.GOOGLE_REDIRECT_URI?.trim() || `${process.env.COSTRA_API_URL?.trim() || 'http://localhost:3001'}/api/v1/auth/google/callback`,
    appUrl: appUrl(),
  }
}

function hash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'utf8').digest('base64url')
}

export async function createGoogleAuthorizationRequest(db: Queryable): Promise<{ url: string; state: string }> {
  const google = config()
  const state = randomBytes(32).toString('base64url')
  const codeVerifier = randomBytes(32).toString('base64url')
  const params = new URLSearchParams({
    client_id: google.clientId,
    redirect_uri: google.redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    code_challenge: pkceChallenge(codeVerifier),
    code_challenge_method: 'S256',
    access_type: 'online',
    prompt: 'select_account',
  })
  await db.query(
    `INSERT INTO google_oauth_states (state_hash, code_verifier, expires_at)
     VALUES ($1, $2, $3)`,
    [hash(state), codeVerifier, new Date(Date.now() + GOOGLE_STATE_TTL_MS)],
  )
  return { url: `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`, state }
}

async function consumeState(db: Queryable, state: string): Promise<string> {
  const result = await db.query<{ code_verifier: string }>(
    `UPDATE google_oauth_states
        SET used_at = NOW()
      WHERE state_hash = $1 AND used_at IS NULL AND expires_at > NOW()
    RETURNING code_verifier`,
    [hash(state)],
  )
  const row = result.rows[0]
  if (!row) throw new ValidationError('The Google sign-in request is invalid or expired.')
  return row.code_verifier
}

async function exchangeCode(google: GoogleConfig, code: string, codeVerifier: string): Promise<string> {
  const response = await fetch(GOOGLE_TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      code,
      client_id: google.clientId,
      client_secret: google.clientSecret,
      redirect_uri: google.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: codeVerifier,
    }),
    signal: AbortSignal.timeout(10_000),
  }).catch((error: unknown) => { throw new UnavailableError('Google authentication is temporarily unavailable.', error) })
  if (!response.ok) throw new UnavailableError('Google authentication is temporarily unavailable.')
  const body = await response.json() as { id_token?: unknown }
  if (typeof body.id_token !== 'string') throw new UnavailableError('Google did not return a valid identity token.')
  return body.id_token
}

function decodeSegment(segment: string): Record<string, unknown> {
  try {
    const value = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as unknown
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('object expected')
    return value as Record<string, unknown>
  } catch {
    throw new ValidationError('The Google identity token is malformed.')
  }
}

async function googleKeys(forceRefresh = false): Promise<GoogleJwk[]> {
  if (!forceRefresh && jwksCache && jwksCache.expiresAt > Date.now()) return jwksCache.keys
  const response = await fetch(GOOGLE_JWKS_ENDPOINT, { signal: AbortSignal.timeout(10_000) }).catch((error: unknown) => { throw new UnavailableError('Google authentication is temporarily unavailable.', error) })
  if (!response.ok) throw new UnavailableError('Google authentication is temporarily unavailable.')
  const body = await response.json() as { keys?: GoogleJwk[] }
  if (!Array.isArray(body.keys)) throw new UnavailableError('Google authentication keys are unavailable.')
  jwksCache = { keys: body.keys, expiresAt: Date.now() + 60 * 60 * 1000 }
  return body.keys
}

export async function verifyGoogleIdentityToken(idToken: string, clientId: string): Promise<GoogleIdentity> {
  const parts = idToken.split('.')
  if (parts.length !== 3) throw new ValidationError('The Google identity token is malformed.')
  const header = decodeSegment(parts[0])
  const payload = decodeSegment(parts[1])
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new ValidationError('The Google identity token is invalid.')
  const keys = await googleKeys()
  let jwk = keys.find((key) => key.kid === header.kid)
  if (!jwk) jwk = (await googleKeys(true)).find((key) => key.kid === header.kid)
  if (!jwk) throw new ValidationError('The Google identity token is invalid.')
  const verifier = createVerify('RSA-SHA256')
  verifier.update(`${parts[0]}.${parts[1]}`)
  verifier.end()
  let valid = false
  try { valid = verifier.verify(createPublicKey({ key: jwk, format: 'jwk' } as unknown as Parameters<typeof createPublicKey>[0]), parts[2], 'base64url') } catch { valid = false }
  if (!valid) throw new ValidationError('The Google identity token is invalid.')
  if (typeof payload.iss !== 'string' || !GOOGLE_ISSUERS.has(payload.iss)) throw new ValidationError('The Google identity token issuer is invalid.')
  if (payload.aud !== clientId) throw new ValidationError('The Google identity token audience is invalid.')
  if (typeof payload.sub !== 'string' || payload.sub.length === 0) throw new ValidationError('The Google identity token subject is invalid.')
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp <= Math.floor(Date.now() / 1000)) throw new ValidationError('The Google identity token has expired.')
  if (payload.email_verified !== true) throw new ValidationError('Google email is not verified.')
  if (typeof payload.email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.email)) throw new ValidationError('Google did not provide a valid email identity.')
  return { subject: payload.sub, email: payload.email.trim().toLowerCase(), name: typeof payload.name === 'string' ? payload.name.slice(0, 200) : null }
}

async function provisionUser(client: PoolClient, identity: GoogleIdentity): Promise<{ id: string; email: string; name: string | null }> {
  const query = client as Queryable
  const existing = await query.query<{ id: string; email: string; name: string | null }>(
    `SELECT u.id::text AS id, u.email, u.name
       FROM auth_identities i JOIN users u ON u.id = i.user_id
      WHERE i.provider = 'google' AND i.provider_subject = $1
      LIMIT 1`,
    [identity.subject],
  )
  if (existing.rows[0]) return existing.rows[0]
  const emailOwner = await query.query<{ id: string }>('SELECT id::text AS id FROM users WHERE lower(email) = lower($1) LIMIT 1', [identity.email])
  if (emailOwner.rows[0]) throw new ConflictError('This Google account is not linked to the existing COSTRA account.')
  const user = await query.query<{ id: string; email: string; name: string | null }>(
    `INSERT INTO users (email, name) VALUES ($1, $2) RETURNING id::text AS id, email, name`,
    [identity.email, identity.name],
  )
  const row = user.rows[0]
  if (!row) throw new UnavailableError('Google account provisioning failed.')
  await query.query(
    `INSERT INTO auth_identities (user_id, provider, provider_subject, email)
     VALUES ($1, 'google', $2, $3)`,
    [row.id, identity.subject, identity.email],
  )
  await query.query(
    `INSERT INTO agents (user_id, name, description)
     VALUES ($1, 'COSTRA Research Agent', 'Default in-house research agent.')`,
    [row.id],
  )
  return row
}

export async function authenticateGoogleCallback(
  db: Pick<import('pg').Pool, 'connect'>,
  sessions: BrowserSessionStore,
  input: { state: string; code: string },
  requestContext: { userAgent?: string; ipAddress?: string },
) {
  if (!input.state || !input.code) throw new ValidationError('The Google sign-in callback is incomplete.')
  const google = config()
  const verifier = await withDatabaseClient(db, (client) => consumeState(client as Queryable, input.state))
  const idToken = await exchangeCode(google, input.code, verifier)
  const identity = await verifyGoogleIdentityToken(idToken, google.clientId)
  const user = await withDatabaseClient(db, async (client) => {
    await client.query('BEGIN')
    try {
      const result = await provisionUser(client, identity)
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined)
      throw error
    }
  })
  const sessionToken = createSessionToken()
  const csrfToken = createCsrfToken()
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS)
  const session = await sessions.createSession({ userId: user.id, tokenHash: hashSessionToken(sessionToken), csrfToken, expiresAt, userAgent: requestContext.userAgent?.slice(0, 512), ipAddress: requestContext.ipAddress })
  return { user, token: sessionToken, csrfToken, expiresAt: session.expiresAt, appUrl: google.appUrl }
}

export function resetGoogleKeyCacheForTests(): void {
  jwksCache = undefined
}
