import { afterEach, describe, expect, test } from 'bun:test'
import { createSign, generateKeyPairSync } from 'node:crypto'
import { createGoogleAuthorizationRequest, resetGoogleKeyCacheForTests, verifyGoogleIdentityToken } from '../server/services/google-auth'
import { UnavailableError } from '../server/errors'

const originalEnv = { ...process.env }

afterEach(() => {
  process.env = { ...originalEnv }
  resetGoogleKeyCacheForTests()
})

function segment(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

function signedToken(payload: Record<string, unknown>, privateKey: ReturnType<typeof generateKeyPairSync>['privateKey']): string {
  const header = segment({ alg: 'RS256', kid: 'test-key', typ: 'JWT' })
  const body = segment(payload)
  const signer = createSign('RSA-SHA256')
  signer.update(`${header}.${body}`)
  signer.end()
  return `${header}.${body}.${signer.sign(privateKey, 'base64url')}`
}

describe('Google authentication foundation', () => {
  test('fails closed when Google configuration is missing', async () => {
    delete process.env.GOOGLE_CLIENT_ID
    delete process.env.GOOGLE_CLIENT_SECRET
    const db = { query: async () => ({ rows: [] }) }
    await expect(createGoogleAuthorizationRequest(db)).rejects.toBeInstanceOf(UnavailableError)
  })

  test('creates a state-bound PKCE authorization request without exposing the client secret', async () => {
    process.env.GOOGLE_CLIENT_ID = 'google-client-id'
    process.env.GOOGLE_CLIENT_SECRET = 'google-client-secret'
    process.env.GOOGLE_REDIRECT_URI = 'http://localhost:3001/api/v1/auth/google/callback'
    const calls: Array<{ text: string; values?: readonly unknown[] }> = []
    const db = {
      query: async (text: string, values?: readonly unknown[]) => {
        calls.push({ text, values })
        return { rows: [] }
      },
    }

    const result = await createGoogleAuthorizationRequest(db)
    const url = new URL(result.url)
    expect(url.origin).toBe('https://accounts.google.com')
    expect(url.searchParams.get('client_id')).toBe('google-client-id')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('state')).toBe(result.state)
    expect(url.search).not.toContain('google-client-secret')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.values?.[0]).not.toBe(result.state)
    expect(typeof calls[0]?.values?.[0]).toBe('string')
    expect(typeof calls[0]?.values?.[1]).toBe('string')
  })

  test('accepts a correctly signed Google identity token and rejects invalid claims', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const jwk = publicKey.export({ format: 'jwk' }) as { kty: string; n: string; e: string }
    const previousFetch = globalThis.fetch
    globalThis.fetch = async () => new Response(JSON.stringify({ keys: [{ ...jwk, kid: 'test-key', alg: 'RS256', use: 'sig' }] }), { status: 200 })
    try {
      const valid = signedToken({ iss: 'https://accounts.google.com', aud: 'google-client-id', sub: 'google-subject', email: 'user@example.com', email_verified: true, name: 'User', exp: Math.floor(Date.now() / 1000) + 300 }, privateKey)
      await expect(verifyGoogleIdentityToken(valid, 'google-client-id')).resolves.toMatchObject({ subject: 'google-subject', email: 'user@example.com' })

      const unverifiedEmail = signedToken({ iss: 'https://accounts.google.com', aud: 'google-client-id', sub: 'google-subject', email: 'user@example.com', email_verified: false, exp: Math.floor(Date.now() / 1000) + 300 }, privateKey)
      await expect(verifyGoogleIdentityToken(unverifiedEmail, 'google-client-id')).rejects.toThrow('not verified')

      const wrongAudience = signedToken({ iss: 'https://accounts.google.com', aud: 'wrong-client-id', sub: 'google-subject', email: 'user@example.com', exp: Math.floor(Date.now() / 1000) + 300 }, privateKey)
      await expect(verifyGoogleIdentityToken(wrongAudience, 'google-client-id')).rejects.toThrow('audience')

      const expired = signedToken({ iss: 'https://accounts.google.com', aud: 'google-client-id', sub: 'google-subject', email: 'user@example.com', exp: Math.floor(Date.now() / 1000) - 1 }, privateKey)
      await expect(verifyGoogleIdentityToken(expired, 'google-client-id')).rejects.toThrow('expired')
    } finally {
      globalThis.fetch = previousFetch
    }
  })
})
