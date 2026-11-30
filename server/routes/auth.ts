import { Router, type RequestHandler } from 'express'
import { AuthenticationError, ConflictError, UnavailableError, ValidationError } from '../errors'
import type { BrowserSessionStore } from '../auth/browser-session'
import { createCsrfToken, createSessionToken, hashSessionToken, verifyPassword } from '../auth/browser-session'
import { createPostgresBrowserSessionStore } from '../auth/postgres-browser-store'
import { clearGoogleStateCookie, clearSessionCookie, getCookie, GOOGLE_STATE_COOKIE, setGoogleStateCookie, setSessionCookie } from '../middleware/cookies'
import { requireAuthenticatedPrincipal } from '../auth/authorization'
import { csrfProtection } from '../middleware/csrf'
import { getDefaultDatabasePool } from '../db/pool'
import { provisionCircleUser, requestCircleEmailOtp, validateCircleIdentityInput } from '../services/circle-auth'
import type { DatabasePool } from '../repositories/types'
import { createWalletAuthChallenge, authenticateWallet, validateWalletAddress, validateWalletAuthInput } from '../services/wallet-auth'
import { authenticateEmail, requestEmailLogin } from '../services/email-auth'
import { createRateLimiter } from '../middleware/rateLimit'
import { authenticateGoogleCallback, createGoogleAuthorizationRequest } from '../services/google-auth'

const SESSION_TTL_MS = 8 * 60 * 60 * 1000

function credentials(body: unknown): { email: string; password: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ValidationError('Request body must be a JSON object.')
  const input = body as Record<string, unknown>
  if (typeof input.email !== 'string' || input.email.trim().length < 3 || input.email.length > 320) throw new ValidationError('email must be a valid bounded string.')
  if (typeof input.password !== 'string' || input.password.length < 8 || input.password.length > 256) throw new ValidationError('password must be between 8 and 256 characters.')
  return { email: input.email.trim(), password: input.password }
}

export function createAuthRouter(auth: RequestHandler, store?: BrowserSessionStore, db?: DatabasePool) {
  const sessions = store ?? createPostgresBrowserSessionStore()
  const router = Router()
  const emailLoginRequestRateLimit = createRateLimiter({ maxRequests: 5, prefix: 'email-login' })

  router.get('/google/start', async (_req, res, next) => {
    try {
      const request = await createGoogleAuthorizationRequest(db ?? getDefaultDatabasePool())
      setGoogleStateCookie(res, request.state)
      res.redirect(request.url)
    } catch (error) { next(error) }
  })

  router.get('/google/callback', async (req, res, next) => {
    try {
      const state = typeof req.query.state === 'string' ? req.query.state : ''
      const code = typeof req.query.code === 'string' ? req.query.code : ''
      const stateCookie = getCookie(req, GOOGLE_STATE_COOKIE)
      if (!state || !stateCookie || state !== stateCookie) throw new ValidationError('The Google sign-in request is invalid or expired.')
      const result = await authenticateGoogleCallback(db ?? getDefaultDatabasePool(), sessions, { state, code }, {
        userAgent: req.get('user-agent') ?? undefined,
        ipAddress: req.ip,
      })
      clearGoogleStateCookie(res)
      setSessionCookie(res, result.token, result.expiresAt)
      res.redirect(`${result.appUrl}/dashboard`)
    } catch (error) {
      clearGoogleStateCookie(res)
      const target = process.env.COSTRA_APP_URL?.trim() || process.env.CORS_ORIGIN?.trim() || 'http://localhost:5173'
      const errorCode = error instanceof ValidationError ? 'invalid_google_auth' : error instanceof ConflictError ? 'google_account_not_linked' : 'google_unavailable'
      res.redirect(`${target.replace(/\/$/, '')}/login?error=${encodeURIComponent(errorCode)}`)
    }
  })

  router.post('/circle/otp', async (req, res, next) => {
    try {
      const input = req.body as Record<string, unknown> | null
      if (!input || typeof input.email !== 'string' || typeof input.deviceId !== 'string') {
        throw new ValidationError('email and deviceId are required.')
      }
      const response = await requestCircleEmailOtp(input.email.trim().toLowerCase(), input.deviceId.trim())
      res.json({ deviceToken: response.data?.deviceToken ?? null, deviceId: input.deviceId.trim() })
    } catch (error) {
      if (error instanceof ValidationError || error instanceof AuthenticationError) return next(error)
      next(new UnavailableError('Circle authentication is temporarily unavailable.', error))
    }
  })

  const circleSession = async (req: Parameters<RequestHandler>[0], res: Parameters<RequestHandler>[1], next: Parameters<RequestHandler>[2]) => {
    try {
      const input = validateCircleIdentityInput(req.body)
      const result = await provisionCircleUser(db ?? getDefaultDatabasePool(), sessions, input, {
        userAgent: req.get('user-agent') ?? undefined,
        ipAddress: req.ip,
      })
      setSessionCookie(res, result.token, result.expiresAt)
      res.json({ user: { id: result.user.id, email: result.user.email, name: result.user.name }, expiresAt: result.expiresAt.toISOString(), csrfToken: result.csrfToken, authMethod: 'browser_session' })
    } catch (error) {
      if (error instanceof ValidationError || error instanceof AuthenticationError || error instanceof UnavailableError) return next(error)
      next(new UnavailableError('Circle authentication is temporarily unavailable.', error))
    }
  }

  router.post('/circle/signup', circleSession)
  router.post('/circle/login', circleSession)

  router.post('/wallet/nonce', async (req, res, next) => {
    try {
      const walletAddress = validateWalletAddress(req.body?.address)
      const challenge = await createWalletAuthChallenge(db ?? getDefaultDatabasePool(), walletAddress)
      res.json(challenge)
    } catch (error) { next(error) }
  })

  router.post('/wallet/verify', async (req, res, next) => {
    try {
      const result = await authenticateWallet(db ?? getDefaultDatabasePool(), sessions, validateWalletAuthInput(req.body), {
        userAgent: req.get('user-agent') ?? undefined,
        ipAddress: req.ip,
      })
      setSessionCookie(res, result.token, result.expiresAt)
      res.json({ user: { id: result.user.id, email: result.user.email, name: result.user.name }, expiresAt: result.expiresAt.toISOString(), csrfToken: result.csrfToken, authMethod: 'browser_session' })
    } catch (error) { next(error) }
  })

  router.post('/email/request', emailLoginRequestRateLimit, async (req, res, next) => {
    try {
      await requestEmailLogin(db ?? getDefaultDatabasePool(), req.body?.email)
      res.json({ ok: true, message: 'If the email is eligible, a sign-in link has been sent.' })
    } catch (error) {
      if (error instanceof ValidationError || error instanceof UnavailableError) return next(error)
      next(new UnavailableError('Email sign-in is temporarily unavailable.', error))
    }
  })

  router.post('/email/verify', async (req, res, next) => {
    try {
      const result = await authenticateEmail(db ?? getDefaultDatabasePool(), sessions, req.body?.token, {
        userAgent: req.get('user-agent') ?? undefined,
        ipAddress: req.ip,
      })
      setSessionCookie(res, result.token, result.expiresAt)
      res.json({ user: { id: result.user.id, email: result.user.email, name: result.user.name }, expiresAt: result.expiresAt.toISOString(), csrfToken: result.csrfToken, authMethod: 'browser_session' })
    } catch (error) {
      if (error instanceof AuthenticationError) return next(error)
      next(new UnavailableError('Email sign-in is temporarily unavailable.', error))
    }
  })

  router.get('/csrf', auth, (req, res, next) => {
    try {
      requireAuthenticatedPrincipal(req.principal)
      if (req.principal?.authMethod !== 'browser_session' || !req.browserSession) {
        throw new AuthenticationError('An active browser session is required.')
      }
      res.json({ csrfToken: req.browserSession.csrfToken })
    } catch (error) { next(error) }
  })

  router.post('/login', async (req, res, next) => {
    try {
      const input = credentials(req.body)
      const user = await sessions.findUserPassword(input.email)
      const valid = await verifyPassword(input.password, user?.passwordHash ?? null)
      if (!user || !valid) throw new AuthenticationError('Invalid email or password.')
      const token = createSessionToken()
      const csrfToken = createCsrfToken()
      const expiresAt = new Date(Date.now() + SESSION_TTL_MS)
      const session = await sessions.createSession({
        userId: user.id,
        tokenHash: hashSessionToken(token),
        csrfToken,
        expiresAt,
        userAgent: req.get('user-agent')?.slice(0, 512),
        ipAddress: req.ip,
      })
      setSessionCookie(res, token, session.expiresAt)
      res.json({ user: { id: user.id, email: user.email, name: user.name }, expiresAt: session.expiresAt.toISOString(), csrfToken })
    } catch (error) {
      if (error instanceof AuthenticationError || error instanceof ValidationError) return next(error)
      next(new UnavailableError('Authentication service is temporarily unavailable.', error))
    }
  })

  router.use(['/logout', '/me'], auth)
  router.post('/logout', csrfProtection, async (req, res, next) => {
    try {
      requireAuthenticatedPrincipal(req.principal)
      if (req.browserSession) await sessions.revokeSession(req.browserSession.sessionId, new Date())
      clearSessionCookie(res)
      res.status(204).send()
    } catch (error) { next(error) }
  })

  router.get('/me', (req, res, next) => {
    try {
      const principal = requireAuthenticatedPrincipal(req.principal)
      res.json({ user: { id: principal.userId, email: principal.email ?? null, name: principal.name ?? null }, authMethod: principal.authMethod })
    } catch (error) { next(error) }
  })

  return router
}
