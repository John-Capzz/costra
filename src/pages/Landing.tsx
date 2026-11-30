import { ArrowRight, Bot, Braces, ShieldCheck } from 'lucide-react'
import { Link } from 'react-router-dom'
import { DolphinLogo } from '@/components/ui/DolphinLogo'

const audiences = [
  { icon: Braces, title: 'Developers', text: 'Give autonomous agents a precise economic plan, budget boundary, and reconciliation trail through the SDK and REST API.' },
  { icon: Bot, title: 'Task operators', text: 'Run agent work with a clear view of what it should cost, what it actually costs, and where every dollar went.' },
  { icon: ShieldCheck, title: 'Marketplace builders', text: 'Add accountable spending controls to every agent without rebuilding payments, policy, and reporting from scratch.' },
]

export default function Landing() {
  return (
    <main className="min-h-screen px-6 py-7" style={{ background: 'var(--bg)', color: 'var(--ink)' }}>
      <nav className="mx-auto flex max-w-6xl items-center justify-between">
        <Link to="/" aria-label="COSTRA home"><DolphinLogo size="md" /></Link>
        <Link to="/login" className="text-sm font-semibold text-[var(--accent-text)]">Get started</Link>
      </nav>
      <section className="mx-auto max-w-6xl pb-20 pt-24 text-center sm:pt-32">
        <p className="text-[11px] font-semibold uppercase tracking-[0.24em] text-[var(--accent-text)]">The economic layer for autonomous agents</p>
        <h1 className="display mx-auto mt-5 max-w-4xl text-5xl font-bold leading-[1.02] sm:text-7xl">Make every agent task financially accountable.</h1>
        <p className="mx-auto mt-6 max-w-2xl text-base leading-7 text-[var(--muted)] sm:text-lg">COSTRA turns agent intent into a plan, a budget, controlled execution, and a reconciliation trail — from the first estimate to the final USDC receipt.</p>
        <div className="mt-9 flex flex-wrap justify-center gap-3">
          <Link to="/demo" className="inline-flex items-center gap-2 rounded-[var(--radius-md)] bg-[var(--accent)] px-5 py-3 text-sm font-semibold text-white">Try the Demo <ArrowRight size={16} /></Link>
          <Link to="/login" className="rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] px-5 py-3 text-sm font-semibold text-[var(--ink)]">Get started</Link>
        </div>
      </section>
      <section className="mx-auto grid max-w-6xl gap-4 md:grid-cols-3">
        {audiences.map(({ icon: Icon, title, text }) => <article key={title} className="rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--surface)] p-6"><Icon size={20} className="text-[var(--accent-text)]" /><h2 className="mt-8 text-lg font-semibold">{title}</h2><p className="mt-2 text-sm leading-6 text-[var(--muted)]">{text}</p></article>)}
      </section>
      <p className="mx-auto mt-12 max-w-6xl text-center text-xs text-[var(--muted)]">Arc Testnet · USDC · PLAN → BUDGET → EXECUTE → TRACK → RECONCILE</p>
    </main>
  )
}
