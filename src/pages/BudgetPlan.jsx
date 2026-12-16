import { useEffect, useMemo, useState, useRef } from 'react'
import { mayaBudget, paycheckWallets } from '../../supabase/functions/_shared/paycheck.ts'
import { Wallet, Pencil, Check, X, Sparkles, RotateCcw, Plus } from 'lucide-react'
import { supabase } from '../lib/supabase'
import { formatPeso, monthRange } from '../lib/utils'
import { fetchAll } from '../lib/fetchAll'
import { markSynced, useRefresh } from '../lib/useRefresh'
import { planRows, fetchWallets } from '../lib/ledger'
import { categoryBg, isIncomeCategory } from '../lib/constants'
import MonthSelector from '../components/MonthSelector.jsx'
import { useAuth } from '../contexts/AuthContext.jsx'
import { useCategories } from '../contexts/CategoriesContext.jsx'
import { useConfirm } from '../contexts/ConfirmContext.jsx'

// Suggested allocation ratios (of total monthly income)
const SUGGESTIONS = {
  Food:           0.15,
  Bills:          0.20,
  Subscriptions:  0.03,
  Gym:            0.02,
  Investments:    0.10,
  Savings:        0.10,
  'Emergency Fund': 0.05,
  'Future Wants': 0.10,
  Misc:           0.05,
}

const KIND_OPTIONS = [
  { value: 'spending', label: 'Spending' },
  { value: 'savings', label: 'Savings' },
  { value: 'excluded', label: 'Excluded' },
]

export default function BudgetPlan() {
  const { user } = useAuth()
  const { allIncome, allExpense, kindOf, setCategoryKind, addCategory,
    loading: categoryLoading, error: categoryError, refresh: refreshCategories } = useCategories()
  const { confirm, notify } = useConfirm()
  const now = new Date()
  const [year, setYear] = useState(now.getFullYear())
  const [month, setMonth] = useState(now.getMonth())
  const [fortnight, setFortnight] = useState(null)
  const [budgets, setBudgets] = useState([])
  const [actuals, setActuals] = useState({})
  const [loading, setLoading] = useState(true)
  const [editingCat, setEditingCat] = useState(null)
  const [editValue, setEditValue] = useState('')
  const [saving, setSaving] = useState(false)
  const [suggesting, setSuggesting] = useState(false)
  const [kindBusy, setKindBusy] = useState(null)
  const [newName, setNewName] = useState('')
  const [newKind, setNewKind] = useState('spending')
  const [adding, setAdding] = useState(false)
  const [addError, setAddError] = useState('')
  const inputRef = useRef(null)

  const refresh = useRefresh()
  const [loadError, setLoadError] = useState(false)
  const latestRead = useRef(0)
  const load = async () => {
    const revision = ++latestRead.current
    const { start, end } = monthRange(year, month)
    const monthly = table => fetchAll(() => supabase.from(table).select('*', { count: 'exact' })
      .eq('user_id', user.id).gte('date', start).lt('date', end))
    try {
      const [targets, txs, transfers, wallets, prefs] = await Promise.all([
        fetchAll(() => supabase.from('budget').select('*', { count: 'exact' }).eq('user_id', user.id)),
        monthly('transactions'), monthly('transfers'), fetchWallets(user.id, { includeInactive: true }),
        supabase.from('settings').select('value').eq('user_id', user.id).eq('key', 'paycheck_plan').maybeSingle()
      ])
      if (revision !== latestRead.current) return
      const map = Object.create(null)
      for (const t of planRows(txs, wallets, transfers)) {
        if (t.from_account_id || t.plan_action === 'release') continue
        const cat = t.category || 'Misc'
        map[cat] ??= { income: 0, expense: 0 }
        map[cat].income += Number(t.income) || 0
        map[cat].expense += Number(t.expense) || 0
      }
      if (prefs.error) throw prefs.error
      let plan
      try { plan = JSON.parse(prefs.data?.value || '{}') } catch { plan = {} }
      setFortnight(paycheckWallets(wallets) ? mayaBudget(plan) : null)
      setBudgets(targets)
      setActuals(map)
      setLoadError(false)
      markSynced()
    } catch {
      if (revision === latestRead.current) setLoadError(true)
    } finally {
      if (revision === latestRead.current) setLoading(false)
    }
  }

  useEffect(() => { setLoading(true) }, [year, month])
  useEffect(() => {
    load()
    return () => { ++latestRead.current }
  }, [year, month, user.id, refresh])

  const getBudgeted = (cat) => Number(budgets.find((b) => b.category === cat)?.amount) || 0

  const startEdit = (cat) => {
    setEditingCat(cat)
    setEditValue(String(getBudgeted(cat) || ''))
    setTimeout(() => inputRef.current?.select(), 0)
  }

  const cancelEdit = () => { setEditingCat(null); setEditValue('') }

  const saveEdit = async (cat) => {
    const amt = Number(editValue) || 0
    setSaving(true)
    const { error } = await supabase
      .from('budget')
      .upsert({ category: cat, amount: amt, user_id: user.id }, { onConflict: 'user_id,category' })
    setSaving(false)
    if (error) return notify({ title: 'Could not save budget', message: error.message, tone: 'danger' })
    setBudgets((prev) => {
        const exists = prev.some((b) => b.category === cat)
        if (exists) return prev.map((b) => b.category === cat ? { ...b, amount: amt } : b)
        return [...prev, { category: cat, amount: amt, user_id: user.id }]
    })
    setEditingCat(null)
  }

  const handleKeyDown = (e, cat) => {
    if (e.key === 'Enter') saveEdit(cat)
    if (e.key === 'Escape') cancelEdit()
  }

  const handleKind = async (name, kind) => {
    setKindBusy(name)
    const res = await setCategoryKind(name, kind)
    setKindBusy(null)
    if (!res?.ok) {
      await notify({
        title: 'Could not save category kind',
        message: res?.error || 'Something went wrong.',
        tone: 'danger',
      })
    }
  }

  const handleAddCategory = async (e) => {
    e.preventDefault()
    setAddError('')
    setAdding(true)
    const res = await addCategory(newName, 'expense', newKind || 'spending')
    setAdding(false)
    if (!res.ok) {
      setAddError(res.error || 'Could not add that category.')
      if (res.added) {
        setNewName('')
        setNewKind('spending')
      }
      return
    }
    setNewName('')
    setNewKind('spending')
  }

  // Apply suggested distribution based on total income budget
  const applySuggestions = async () => {
    const totalIncome = allIncome.reduce((sum, cat) => sum + getBudgeted(cat), 0)
    if (!totalIncome) {
      await notify({
        title: 'Set income first',
        message: 'Set your income target first (e.g. Salary), then tap Suggest.',
      })
      return
    }
    const targets = allExpense.filter(c => Object.hasOwn(SUGGESTIONS,c)).map(category => ({
      user_id: user.id, category, amount: Math.round(totalIncome * SUGGESTIONS[category])
    }))
    const allocated = targets.reduce((sum, t) => sum + t.amount, 0)
    const ok = await confirm({
      title: 'Apply suggested targets?',
      message: targets.map(t => t.category + ' ' + formatPeso(t.amount)).join(', ') +
        '. Total ' + formatPeso(allocated) + '. This replaces these shared targets across all months. Other targets stay unchanged.',
      confirmText: 'Apply'
    })
    if (!ok) return
    setSuggesting(true)
    const { error } = await supabase.from('budget').upsert(targets, { onConflict: 'user_id,category' })
    if (error) await notify({ title: 'Could not apply suggestions', message: error.message, tone: 'danger' })
    else await load()
    setSuggesting(false)
  }

  const clearAll = async () => {
    const ok = await confirm({
      title: 'Reset budget?',
      message: 'This will set all budget amounts back to zero.',
      confirmText: 'Reset',
      tone: 'danger',
    })
    if (!ok) return
    const { error } = await supabase.from('budget').delete().eq('user_id', user.id)
    if (error) return notify({ title: 'Could not reset budget', message: error.message, tone: 'danger' })
    setBudgets([])
  }

  const allCategories = useMemo(() => {
    return [...allIncome, ...allExpense].map((cat) => {
      const isIncome = isIncomeCategory(cat) || allIncome.includes(cat)
      const actual = isIncome
        ? actuals[cat]?.income || 0
        : actuals[cat]?.expense || 0
      const budgeted = getBudgeted(cat)
      const pct = budgeted > 0 ? (actual / budgeted) * 100 : 0
      return { cat, isIncome, budgeted, actual, pct }
    })
  }, [budgets, actuals, allIncome, allExpense])

  const incomeRows = allCategories.filter((r) => r.isIncome)
  const expenseRows = allCategories.filter((r) => !r.isIncome)

  const totalIncomeBudget = incomeRows.reduce((s, r) => s + r.budgeted, 0)
  const totalExpenseBudget = expenseRows.reduce((s, r) => s + r.budgeted, 0)
  const allocatedPct = totalIncomeBudget > 0
    ? (totalExpenseBudget / totalIncomeBudget) * 100
    : 0

  if (loadError || categoryError) return <div role="alert" className="card">Could not sync the budget. {categoryError} <button onClick={() => { refreshCategories(); load() }} className="underline">Retry</button></div>
  if (categoryLoading) return <div className="card text-sm">Loading categories…</div>
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Budget Plan</h1>
          <p className="text-sm text-slate-500">Targets apply to every month. Actual amounts follow the selected month.</p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <MonthSelector year={year} month={month} onChange={(y, m) => { setYear(y); setMonth(m) }} />
        </div>
      </div>

      {fortnight != null && <MayaTarget amount={fortnight} userId={user.id} reload={load} />}
      {/* Suggestion banner */}
      <div className="card flex flex-wrap items-center justify-between gap-3 bg-emerald-50 dark:bg-emerald-500/5 border-emerald-200 dark:border-emerald-800">
        <div className="flex items-start gap-3">
          <Sparkles className="w-5 h-5 text-emerald-500 mt-0.5 flex-shrink-0" />
          <div>
            <div className="text-sm font-medium text-emerald-800 dark:text-emerald-300">Smart budget suggestions</div>
            <div className="text-xs text-emerald-700 dark:text-emerald-400 mt-0.5">
              Preview targets based on your planned income. With all default categories, the suggestions allocate 80% and leave 20% flexible.
            </div>
          </div>
        </div>
        <div className="flex gap-2">
          <button
            onClick={applySuggestions}
            disabled={suggesting}
            className="btn bg-emerald-600 text-white hover:bg-emerald-700 text-sm"
          >
            <Sparkles className="w-3.5 h-3.5" />
            {suggesting ? 'Applying…' : 'Suggest'}
          </button>
          <button onClick={clearAll} className="btn-ghost text-sm" title="Reset all to zero">
            <RotateCcw className="w-3.5 h-3.5" />
            Reset
          </button>
        </div>
      </div>

      {/* Allocation summary */}
      {totalIncomeBudget > 0 && (
        <div className="card space-y-2">
          <div className="flex justify-between text-sm">
            <span className="text-slate-500">Budget allocated</span>
            <span className="font-medium">
              {formatPeso(totalExpenseBudget)}
              <span className="text-slate-400"> / {formatPeso(totalIncomeBudget)}</span>
              <span className={`ml-2 text-xs ${allocatedPct > 100 ? 'text-expense' : 'text-slate-400'}`}>
                ({allocatedPct.toFixed(0)}%)
              </span>
            </span>
          </div>
          <div className="w-full h-2 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
            <div
              className={`h-full transition-all ${allocatedPct > 100 ? 'bg-expense' : 'bg-emerald-500'}`}
              style={{ width: `${Math.min(100, allocatedPct)}%` }}
            />
          </div>
          {allocatedPct > 100 && (
            <p className="text-xs text-expense">{formatPeso(totalExpenseBudget - totalIncomeBudget)} over your income target.</p>
          )}
        </div>
      )}

      {loading ? (
        <div className="card text-sm text-slate-500">Loading…</div>
      ) : (
        <>
          <BudgetSection
            title="Income Targets"
            rows={incomeRows}
            editingCat={editingCat}
            editValue={editValue}
            saving={saving}
            inputRef={inputRef}
            onEdit={startEdit}
            onCancel={cancelEdit}
            onSave={saveEdit}
            onKeyDown={handleKeyDown}
            onEditValue={setEditValue}
          />
          <BudgetSection
            title="Expense Budgets"
            rows={expenseRows}
            editingCat={editingCat}
            editValue={editValue}
            saving={saving}
            inputRef={inputRef}
            onEdit={startEdit}
            onCancel={cancelEdit}
            onSave={saveEdit}
            onKeyDown={handleKeyDown}
            onEditValue={setEditValue}
            showKinds
            kindOf={kindOf}
            onKind={handleKind}
            kindBusy={kindBusy}
            footer={(
              <form onSubmit={handleAddCategory} className="mt-5 pt-4 border-t border-slate-200 dark:border-slate-800 space-y-2">
                <div className="text-xs font-medium text-slate-500">New category</div>
                <div className="grid grid-cols-1 sm:grid-cols-[1fr_9rem_auto] gap-2">
                  <input
                    type="text"
                    required
                    maxLength={32}
                    placeholder="New expense category"
                    className="input"
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                  />
                  <select
                    aria-label="Kind for new category"
                    className="input"
                    value={newKind}
                    onChange={(e) => setNewKind(e.target.value)}
                  >
                    {KIND_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                  <button type="submit" disabled={adding} className="btn-primary">
                    <Plus className="w-4 h-4" />
                    {adding ? 'Adding…' : 'Add'}
                  </button>
                </div>
                {addError && (
                  <div className="text-sm text-expense bg-expense/10 px-3 py-2 rounded-lg">{addError}</div>
                )}
              </form>
            )}
          />
        </>
      )}
      <p className="text-xs text-slate-400 text-center">
        Click the pencil icon on any row to set a budget amount.
      </p>
    </div>
  )
}

function BudgetSection({ title, rows, editingCat, editValue, saving, inputRef,
  onEdit, onCancel, onSave, onKeyDown, onEditValue,
  showKinds, kindOf, onKind, kindBusy, footer }) {
  return (
    <div className="card">
      <h2 className={`font-semibold flex items-center gap-2 ${showKinds ? 'mb-1' : 'mb-4'}`}>
        <Wallet className="w-4 h-4 text-slate-400" />
        {title}
      </h2>
      {showKinds && (
        <p className="text-xs text-slate-500 mb-4">
          Savings: money parked in savings, investments or the emergency fund. Excluded: adjustments that aren't real spending.
        </p>
      )}
      <ul className="space-y-4">
        {rows.map((r) => {
          const isEditing = editingCat === r.cat
          const over = !r.isIncome && r.budgeted > 0 && r.actual > r.budgeted
          const incomeOver = r.isIncome && r.actual >= r.budgeted && r.budgeted > 0
          const remaining = r.budgeted - r.actual
          const barPct = Math.min(100, r.pct)

          let barColor = 'bg-slate-300 dark:bg-slate-700'
          if (r.budgeted > 0) {
            if (r.isIncome) barColor = 'bg-income'
            else if (over) barColor = 'bg-expense'
            else if (r.pct > 80) barColor = 'bg-amber-400'
            else barColor = 'bg-emerald-500'
          }

          return (
            <li key={r.cat}>
              {/* Phones: amounts always get their own right-aligned line so they scan as a
                  column. sm and up: one line, wrapping (not overlapping) if it doesn't fit. */}
              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 mb-1.5">
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <span className={`pill flex-shrink-0 ${categoryBg(r.cat)}`}>
                    {r.cat}
                  </span>
                  {r.budgeted > 0 && !isEditing && (
                    <span className={`pill text-[10px] flex-shrink-0 ${
                      over ? 'bg-expense/15 text-expense'
                      : incomeOver ? 'bg-income/15 text-income'
                      : r.budgeted > 0 ? 'bg-emerald-500/15 text-emerald-500'
                      : 'bg-slate-500/15 text-slate-500'
                    }`}>
                      {r.isIncome
                        ? incomeOver ? 'Goal hit' : `${r.pct.toFixed(0)}%`
                        : over ? `Over ${formatPeso(r.actual - r.budgeted)}`
                        : `${r.pct.toFixed(0)}% used`}
                    </span>
                  )}
                </div>

                <div className="flex items-center justify-end gap-1.5 ml-auto w-full sm:w-auto">
                  {isEditing ? (
                    <>
                      <span className="text-xs text-slate-400">₱</span>
                      <input
                        ref={inputRef}
                        type="number"
                        min="0"
                        step="1"
                        className="input !py-1 w-32 text-right"
                        value={editValue}
                        onChange={(e) => onEditValue(e.target.value)}
                        onKeyDown={(e) => onKeyDown(e, r.cat)}
                        autoFocus
                      />
                      <button
                        onClick={() => onSave(r.cat)}
                        disabled={saving}
                        className="icon-btn text-emerald-500 hover:bg-emerald-500/10"
                        aria-label="Save"
                      >
                        <Check className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={onCancel}
                        className="icon-btn text-slate-400 hover:bg-slate-500/10"
                        aria-label="Cancel"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </>
                  ) : (
                    <>
                      <span className="text-sm">
                        <span className="font-semibold">{formatPeso(r.actual)}</span>
                        <span className="text-slate-400"> / {r.budgeted > 0 ? formatPeso(r.budgeted) : <span className="italic text-slate-400 text-xs">not set</span>}</span>
                      </span>
                      <button
                        onClick={() => onEdit(r.cat)}
                        className="icon-btn text-slate-300 hover:text-emerald-500 hover:bg-emerald-500/10 dark:text-slate-600"
                        aria-label={`Edit ${r.cat} budget`}
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                    </>
                  )}
                </div>
              </div>

              {showKinds && (
                <div
                  className="flex rounded-lg bg-slate-100 dark:bg-slate-800 p-0.5 mb-1.5 w-full sm:w-fit"
                  role="radiogroup"
                  aria-label={`Kind for ${r.cat}`}
                >
                  {KIND_OPTIONS.map((opt) => {
                    const current = kindOf(r.cat)
                    const selected = KIND_OPTIONS.some((o) => o.value === current) ? current : 'spending'
                    const on = selected === opt.value
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={on}
                        disabled={kindBusy === r.cat}
                        onClick={() => { if (!on) onKind(r.cat, opt.value) }}
                        className={`flex-1 sm:flex-none px-2.5 py-2 sm:py-1 rounded-md text-xs font-medium disabled:opacity-50 ${
                          on
                            ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-slate-100 shadow-sm'
                            : 'text-slate-500'
                        }`}
                      >
                        {opt.label}
                      </button>
                    )
                  })}
                </div>
              )}

              <div className="w-full h-2 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                <div className={`h-full ${barColor} transition-all`} style={{ width: `${barPct}%` }} />
              </div>

              {r.budgeted > 0 && !r.isIncome && !isEditing && (
                <div className={`text-xs mt-1 ${over ? 'text-expense' : 'text-slate-500'}`}>
                  {over
                    ? `Over budget by ${formatPeso(r.actual - r.budgeted)}`
                    : `${formatPeso(remaining)} remaining`}
                </div>
              )}
            </li>
          )
        })}
      </ul>
      {footer}
    </div>
  )
}

function MayaTarget({ amount, userId, reload }) {
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function save(event) {
    event.preventDefault()
    const target = Number(new FormData(event.currentTarget).get('target'))
    setBusy(true)
    setError('')
    try {
      const { error } = await supabase.from('settings').upsert({
        user_id: userId, key: 'paycheck_plan', value: JSON.stringify({ maya_fortnight_php: target })
      }, { onConflict: 'user_id,key' })
      if (error) throw error
      await reload()
      setEditing(false)
    } catch (e) {
      setError(e.message || 'Could not save the Maya budget.')
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="card text-sm space-y-2" aria-label="Maya budget">
      <h2 className="font-semibold">Maya · every two weeks</h2>
      <p>Track spending for 14 days from payday across all categories. This target is separate from monthly totals. Saving it moves no money.</p>
      {editing ? <form onSubmit={save} className="flex items-end flex-wrap gap-2">
        <label>Two-week amount (PHP)
          <input name="target" className="input" type="number" required min="0" step="0.01" defaultValue={amount} />
        </label>
        <button className="btn-primary" disabled={busy}>Save target</button>
        <button type="button" className="btn-ghost" disabled={busy} onClick={() => setEditing(false)}>Cancel</button>
        {error && <p role="alert">{error}</p>}
      </form> : <div className="flex items-center gap-3">
        <strong className="text-lg">{formatPeso(amount)}</strong>
        <button className="btn-ghost" onClick={() => { setError(''); setEditing(true) }}>Edit target</button>
      </div>}
    </section>
  )
}
