import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import type { AuthSessionResponse, AuthUser, CircleAuthInput } from './api-client'
import { costraApi, ApiClientError } from './api-client'

interface AuthContextValue {
  user: AuthUser | null
  loading: boolean
  error: string | null
  login(email: string, password: string): Promise<void>
  circleSignup(input: CircleAuthInput): Promise<void>
  circleLogin(input: CircleAuthInput): Promise<void>
  walletLogin(input: { address: string; nonce: string; signature: `0x${string}` }): Promise<void>
  emailLogin(token: string): Promise<void>
  logout(): Promise<void>
}

const AuthContext = createContext<AuthContextValue | null>(null)

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const emailLogin = useCallback(async (token: string) => {
    setError(null)
    const session = await costraApi.emailLoginVerify(token)
    setUser(session.user)
  }, [])

  useEffect(() => {
    let active = true
    void costraApi.getCurrentUser().then(async (session) => {
      await costraApi.getCsrf()
      if (active) { setUser(session.user); setLoading(false) }
    }).catch((reason: unknown) => {
      if (!active) return
      setUser(null)
      setLoading(false)
      if (!(reason instanceof ApiClientError) || reason.status !== 401) setError('Unable to check the COSTRA session.')
    })
    return () => { active = false }
  }, [])

  const value = useMemo<AuthContextValue>(() => ({
    user,
    loading,
    error,
    async login(email, password) {
      setError(null)
      const session: AuthSessionResponse = await costraApi.login(email, password)
      setUser(session.user)
    },
    async circleSignup(input) {
      setError(null)
      const session = await costraApi.circleSignup(input)
      setUser(session.user)
    },
    async circleLogin(input) {
      setError(null)
      const session = await costraApi.circleLogin(input)
      setUser(session.user)
    },
    async walletLogin(input) {
      setError(null)
      const session = await costraApi.walletLogin(input)
      setUser(session.user)
    },
    emailLogin,
    async logout() {
      await costraApi.logout()
      setUser(null)
    },
  }), [user, loading, error, emailLogin])

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext)
  if (!context) throw new Error('useAuth must be used within AuthProvider.')
  return context
}
