import { createHash, randomBytes } from 'node:crypto'
import type { Pool } from 'pg'
import type { BrowserSessionStore } from '../auth/browser-session'
import { createCsrfToken, createSessionToken, hashSessionToken } from '../auth/browser-session'
import { AuthenticationError, UnavailableError, ValidationError } from '../errors'

const MAGIC_LINK_TTL_MS = 15 * 60 * 1000
const SESSION_TTL_MS = 8 * 60 * 60 * 1000

function normalizeEmail(value: unknown): string {
  if (typeof value !== 'string') throw new ValidationError('A valid email address is required.')
  const email = value.trim().toLowerCase()
  if (email.length < 3 || email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new ValidationError('A valid email address is required.')
  }
  return email
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function appUrl(): string {
  return (process.env.COSTRA_APP_URL?.trim() || process.env.CORS_ORIGIN?.trim() || 'http://localhost:5173').replace(/\/$/, '')
}

function requiredEmailConfig(name: 'RESEND_API_KEY' | 'COSTRA_EMAIL_FROM'): string {
  const value = process.env[name]?.trim()
  if (!value) throw new UnavailableError(`Email sign-in is not configured: ${name} is missing.`)
  return value
}

function magicLinkHtml(link: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta http-equiv="X-UA-Compatible" content="IE=edge"><title>Sign in to COSTRA</title></head><body style="margin:0;background-color:#f5f7fb;color:#172033;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:24px"><table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation" style="width:100%;background-color:#f5f7fb"><tr><td align="center" style="padding-top:40px;padding-bottom:40px"><table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation" style="width:100%;max-width:600px;background-color:#ffffff"><tr><td style="padding:40px"><h1 style="margin-top:0;margin-bottom:16px;color:#172033;font-family:Arial,Helvetica,sans-serif;font-size:28px;line-height:34px">Sign in to COSTRA</h1><p style="margin-top:0;margin-bottom:24px;color:#526078;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:24px">Use the button below to securely sign in. This link expires in 15 minutes.</p><table cellpadding="0" cellspacing="0" border="0" role="presentation"><tr><td bgcolor="#2563eb" style="background-color:#2563eb"><a href="${link}" style="display:inline-block;padding-top:13px;padding-right:22px;padding-bottom:13px;padding-left:22px;color:#ffffff;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:22px;text-decoration:none">Sign in to COSTRA</a></td></tr></table><p style="margin-top:28px;margin-bottom:0;color:#526078;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:21px">If you did not request this email, you can safely ignore it.</p></td></tr></table></td></tr></table></body></html>`
}

export async function requestEmailLogin(db: Pick<Pool, 'query'>, emailInput: unknown): Promise<void> {
  const email = normalizeEmail(emailInput)
  const token = randomBytes(32).toString('hex')
  const tokenHash = hashToken(token)
  const expiresAt = new Date(Date.now() + MAGIC_LINK_TTL_MS)

  await db.query('DELETE FROM email_auth_tokens WHERE email = $1 OR expires_at <= NOW()', [email])
  await db.query(
    `INSERT INTO email_auth_tokens (email, token_hash, expires_at)
     VALUES ($1, $2, $3)`,
    [email, tokenHash, expiresAt],
  )

  const apiKey = requiredEmailConfig('RESEND_API_KEY')
  const from = requiredEmailConfig('COSTRA_EMAIL_FROM')
  const link = `${appUrl()}/login?token=${encodeURIComponent(token)}`
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': `costra-email-login-${tokenHash}`,
    },
    body: JSON.stringify({
      from,
      to: [email],
      subject: 'Sign in to COSTRA',
      html: magicLinkHtml(link),
      text: `Sign in to COSTRA: ${link}\n\nThis link expires in 15 minutes. If you did not request it, ignore this email.`,
    }),
    signal: AbortSignal.timeout(10_000),
  }).catch((error: unknown) => { throw new UnavailableError('The email provider is temporarily unavailable.', error) })

  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new UnavailableError('The email provider rejected the sign-in email.', detail)
  }
}

export async function authenticateEmail(
  db: Pick<Pool, 'query'>,
  sessions: BrowserSessionStore,
  tokenInput: unknown,
  requestContext: { userAgent?: string; ipAddress?: string },
) {
  if (typeof tokenInput !== 'string' || !/^[a-f0-9]{64}$/.test(tokenInput)) {
    throw new AuthenticationError('The email sign-in link is invalid or expired.')
  }

  const result = await db.query<{ email: string }>(
    `UPDATE email_auth_tokens
        SET used_at = NOW()
      WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW()
    RETURNING email`,
    [hashToken(tokenInput)],
  )
  const row = result.rows[0]
  if (!row) throw new AuthenticationError('The email sign-in link is invalid or expired.')

  const user = await db.query<{ id: string; email: string; name: string | null }>(
    `INSERT INTO users (email)
     VALUES ($1)
     ON CONFLICT (email) DO UPDATE SET updated_at = NOW()
     RETURNING id::text AS id, email, name`,
    [row.email],
  )
  const userRow = user.rows[0]
  if (!userRow) throw new AuthenticationError('The email identity could not be provisioned.')

  await db.query(
    `INSERT INTO agents (user_id, name, description)
     SELECT $1, 'COSTRA Research Agent', 'Default in-house research agent.'
     WHERE NOT EXISTS (SELECT 1 FROM agents WHERE user_id = $1 AND name = 'COSTRA Research Agent')`,
    [userRow.id],
  )

  const token = createSessionToken()
  const csrfToken = createCsrfToken()
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS)
  const session = await sessions.createSession({
    userId: userRow.id,
    tokenHash: hashSessionToken(token),
    csrfToken,
    expiresAt,
    userAgent: requestContext.userAgent?.slice(0, 512),
    ipAddress: requestContext.ipAddress,
  })
  return { user: userRow, token, csrfToken, expiresAt: session.expiresAt }
}
