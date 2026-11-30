import { useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useAuth } from '@/lib/auth'
import { costraApi } from '@/lib/api-client'
import { DolphinLogo } from '@/components/ui/DolphinLogo'

export default function CircleAuth({ mode }: { mode: 'signup' | 'login' }) {
  const { circleSignup, circleLogin } = useAuth()
  const navigate = useNavigate()
  const [email, setEmail] = useState('')
  const [deviceId] = useState(() => crypto.randomUUID())
  const [deviceToken, setDeviceToken] = useState('')
  const [circleUserToken, setCircleUserToken] = useState('')
  const [encryptionKey, setEncryptionKey] = useState('')
  const [walletAddress, setWalletAddress] = useState('')
  const [sent, setSent] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function requestOtp() {
    setBusy(true); setError(null)
    try { const response = await costraApi.circleOtp(email, deviceId); setDeviceToken(response.deviceToken ?? ''); setSent(true) }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Circle could not send the verification email.') }
    finally { setBusy(false) }
  }

  async function submit() {
    setBusy(true); setError(null)
    try {
      const input = { email, circleUserToken, encryptionKey: encryptionKey || undefined, walletAddress: walletAddress || undefined }
      if (mode === 'signup') await circleSignup(input); else await circleLogin(input)
      navigate('/dashboard', { replace: true })
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Circle authentication failed.') }
    finally { setBusy(false) }
  }

  return <main className="relative min-h-screen flex items-center justify-center px-6 py-10" style={{ background: 'var(--bg)' }}><Link to="/" aria-label="COSTRA home" className="absolute left-6 top-7"><DolphinLogo size="md" /></Link><div className="w-full max-w-md rounded-xl p-7" style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}><h1 className="text-2xl font-semibold">{mode === 'signup' ? 'Create your COSTRA account' : 'Sign in to COSTRA'}</h1><p className="mt-2 text-sm text-[var(--muted)]">Verify your email with Circle and continue with a wallet on Arc Testnet.</p>
    <label className="block mt-7 text-sm">Email<input required type="email" value={email} onChange={(event) => setEmail(event.target.value)} className="mt-2 w-full rounded-md px-3 py-2" style={{ background: 'var(--bg)', border: '1px solid var(--border)', color: 'var(--ink)' }} /></label>
    {!sent ? <button type="button" onClick={() => { void requestOtp() }} disabled={busy || !email} className="mt-5 w-full rounded-md px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50" style={{ background: 'var(--accent)' }}>{busy ? 'Sending...' : 'Send verification email'}</button> : <>
      <p className="mt-4 text-xs text-[var(--muted)]">Circle verification started{deviceToken ? '. Complete the Circle OTP flow, then paste the returned user token below.' : '.'}</p>
      <label className="block mt-4 text-sm">Circle user token<input required value={circleUserToken} onChange={(event) => setCircleUserToken(event.target.value)} className="mt-2 w-full rounded-md px-3 py-2" style={{ background: 'var(--bg)', border: '1px solid var(--border)', color: 'var(--ink)' }} /></label>
      <label className="block mt-4 text-sm">Encryption key <span className="text-[var(--muted)]">(if returned by Circle)</span><input value={encryptionKey} onChange={(event) => setEncryptionKey(event.target.value)} className="mt-2 w-full rounded-md px-3 py-2" style={{ background: 'var(--bg)', border: '1px solid var(--border)', color: 'var(--ink)' }} /></label>
      {mode === 'signup' && <label className="block mt-4 text-sm">Wallet address <span className="text-[var(--muted)]">(optional)</span><input value={walletAddress} onChange={(event) => setWalletAddress(event.target.value)} placeholder="0x..." className="mt-2 w-full rounded-md px-3 py-2" style={{ background: 'var(--bg)', border: '1px solid var(--border)', color: 'var(--ink)' }} /></label>}
      <button type="button" onClick={() => { void submit() }} disabled={busy || !circleUserToken} className="mt-5 w-full rounded-md px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50" style={{ background: 'var(--accent)' }}>{busy ? 'Verifying...' : mode === 'signup' ? 'Create account' : 'Sign in'}</button>
    </>}
    {error && <p role="alert" className="mt-4 text-sm text-[var(--danger)]">{error}</p>}<p className="mt-6 text-center text-sm text-[var(--muted)]">{mode === 'signup' ? <>Already have an account? <Link to="/login" className="font-semibold text-[var(--accent-text)]">Sign in</Link></> : <>New to COSTRA? <Link to="/signup" className="font-semibold text-[var(--accent-text)]">Get started</Link></>}</p>
  </div></main>
}
