import { useEffect, useMemo, useRef, useState } from 'react'
import {
  TrendingUp,
  TrendingDown,
  Wallet,
  Target,
  Pencil,
  Check,
  X,
  PiggyBank,
  PlusCircle,
  Layers,
  ChevronRight
} from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import { paycheckFlow } from '../../supabase/functions/_shared/paycheck.ts'
import PaycheckPanel from '../components/PaycheckPanel'
import ReportModal from '../components/ReportModal.jsx'
import { supabase } from '../lib/supabase'
import { formatPeso, monthRange, todayISO } from '../lib/utils'
import {
  bufferSummary as computeBufferSummary,
  formatMoney,
  kindOf,
  reportCategory,
  round2,
  summarize,
  walletPhp,
  walletTotals
} from '../lib/ledger'
import {
  BUFFER_CARRYOVER_CATEGORY, categoryBg
} from '../lib/constants'
import { loadLedger, useLedger } from '../lib/useLedger'
import MonthSelector from '../components/MonthSelector.jsx'
import { useAuth } from '../contexts/AuthContext.jsx'
import { useCategories } from '../contexts/CategoriesContext.jsx'
import { useConfirm } from '../contexts/ConfirmContext.jsx'

const EF_WITHDRAWAL_CATEGORY = 'EF withdrawal'

export default function Dashboard() {
  const { user } = useAuth()
  const { notify } = useConfirm()
  const { allIncome, allExpense } = useCategories()
  const navigate = useNavigate()
  const [detail, setDetail] = useState(null)
  const [showSpending, setShowSpending] = useState(false)
  const now = new Date()
  const [year, setYear] = useState(now.getFullYear())
  const [month, setMonth] = useState(now.getMonth())
  const { transactions, transfers, rows, wallets, rates, kinds, settings, paydays, loading, refreshing, error, reload } = useLedger(user.id)
  const { start, end } = monthRange(year, month)
  const inMonth = row => row.date >= start && row.date < end
  const txs = rows.filter(inMonth)
  const [carryDraft, setCarryDraft] = useState('')
  const [savingCarry, setSavingCarry] = useState(false)
  const claimingRef = useRef(false)

  const efBase = Number(settings.emergency_fund_current || 0)
  const today = todayISO()
  const plan = paycheckFlow(wallets, transactions,
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date()), settings.paycheck_plan)
  const efTarget = Number(settings.emergency_fund_target ?? (plan ? 100000 : 0))
  const efDeposits = useMemo(() => transactions.reduce((sum, t) => {
    if (t.date > today) return sum
    if (t.category === 'Emergency Fund') return sum + Number(t.expense || 0)
    if (t.category === EF_WITHDRAWAL_CATEGORY) return sum - Number(t.income || 0)
    return sum
  }, 0), [transactions, today])
  const [editingEf, setEditingEf] = useState(false)
  const [efDraft, setEfDraft] = useState({ base: '', target: '' })
  const activeWallets = wallets.filter(w => w.is_active)
  const savingsWallets = activeWallets.filter(w => w.kind === 'savings')
  const bufferSummary = useMemo(() => computeBufferSummary(rows, year, month), [rows, year, month])
  const monthSummary = summarize(txs, kinds)
  const totals = (() => {
    let income = 0
    let expense = 0
    const byCategory = Object.create(null)
    const saved = new Map()
    let voo = 0
    txs.forEach((t) => {
      const inc = Number(t.income) || 0
      const exp = Number(t.expense) || 0
      income += inc
      expense += exp
      const cat = reportCategory(t)
      if (!byCategory[cat]) byCategory[cat] = { income: 0, expense: 0 }
      byCategory[cat].income += inc
      if (exp && (t.plan_action === 'save' || kindOf(t.category, kinds) === 'savings')) {
        const name = t.voo ? 'VOO · Wise USD' : cat
        if (t.voo) voo += t.original_amount
        saved.set(name, round2((saved.get(name) || 0) + exp))
      } else byCategory[cat].expense += exp
    })
    return {
      availableMoney: income, expense, net: monthSummary.left, byCategory, saved, voo: round2(voo),
      positiveAdjustments: round2(income - monthSummary.income),
      negativeAdjustments: round2(expense - monthSummary.spending - monthSummary.saved)
    }
  })()

  useEffect(() => {
    const amount = Math.max(0, bufferSummary.availableFromPast)
    setCarryDraft(amount > 0 ? amount.toFixed(2) : '')
  }, [bufferSummary.availableFromPast, year, month])

  const categoryRows = (preferred, side) => [...new Set([...preferred, ...Object.keys(totals.byCategory)])]
    .map(cat => ({ cat, amount: totals.byCategory[cat]?.[side] || 0 }))
    .filter(row => row.amount > 0)
  const incomeRows = categoryRows(allIncome, 'income')
  const expenses = round2(totals.expense - monthSummary.saved)
  const { saved, voo } = totals
  const savingsRows = Array.from(saved, ([cat, amount]) => ({ cat, amount }))
  const expenseRows = categoryRows(allExpense, 'expense')
  const largest = [...expenseRows].filter(row => kindOf(row.cat, kinds) !== 'excluded')
    .sort((a, b) => b.amount - a.amount).slice(0, 2)
  const otherSpending = round2(monthSummary.spending - largest.reduce((sum, row) => sum + row.amount, 0))
  const toggleDetail = name => setDetail(current => current === name ? null : name)

  const efCurrent = efBase + efDeposits
  const efPercent = efTarget > 0 ? Math.min(100, (efCurrent / efTarget) * 100) : 0
  const efThisMonth = txs.reduce((sum, t) => {
    if (t.date > today) return sum
    if (t.category === 'Emergency Fund') return sum + Number(t.expense || 0)
    if (t.category === EF_WITHDRAWAL_CATEGORY) return sum - Number(t.income || 0)
    return sum
  }, 0)

  const saveCarryover = async (e) => {
    e.preventDefault()
    // Hard lock: ignore rapid repeat clicks while a claim is already running.
    if (claimingRef.current) return

    const amount = Number(carryDraft)
    if (!amount || amount <= 0) return

    claimingRef.current = true
    setSavingCarry(true)
    try {
      const fresh = await loadLedger(user.id)
      const available = computeBufferSummary(fresh.rows, year, month).availableFromPast
      if (amount > available + 0.009) {
        await notify({
          title: 'Amount too high',
          message: `You can only add up to ${formatPeso(available)} from your past buffer.`,
        })
        setCarryDraft(available > 0 ? available.toFixed(2) : '')
        reload()
        return
      }

      const current = new Date()
      const date = current.getFullYear() === year && current.getMonth() === month
        ? todayISO()
        : `${year}-${String(month + 1).padStart(2, '0')}-01`

      const { error } = await supabase.from('transactions').insert({
        date,
        category: BUFFER_CARRYOVER_CATEGORY,
        income: amount,
        expense: 0,
        notes: 'Added from previous month buffers',
        user_id: user.id
      })
      if (error) {
        await notify({ title: 'Something went wrong', message: 'Failed to add buffer: ' + error.message, tone: 'danger' })
        return
      }
    } catch (error) {
      await notify({ title: 'Check available buffer', message: error.message, tone: 'danger' })
    } finally {
      setSavingCarry(false)
      claimingRef.current = false
      reload()
    }
  }

  const startEditEf = () => {
    setEfDraft({ base: String(efBase), target: String(efTarget) })
    setEditingEf(true)
  }
  const saveEf = async () => {
    const base = Number(efDraft.base) || 0
    const tgt = Number(efDraft.target) || 0
    const { error } = await supabase.from('settings').upsert([
      { key: 'emergency_fund_current', value: String(base), user_id: user.id },
      { key: 'emergency_fund_target', value: String(tgt), user_id: user.id }
    ], { onConflict: 'user_id,key' })
    if (error) return notify({ title: 'Could not save emergency fund', message: error.message, tone: 'danger' })
    reload()
    setEditingEf(false)
  }

  if (loading) return <div className="card text-sm">Loading balances…</div>
  if (error) return <div role="alert" className="card">Could not sync balances. <button onClick={reload} className="underline">Retry</button></div>

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Dashboard</h1>
          <p className="text-sm text-slate-500">Monthly overview of your finances</p>
        </div>
        <MonthSelector
          year={year}
          month={month}
          onChange={(y, m) => { setYear(y); setMonth(m); setDetail(null) }}
        />
      </div>

      {plan && <PaycheckPanel plan={plan} payday={paydays.at(-1)} />}
      <section aria-label="Monthly overview" className="grid grid-cols-2 xl:grid-cols-4 gap-3 sm:gap-4">
        <SummaryCard
          label="Funds in"
          value={totals.availableMoney}
          icon={<TrendingUp className="w-5 h-5" />}
          accent="text-income bg-income/10"
          lines={[
            { label: 'Earned', value: monthSummary.earned },
            { label: 'Own funds', value: monthSummary.funding },
            { label: 'Repaid', value: monthSummary.repaid },
            { label: 'Carried in', value: monthSummary.carried },
            { label: 'Adjustments', value: totals.positiveAdjustments }
          ].filter(line => line.value > 0)}
          actionLabel="Add income"
          onClick={() => navigate('/transactions', {
            state: { quickAdd: { category: 'Salary', year, month } }
          })}
        />
        <SummaryCard
          label="Expenses"
          value={expenses}
          icon={<TrendingDown className="w-5 h-5" />}
          accent="text-expense bg-expense/10"
          lines={[
            ...largest.map(row => ({ label: row.cat, value: row.amount })),
            ...(otherSpending > 0
              ? [{ label: 'Other', value: otherSpending }]
              : []),
            ...(totals.negativeAdjustments > 0 ? [{ label: 'Adjustments', value: totals.negativeAdjustments }] : [])
          ]}
          actionLabel="See spending"
          onClick={() => setShowSpending(true)}
        />
        <SummaryCard
          label="Investments & Savings"
          value={monthSummary.saved}
          icon={<PiggyBank className="w-5 h-5" />}
          accent="text-savings bg-savings/10"
          lines={voo ? [
            { label: 'VOO ' + formatMoney(voo, 'USD', { decimals: Number.isInteger(voo) ? 0 : 2 }), value: saved.get('VOO · Wise USD') },
            { label: 'Other', value: round2(monthSummary.saved - saved.get('VOO · Wise USD')) }
          ].filter(line => line.value > 0) : []}
          actionLabel={detail === 'saved' ? 'Hide breakdown' : 'See breakdown'}
          expanded={detail === 'saved'}
          onClick={() => toggleDetail('saved')}
        />
        <SummaryCard
          label={plan ? "Monthly remainder" : "Buffer"}
          value={totals.net}
          icon={<Wallet className="w-5 h-5" />}
          accent={totals.net >= 0 ? 'text-emerald-500 bg-emerald-500/10' : 'text-expense bg-expense/10'}
          highlight
          sublabel="After expenses and allocations"
          actionLabel={detail === 'month' ? 'Hide calculation' : 'See calculation'}
          expanded={detail === 'month'}
          onClick={() => toggleDetail('month')}
        />
      </section>
      {detail === 'saved' && (
        <div className="space-y-2">
          <CategoryList title="Investments & Savings by Category" rows={savingsRows} loading={loading} type="savings" />
          {plan && <p className="text-sm text-slate-500">
            VOO allocations use the salary rate. Change the amount for each payday in Transactions. The dollars stay in Wise.
            Log a purchase from Wise USD under Investments with “VOO” in the notes to use the reserve once.
          </p>}
        </div>
      )}
      {detail === 'month' && <MonthBreakdown summary={monthSummary} />}

      {showSpending && (
        <ReportModal
          view="expenses"
          txs={transactions.filter(inMonth)}
          wallets={wallets}
          transfers={transfers.filter(inMonth)}
          kinds={kinds}
          year={year}
          month={month}
          allIncome={allIncome}
          allExpense={allExpense}
          onClose={() => setShowSpending(false)}
        />
      )}


      {activeWallets.length === 0 && (
        <div>
          <button
            type="button"
            onClick={() => navigate('/wallets')}
            className="text-sm font-medium text-emerald-600 dark:text-emerald-400"
          >
            Set up wallets
          </button>
        </div>
      )}
      {activeWallets.length > 0 && (
        <WalletsCard
          wallets={activeWallets}
          rates={rates}
          onOpen={() => navigate('/wallets')}
        />
      )}

      {!plan && <div className="card">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-5">
          <div className="flex items-start gap-3 min-w-0">
            <div className="p-2 rounded-lg bg-emerald-500/10 text-emerald-500">
              <Layers className="w-5 h-5" />
            </div>
            <div>
              <h2 className="font-semibold">Overall Buffer</h2>
              <p className="text-sm text-slate-500">
                Past leftover money that has not been added into a later month yet.
              </p>
              <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3 text-sm">
                <BufferStat
                  label="Available from past"
                  value={bufferSummary.availableFromPast}
                  strong
                />
                <BufferStat
                  label="Last month's leftover"
                  value={bufferSummary.lastMonth}
                />
                <BufferStat
                  label="Added this month"
                  value={bufferSummary.selectedClaimed}
                />
                <BufferStat
                  label="Remaining this month"
                  value={totals.net}
                />
              </div>
            </div>
          </div>

          <form onSubmit={saveCarryover} className="w-full lg:w-auto">
            <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-2">
              <div>
                <label className="label">Add past buffer</label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  className="input"
                  value={carryDraft}
                  onChange={(e) => setCarryDraft(e.target.value)}
                  placeholder="0.00"
                />
              </div>
              <div className="flex items-end">
                <button
                  type="submit"
                  disabled={savingCarry || refreshing || bufferSummary.availableFromPast <= 0}
                  className="btn-primary w-full sm:w-auto"
                >
                  <PlusCircle className="w-4 h-4" />
                  {savingCarry ? 'Adding...' : 'Add to month'}
                </button>
              </div>
            </div>
          </form>
        </div>
      </div>}

      {/* By category */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <CategoryList title="Funds in by Category" rows={incomeRows} loading={loading} type="income" />
        <CategoryList title="Expenses by Category" rows={expenseRows} loading={loading} type="expense" />
      </div>

      {/* Emergency Fund stays as it is. Savings wallets sit beside it when there are any. */}
      <div className={savingsWallets.length > 0 ? 'grid grid-cols-1 lg:grid-cols-2 gap-4 items-start' : undefined}>
      <div className="card">
        <div className="flex items-start justify-between mb-4">
          <div className="flex items-center gap-3">
            <div className="p-2 rounded-lg bg-emerald-500/10 text-emerald-500">
              <Target className="w-5 h-5" />
            </div>
            <div>
              <h2 className="font-semibold">Emergency Fund</h2>
              <p className="text-xs text-slate-500">
                Add money with the <span className="font-medium">Emergency Fund</span> category; take money out with <span className="font-medium">EF withdrawal</span>.
              </p>
            </div>
          </div>
          {!editingEf ? (
            <button onClick={startEditEf} className="btn-ghost !p-0 icon-btn" aria-label="Edit base & target">
              <Pencil className="w-4 h-4" />
            </button>
          ) : (
            <div className="flex items-center gap-1">
              <button onClick={saveEf} className="btn-ghost !p-0 icon-btn text-emerald-500" aria-label="Save">
                <Check className="w-4 h-4" />
              </button>
              <button onClick={() => setEditingEf(false)} className="btn-ghost !p-0 icon-btn text-slate-500" aria-label="Cancel">
                <X className="w-4 h-4" />
              </button>
            </div>
          )}
        </div>

        {editingEf ? (
          <div className="grid grid-cols-2 gap-3 mb-4">
            <div>
              <label className="label">Starting balance</label>
              <input
                type="number"
                className="input"
                value={efDraft.base}
                onChange={(e) => setEfDraft({ ...efDraft, base: e.target.value })}
              />
              <p className="text-[11px] text-slate-500 mt-1">
                Money already in EF before you started tracking
              </p>
            </div>
            <div>
              <label className="label">Target</label>
              <input
                type="number"
                className="input"
                value={efDraft.target}
                onChange={(e) => setEfDraft({ ...efDraft, target: e.target.value })}
              />
            </div>
          </div>
        ) : (
          <div className="flex items-baseline justify-between mb-2">
            <span className="text-2xl font-bold text-emerald-500">{formatPeso(efCurrent)}</span>
            <span className="text-sm text-slate-500">of {formatPeso(efTarget)}</span>
          </div>
        )}

        <div className="w-full h-3 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
          <div
            className="h-full bg-gradient-to-r from-emerald-500 to-emerald-400 transition-all"
            style={{ width: `${efPercent}%` }}
          />
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
          <span>
            {efPercent.toFixed(1)}% complete
            {efCurrent < efTarget && ` · ${formatPeso(efTarget - efCurrent)} to go`}
            {efCurrent >= efTarget && efTarget > 0 && ' · Goal reached! 🎉'}
          </span>
          <span className="flex items-center gap-3">
            <span>
              Starting: <span className="font-medium text-slate-700 dark:text-slate-300">{formatPeso(efBase)}</span>
            </span>
            <span>
              Net deposits: <span className={`font-medium ${efDeposits < 0 ? 'text-expense' : 'text-emerald-500'}`}>{efDeposits < 0 ? '−' : '+'}{formatPeso(Math.abs(efDeposits))}</span>
            </span>
            {efThisMonth !== 0 && (
              <span>
                This month: <span className={`font-medium ${efThisMonth < 0 ? 'text-expense' : 'text-emerald-500'}`}>{efThisMonth > 0 ? '+' : '−'}{formatPeso(Math.abs(efThisMonth))}</span>
              </span>
            )}
          </span>
        </div>
      </div>
      {savingsWallets.length > 0 && (
        <SavingsCard wallets={activeWallets} rates={rates} />
      )}
      </div>
    </div>
  )
}

function SummaryCard({ label, sublabel, value, icon, accent, highlight, onClick, actionLabel, lines, expanded }) {
  // Cards with an onClick render as a real button so they work with keyboard
  // and screen readers, and get a hover state + "action ›" hint.
  const Tag = onClick ? 'button' : 'div'
  return (
    <Tag
      type={onClick ? 'button' : undefined}
      onClick={onClick}
      aria-expanded={expanded}
      className={`card !p-3 sm:!p-5 flex flex-col min-w-0 text-left w-full ${highlight ? 'ring-1 ring-emerald-500/20' : ''} ${
        onClick
          ? 'group cursor-pointer transition hover:border-emerald-500/40 hover:shadow-md active:scale-[0.98] focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500'
          : ''
      }`}
    >
      <div className="flex w-full items-center justify-between gap-1 min-h-10 mb-2">
        <div>
          <div className="text-[10px] sm:text-xs uppercase tracking-wide text-slate-500 font-semibold">{label}</div>
        </div>
        <div className={`p-1 sm:p-2 rounded-lg ${accent}`}>{icon}</div>
      </div>
      {/* Half-width cards on phones: text-2xl overflows them even at five digits,
          and seven-digit amounts (₱1,000,000.00+) need one size smaller still. */}
      <div className={`${formatPeso(value).length > 11 ? 'text-sm' : 'text-lg'} sm:text-xl xl:text-2xl max-w-full break-words font-bold tabular-nums ${value < 0 ? 'text-expense' : ''}`}>
        {formatPeso(value)}
      </div>
      {sublabel && <div className="text-xs text-slate-500 mt-2">{sublabel}</div>}
      {lines?.length > 0 && (
        <ul className="mt-2 space-y-0.5 w-full">
          {lines.map((line) => (
            <li key={line.label} className="flex flex-wrap items-baseline justify-between gap-x-1 text-[11px] text-slate-500 min-w-0">
              <span className="truncate max-w-full">{line.label}</span>
              <span className={`shrink-0 tabular-nums font-medium ${line.value < 0 ? 'text-expense' : 'text-slate-700 dark:text-slate-200'}`}>
                {formatPeso(line.value)}
              </span>
            </li>
          ))}
        </ul>
      )}
      {onClick && actionLabel && (
        <div className="mt-auto pt-3 flex items-center gap-0.5 text-xs font-medium text-slate-400 group-hover:text-emerald-500 transition-colors">
          {actionLabel}
          <ChevronRight className="w-3.5 h-3.5 transition-transform group-hover:translate-x-0.5" />
        </div>
      )}
    </Tag>
  )
}

function BufferStat({ label, value, strong }) {
  return (
    <div>
      <div className="text-xs text-slate-500">{label}</div>
      <div className={`${strong ? 'text-xl' : 'text-base'} font-bold ${value < 0 ? 'text-expense' : 'text-emerald-500'}`}>
        {formatPeso(value)}
      </div>
    </div>
  )
}

function MonthBreakdown({ summary }) {
  const rows = [
    { label: 'Income', value: summary.earned },
    ...(summary.funding ? [{ label: 'Own funds released', value: summary.funding }] : []),
    ...(summary.repaid ? [{ label: 'Loans repaid', value: summary.repaid }] : []),
    ...(summary.carried ? [{ label: 'Carried in', value: summary.carried }] : []),
    { label: 'Spending', value: summary.spending },
    { label: 'Saved', value: summary.saved, hint: 'savings, investments, emergency fund' },
  ]
  if (summary.adjustments !== 0) rows.push({ label: 'Adjustments', value: summary.adjustments })
  rows.push({ label: 'Left', value: summary.left, strong: true })

  return (
    <div className="card !p-4">
      <h2 className="text-sm font-semibold mb-3">This month</h2>
      <ul className="space-y-2">
        {rows.map((r) => (
          <li key={r.label} className="flex items-baseline justify-between gap-3">
            <span className="min-w-0">
              <span className={`text-sm ${r.strong ? 'font-semibold' : 'text-slate-600 dark:text-slate-300'}`}>{r.label}</span>
              {r.hint && <span className="block text-[11px] text-slate-400">{r.hint}</span>}
            </span>
            <span className={`tabular-nums ${r.strong ? 'text-base font-bold' : 'text-sm font-medium'} ${r.value < 0 ? 'text-expense' : ''}`}>
              {formatPeso(r.value)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function WalletsCard({ wallets, rates, onOpen }) {
  const totals = walletTotals(wallets, rates)
  const approx = totals.estimate || totals.missingRate
  return (
    <button
      type="button"
      onClick={onOpen}
      className="card w-full text-left group cursor-pointer transition hover:border-emerald-500/40 hover:shadow-md active:scale-[0.98] focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
    >
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-lg bg-slate-500/10 text-slate-500">
            <Wallet className="w-5 h-5" />
          </div>
          <div>
            <h2 className="font-semibold">Wallets</h2>
            <p className="text-xs text-slate-500">Balances by wallet</p>
          </div>
        </div>
        <ChevronRight className="w-4 h-4 text-slate-400 group-hover:text-emerald-500" />
      </div>
      <ul className="space-y-2">
        {wallets.map((w) => {
          const priced = walletPhp(w, rates)
          const foreign = w.currency && w.currency !== 'PHP'
          return (
            <li key={w.id} className="flex items-baseline justify-between gap-3 text-sm min-w-0">
              <span className="truncate">{w.name}</span>
              <span className="shrink-0 text-right tabular-nums">
                <span className="font-semibold">{formatMoney(w.balance, w.currency || 'PHP')}</span>
                {foreign && priced.php != null && (
                  <span className="block text-xs text-slate-500">≈ {formatMoney(priced.php)}</span>
                )}
                {foreign && priced.php == null && (
                  <span className="block text-xs text-slate-400">no rate yet</span>
                )}
              </span>
            </li>
          )
        })}
      </ul>
      <div className="mt-3 pt-3 border-t border-slate-200 dark:border-slate-800 flex items-baseline justify-between gap-3">
        <span className="text-sm text-slate-500">Total</span>
        <span className="font-bold tabular-nums">
          {approx ? '≈ ' : ''}{formatMoney(totals.total)}
        </span>
      </div>
    </button>
  )
}

function SavingsCard({ wallets, rates }) {
  const savingsWallets = wallets.filter((w) => w.kind === 'savings')
  const savingsTotal = walletTotals(wallets, rates).savings
  const savingsMeta = walletTotals(savingsWallets, rates)
  const approx = savingsMeta.estimate || savingsMeta.missingRate
  return (
    <div className="card">
      <div className="flex items-center gap-3 mb-4">
        <div className="p-2 rounded-lg bg-savings/10 text-savings">
          <PiggyBank className="w-5 h-5" />
        </div>
        <div>
          <h2 className="font-semibold">Savings</h2>
          <p className="text-xs text-slate-500">Savings wallets, in pesos</p>
        </div>
      </div>
      <div className="text-2xl font-bold text-savings tabular-nums mb-3">
        {approx ? '≈ ' : ''}{formatMoney(savingsTotal)}
      </div>
      <ul className="space-y-2">
        {savingsWallets.map((w) => {
          const priced = walletPhp(w, rates)
          const foreign = w.currency && w.currency !== 'PHP'
          return (
            <li key={w.id} className="flex items-baseline justify-between gap-3 text-sm min-w-0">
              <span className="truncate">{w.name}</span>
              <span className="shrink-0 text-right tabular-nums text-slate-600 dark:text-slate-300">
                <span className="font-medium">{formatMoney(w.balance, w.currency || 'PHP')}</span>
                {foreign && priced.php != null && (
                  <span className="block text-xs text-slate-500">≈ {formatMoney(priced.php)}</span>
                )}
              </span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function CategoryList({ title, rows, loading, type }) {
  const total = rows.reduce((s, r) => s + r.amount, 0)
  return (
    <div className="card">
      <h2 className="font-semibold mb-4">{title}</h2>
      {loading ? (
        <div className="text-sm text-slate-500">Loading…</div>
      ) : rows.length === 0 ? (
        <div className="text-sm text-slate-500 py-8 text-center">
          No {type} recorded for this month yet.
        </div>
      ) : (
        <ul className="space-y-3">
          {rows.map((r) => {
            const pct = total > 0 ? (r.amount / total) * 100 : 0
            return (
              <li key={r.cat}>
                <div className="flex items-center justify-between mb-1">
                  <span className={`pill ${categoryBg(r.cat)}`}>
                    {r.cat}
                  </span>
                  <span className="font-semibold text-sm">{formatPeso(r.amount)}</span>
                </div>
                <div className="w-full h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                  <div
                    className={`h-full ${type === 'income' ? 'bg-income' : type === 'savings' ? 'bg-savings' : 'bg-expense'}`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
