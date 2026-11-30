import { useEffect, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { useConnect, useSignMessage } from 'wagmi'
import { costraApi } from '@/lib/api-client'
import { useAuth } from '@/lib/auth'
import { DolphinLogo } from '@/components/ui/DolphinLogo'

export default function Access() {
  const { walletLogin, emailLogin } = useAuth()
  const navigate = useNavigate()
  const { connectAsync, connectors } = useConnect()
  const { signMessageAsync } = useSignMessage()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [email, setEmail] = useState('')
  const [emailSent, setEmailSent] = useState(false)
  const [searchParams, setSearchParams] = useSearchParams()

  useEffect(() => {
    const token = searchParams.get('token')
    if (!token) return
    void emailLogin(token).then(() => {
      setSearchParams({}, { replace: true })
      navigate('/dashboard', { replace: true })
    }).catch((reason: unknown) => {
      setError(reason instanceof Error ? reason.message : 'This sign-in link is invalid or expired.')
      setBusy(false)
    })
  }, [emailLogin, navigate, searchParams, setSearchParams])

  function continueWithGoogle() {
    window.location.assign(costraApi.googleStartUrl())
  }

  async function connectWallet() {
    setBusy(true); setError(null)
    try {
      const connector = connectors[0]
      if (!connector) throw new Error('No browser wallet connector is available.')
      const connection = await connectAsync({ connector })
      const address = connection.accounts[0]
      if (!address) throw new Error('The wallet did not provide an address.')
      const challenge = await costraApi.walletChallenge(address)
      const signature = await signMessageAsync({ message: challenge.message })
      await walletLogin({ address, nonce: challenge.nonce, signature })
      navigate('/dashboard', { replace: true })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Wallet connection failed.')
    } finally { setBusy(false) }
  }

  async function requestEmailLink() {
    setBusy(true); setError(null); setEmailSent(false)
    try {
      await costraApi.emailLoginRequest(email)
      setEmailSent(true)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to send the sign-in link.')
    } finally { setBusy(false) }
  }

  const googleError = searchParams.get('error')
  const googleMessage = googleError === 'google_account_not_linked'
    ? 'This Google account is not linked to the existing COSTRA account.'
    : googleError ? 'Google sign-in could not be completed.' : null

  return <main className="relative flex min-h-screen items-center justify-center px-6 py-10" style={{ background: 'var(--bg)' }}><Link to="/" aria-label="COSTRA home" className="absolute left-6 top-7"><DolphinLogo size="md" /></Link><div className="w-full max-w-md rounded-xl border border-[var(--border)] bg-[var(--surface)] p-7"><h1 className="text-2xl font-semibold text-[var(--ink)]">Get started with COSTRA</h1><p className="mt-2 text-sm leading-6 text-[var(--muted)]">Create an account or sign in without connecting a wallet.</p><button type="button" onClick={continueWithGoogle} disabled={busy} className="mt-7 w-full rounded-md border border-[var(--border)] px-4 py-3 text-sm font-semibold text-[var(--ink)] disabled:opacity-50">Continue with Google</button><div className="my-6 flex items-center gap-3 text-xs uppercase tracking-[0.16em] text-[var(--muted)]"><span className="h-px flex-1 bg-[var(--border)]" />or<span className="h-px flex-1 bg-[var(--border)]" /></div><form onSubmit={(event) => { event.preventDefault(); void requestEmailLink() }}><label htmlFor="email" className="text-sm font-medium text-[var(--ink)]">Email address</label><input id="email" type="email" required autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="you@example.com" className="mt-2 w-full rounded-md border border-[var(--border)] bg-transparent px-3 py-3 text-sm text-[var(--ink)] outline-none focus:border-[var(--accent)]" /><button type="submit" disabled={busy} className="mt-3 w-full rounded-md border border-[var(--border)] px-4 py-3 text-sm font-semibold text-[var(--ink)] disabled:opacity-50">Continue with email</button></form><button type="button" onClick={() => { void connectWallet() }} disabled={busy} className="mt-3 w-full rounded-md px-4 py-3 text-sm font-semibold text-white disabled:opacity-50" style={{ background: 'var(--accent)' }}>{busy ? 'Connecting...' : 'Connect wallet'}</button>{emailSent && <p className="mt-4 text-sm text-[var(--success)]">Check your inbox for a COSTRA sign-in link. It expires in 15 minutes.</p>}{(error || googleMessage) && <p role="alert" className="mt-4 text-sm text-[var(--danger)]">{error || googleMessage}</p>}<p className="mt-6 text-center text-sm text-[var(--muted)]">Explore without connecting? <Link to="/demo" className="font-semibold text-[var(--accent-text)]">Try the demo</Link></p></div></main>
}
