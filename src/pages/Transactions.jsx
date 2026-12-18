import { VooAllocation, VooMode } from '../components/VooAllocation'
import { loadLedger } from '../lib/useLedger'
import { BufferWarning } from '../components/MariSavings'
import { paycheckWallets } from '../../supabase/functions/_shared/paycheck.ts'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { Plus, Trash2, Receipt, Pencil, Check, X, Tags, Settings2, RotateCcw, FileText, CheckSquare } from 'lucide-react'
import { supabase } from '../lib/supabase'
import { fetchAll } from '../lib/fetchAll.js'
import { markSynced, useRefresh } from '../lib/useRefresh.js'
import { walletActivity, isEditedIncome, openingDateError } from '../lib/transactionActivity.js'
import { insertOnce, newTransactionId, writeTransaction } from '../lib/addTransaction.js'
import { formatPeso, monthRange, todayISO } from '../lib/utils'
import {
  formatMoney,
  lastWalletId,
  rememberWallet,
  RECONCILIATION_CATEGORY,
  round2,
  storedRate,
  toPhp
} from '../lib/ledger.js'
import {
  categoryBg,
  EXPENSE_CATEGORIES,
  INCOME_CATEGORIES,
  PROTECTED_CATEGORIES
} from '../lib/constants'
import MonthSelector from '../components/MonthSelector.jsx'
import { TransactionReport } from '../components/ReportModal.jsx'
import { useAuth } from '../contexts/AuthContext.jsx'
import { useCategories } from '../contexts/CategoriesContext.jsx'
import { useConfirm } from '../contexts/ConfirmContext.jsx'

export default function Transactions() {
  const { user } = useAuth()
  const { confirm, notify } = useConfirm()
  const {
    allIncome, allExpense, custom, deleted, addCategory, removeCategory, deleteDefault, restoreDefault,
    loading: categoriesLoading, error: categoryError, refresh: refreshCategories
  } = useCategories()
  const isIncomeCat = (cat) => allIncome.includes(cat)
  const now = new Date()
  const location = useLocation()
  const navigate = useNavigate()
  // Set by the Dashboard's Income card: open the add form on that month with
  // the category picked, so only the amount is left to type.
  const quickAdd = location.state?.quickAdd
  // An unsaved add-form draft, kept in localStorage so it survives switching
  // pages or the phone reloading the app in the background.
  const draftKey = `yutori:tx-draft:${user.id}`
  const [draft] = useState(() => (quickAdd ? null : readDraft(draftKey)))
  const [draftId, setDraftId] = useState(() => draft?.id || newTransactionId())
  const [showManage, setShowManage] = useState(false)
  const [year, setYear] = useState(quickAdd?.year ?? draft?.year ?? now.getFullYear())
  const [month, setMonth] = useState(quickAdd?.month ?? draft?.month ?? now.getMonth())
  const [{ today, settings, mari }, setPlan] = useState({})
  const [txs, setTxs] = useState([])
  const [transfers, setTransfers] = useState([])
  const [loanLinks, setLoanLinks] = useState([])
  const [feeLinks, setFeeLinks] = useState([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const refresh = useRefresh()
  const [revision, setRevision] = useState(0)
  const load = () => setRevision(n => n + 1)
  const [showForm, setShowForm] = useState(!!quickAdd || !!draft)
  const [wallets, setWallets] = useState([])
  const [rates, setRates] = useState({})
  const walletsReady = !loading && !loadError && !categoriesLoading && !categoryError
  const [walletFilter, setWalletFilter] = useState('all')

  const [form, setForm] = useState(() => ({
    account_id: '',
    from_account_id: '',
    fx_rate: '',
    date: todayISO(),
    category: quickAdd?.category || 'Salary',
    amount: '',
    notes: '',
    ...(draft?.form || {})
  }))
  const activeWallets = wallets.filter((w) => w.is_active)
  const roles = paycheckWallets(activeWallets)
  const suggestedWallet = roles && (form.category === 'Salary' ? roles.usd : roles.maya)
  const formWalletId = (form.account_id && wallets.some((w) => w.id === form.account_id))
    ? form.account_id
    : (suggestedWallet?.id || defaultWalletId(activeWallets) || '')
  const formCurrency = walletCurrency(wallets, formWalletId)
  const formIsIncome = isIncomeCat(form.category)

  useEffect(() => {
    try {
      if (showForm && (form.amount || form.notes)) {
        const stored = { ...form, account_id: formWalletId || form.account_id || '', fx_rate: form.fx_rate || '' }
        localStorage.setItem(draftKey, JSON.stringify({ id: draftId, form: stored, year, month, savedAt: Date.now() }))
      } else {
        localStorage.removeItem(draftKey)
      }
    } catch {
      // Storage unavailable (private mode): the draft just won't persist.
    }
  }, [form, showForm, year, month, formWalletId, draftId])

  // Prefill the rate once we know the wallet's currency. Does not run on each
  // keystroke, so clearing the field stays cleared until the wallet changes.
  useEffect(() => {
    if (!formWalletId || formCurrency === 'PHP') return
    const latest = rates[formCurrency]?.rate
    if (latest == null) return
    setForm((prev) => (prev.fx_rate ? prev : { ...prev, fx_rate: latest }))
  }, [formWalletId, formCurrency, rates])

  // The destination can change without the picker (a restored draft, or the
  // default wallet appearing once the list loads). Drop a source that no longer matches.
  useEffect(() => {
    if (!walletsReady || wallets.length === 0) return
    setForm((prev) => {
      if (!prev.from_account_id) return prev
      if (sourceKept(wallets, formWalletId, prev.from_account_id)) return prev
      return { ...prev, from_account_id: '' }
    })
  }, [walletsReady, wallets, formWalletId])
  const [saving, setSaving] = useState(false)
  const amountRef = useRef(null)

  useEffect(() => {
    if (!quickAdd) return
    amountRef.current?.focus()
    // Clear the one-shot state so a refresh or Back doesn't reopen the form.
    navigate(location.pathname, { replace: true, state: null })
  }, [])

  const [showReport, setShowReport] = useState(false)
  const [selectMode, setSelectMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState(() => new Set())
  const [bulkDeleting, setBulkDeleting] = useState(false)
  const [editingId, setEditingId] = useState(null)
  const [editDraft, setEditDraft] = useState({
    date: '',
    category: '',
    amount: '',
    notes: '',
    account_id: '',
    from_account_id: '',
    fx_rate: '',
    original: null
  })
  const [savingEdit, setSavingEdit] = useState(false)

  const defaultDateForSelectedMonth = (selectedYear = year, selectedMonth = month) => {
    const current = new Date()
    if (
      selectedYear === current.getFullYear() &&
      selectedMonth === current.getMonth()
    ) {
      return todayISO()
    }
    return `${selectedYear}-${String(selectedMonth + 1).padStart(2, '0')}-01`
  }

  useEffect(() => {
    // A failed month switch must never display another month's entries.
    setTxs([])
    setTransfers([])
    setEditingId(null)
    setShowReport(false)
  }, [user.id, year, month])

  useEffect(() => {
    setSelectedIds(new Set())
  }, [user.id, year, month, walletFilter])

  useEffect(() => {
    let cancelled = false
    const { start, end } = monthRange(year, month)
    setLoading(true)
    const within = t => t.date >= start && t.date < end
    Promise.all([
      loadLedger(user.id),
      fetchAll(() => supabase.from('loans').select('id, lend_tx_id, repay_tx_id', { count: 'exact' })
        .eq('user_id', user.id))
    ]).then(([{ entries, transfers: moves, wallets: accounts, rates: rateMap, paydays, today, settings, mari }, loans]) => {
      if (cancelled) return
      setPlan({today, settings, mari})
      setTxs([...entries, ...paydays].filter(within))
      setTransfers(moves.filter(within))
      setLoanLinks(loans)
      setFeeLinks(moves.filter(t => t.fee_tx_id))
      setWallets(accounts)
      setRates(rateMap)
      setLoadError('')
      markSynced()
    }).catch(error => {
      if (cancelled) return
      setShowReport(false)
      setLoadError(error.message || 'Check your connection and try again.')
    }).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => { cancelled = true }
  }, [user.id, year, month, refresh, revision])

  const visibleTxs = useMemo(
    () => walletActivity(txs, transfers, loanLinks, feeLinks, walletFilter),
    [txs, transfers, loanLinks, feeLinks, walletFilter]
  )
  const editable = useMemo(() => visibleTxs.filter(t => !t.owner), [visibleTxs])
  const selected = useMemo(() => editable.filter(t => selectedIds.has(t.id)), [editable, selectedIds])
  const canChange = id => walletsReady && editable.some(t => t.id === id)
  const allVisibleSelected = editable.length > 0 && selected.length === editable.length

  const validateOpeningDates = async row => {
    const message = openingDateError(wallets, row)
    if (!message) return true
    await notify({ title: 'Check the wallet date', message, tone: 'danger' })
    return false
  }

  useEffect(() => {
    if (!showForm) return
    // Only move the date when it falls outside the selected month, so a
    // restored draft keeps the date the user had picked.
    const prefix = `${year}-${String(month + 1).padStart(2, '0')}`
    setForm((prev) =>
      prev.date?.startsWith(prefix) ? prev : { ...prev, date: defaultDateForSelectedMonth() }
    )
  }, [year, month, showForm])

  const onFormWallet = (id) => {
    if (id) rememberWallet(id)
    setForm((prev) => {
      const prevId = (prev.account_id && wallets.some((w) => w.id === prev.account_id))
        ? prev.account_id
        : formWalletId
      const prevCur = walletCurrency(wallets, prevId)
      const nextCur = walletCurrency(wallets, id)
      let fx_rate = prev.fx_rate || ''
      if (nextCur === 'PHP') fx_rate = ''
      else if (nextCur !== prevCur || !fx_rate) fx_rate = rates[nextCur]?.rate ?? ''
      const from_account_id = sourceChoices(wallets, id).some((w) => w.id === prev.from_account_id)
        ? prev.from_account_id
        : ''
      return { ...prev, account_id: id, fx_rate, from_account_id }
    })
  }

  const handleAdd = async (e) => {
    e.preventDefault()
    const amt = Number(form.amount)
    if (saving || !walletsReady || !amt || amt <= 0 || !form.category || !form.date) return
    const money = moneyFields(wallets, formWalletId, amt, form.fx_rate)
    if (!money) return notify(invalidAmount)

    if (!isIncomeCat(form.category) && !allExpense.includes(form.category)) {
      await notify({ title: 'Choose a category', message: 'This category is no longer available.' })
      return
    }
    const isIncome = isIncomeCat(form.category)
    const row = {
      id: draftId,
      date: form.date,
      category: form.category,
      income: isIncome ? money.php : 0,
      expense: isIncome ? 0 : money.php,
      notes: form.notes || null,
      user_id: user.id,
      account_id: money.account_id,
      from_account_id: fromAccountIdForSave(isIncome, wallets, money.account_id, form.from_account_id),
      currency: money.currency,
      original_amount: money.original_amount,
      fx_rate: money.fx_rate
    }
    if (!(await validateOpeningDates(row))) return
    setSaving(true)
    const error = await insertOnce(supabase, row)
    setSaving(false)

    if (error) {
      await notify({ title: 'Check this transaction', message: error, tone: 'danger' })
      load()
      return
    }
    if (money.account_id) rememberWallet(money.account_id)

    setDraftId(newTransactionId())
    setForm({
      date: defaultDateForSelectedMonth(),
      category: form.category,
      amount: '',
      notes: '',
      account_id: roles ? '' : formWalletId,
      from_account_id: '',
      fx_rate: roles || formCurrency === 'PHP' ? '' : form.fx_rate
    })
    setShowForm(false)
    load()
  }

  const handleDelete = async (id) => {
    if (!canChange(id)) return
    const ok = await confirm({
      title: 'Delete transaction?',
      message: 'This will permanently remove this transaction.',
      confirmText: 'Delete',
      tone: 'danger',
    })
    if (!ok) return
    const { error } = await supabase.from('transactions').delete().eq('id', id).eq('user_id', user.id)
    if (error) {
      await notify({ title: 'Something went wrong', message: 'Failed to delete: ' + error.message, tone: 'danger' })
      return
    }
    load()
  }

  const toggleSelect = (id) => {
    if (!canChange(id)) return
    setSelectedIds((prev) => {
      const next = new Set(prev)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })
  }

  const toggleSelectAll = () => {
    setSelectedIds((prev) => {
      const ids = editable.map((t) => t.id)
      const allOn = ids.length > 0 && ids.every((id) => prev.has(id))
      const next = new Set(prev)
      if (allOn) ids.forEach((id) => next.delete(id))
      else ids.forEach((id) => next.add(id))
      return next
    })
  }

  const exitSelectMode = () => {
    setSelectMode(false)
    setSelectedIds(new Set())
  }

  const handleBulkDelete = async () => {
    if (!walletsReady || selected.length === 0) return
    const ok = await confirm({
      title: `Delete ${selected.length} transaction${selected.length > 1 ? 's' : ''}?`,
      message: "This will permanently remove the selected transactions. This can't be undone.",
      confirmText: 'Delete',
      tone: 'danger',
    })
    if (!ok) return
    setBulkDeleting(true)
    const ids = selected.map(t => t.id)
    const { error } = await supabase
      .from('transactions')
      .delete()
      .in('id', ids)
      .eq('user_id', user.id)
    setBulkDeleting(false)
    if (error) {
      await notify({ title: 'Something went wrong', message: 'Failed to delete: ' + error.message, tone: 'danger' })
      return
    }
    exitSelectMode()
    load()
  }

  const onEditWallet = (id) => {
    if (id) rememberWallet(id)
    setEditDraft((prev) => {
      const prevCur = prev.account_id ? walletCurrency(wallets, prev.account_id) : prev.original.currency
      const nextCur = id ? walletCurrency(wallets, id) : prev.original.currency || 'PHP'
      let fx_rate = prev.fx_rate || ''
      if (nextCur === 'PHP') fx_rate = ''
      else if (nextCur === prev.original.currency && nextCur !== prevCur) fx_rate = prev.original.fx_rate
      else if (nextCur !== prevCur || !fx_rate) fx_rate = rates[nextCur]?.rate ?? ''
      const from_account_id = sourceChoices(wallets, id).some((w) => w.id === prev.from_account_id)
        ? prev.from_account_id
        : ''
      return { ...prev, account_id: id, fx_rate, from_account_id }
    })
  }

  useEffect(() => {
    if (!walletsReady || wallets.length === 0) return
    setEditDraft((prev) => {
      if (!prev.from_account_id) return prev
      if (sourceKept(wallets, prev.account_id, prev.from_account_id)) return prev
      return { ...prev, from_account_id: '' }
    })
  }, [walletsReady, wallets, editDraft.account_id, editDraft.from_account_id])

  const startEdit = (t) => {
    if (!canChange(t.id)) return
    const isIncome = Number(t.income) > 0
    const currency = t.currency || 'PHP'
    setEditingId(t.id)
    setEditDraft({
      date: t.date,
      category: t.category || 'Misc',
      amount: t.original_amount != null && t.original_amount !== ''
        ? String(t.original_amount)
        : String(isIncome ? t.income : t.expense),
      notes: t.notes || '',
      account_id: t.account_id || '',
      from_account_id: t.from_account_id || '',
      fx_rate: currency !== 'PHP' && t.fx_rate != null ? String(t.fx_rate) : '',
      original: t
    })
  }

  const cancelEdit = () => {
    setEditingId(null)
  }

  const saveEdit = async (id) => {
    const amt = Number(editDraft.amount)
    if (!canChange(id) || !amt || amt <= 0 || !editDraft.category || !editDraft.date) return
    const original = editDraft.original
    const latest = txs.find(t => t.id === id)
    if (['category', 'date', 'income', 'expense', 'account_id', 'from_account_id', 'notes', 'currency', 'original_amount', 'fx_rate']
      .some(field => original[field] !== latest[field])) {
      await notify({ title: 'Entry changed elsewhere', message: 'Cancel this edit and review the latest entry before changing it.' })
      return
    }
    // An id we have not loaded yet must not be saved as "no wallet".
    if (editDraft.account_id && !wallets.some((w) => w.id === editDraft.account_id)) return
    if (editDraft.category !== original.category && !allIncome.includes(editDraft.category) && !allExpense.includes(editDraft.category)) {
      return notify({ title: 'Choose a category', message: 'This category is no longer available.' })
    }
    const money = moneyFields(wallets, editDraft.account_id, amt, editDraft.fx_rate, original.currency)
    if (!money) return notify(invalidAmount)

    const isIncome = isEditedIncome(original, editDraft.category, allIncome)
    const update = {
      date: editDraft.date,
      category: editDraft.category,
      income: isIncome ? money.php : 0,
      expense: isIncome ? 0 : money.php,
      notes: editDraft.notes || null,
      account_id: money.account_id,
      from_account_id: fromAccountIdForSave(isIncome, wallets, money.account_id, editDraft.from_account_id),
      currency: money.currency,
      original_amount: money.original_amount,
      fx_rate: money.fx_rate
    }
    // A note-only edit must never reprice the entry or change either wallet.
    const notesOnly = update.category === original.category && update.date === original.date &&
      update.account_id === (original.account_id || null) && update.from_account_id === (original.from_account_id || null) &&
      amt === Number(original.original_amount ?? (Number(original.income) > 0 ? original.income : original.expense)) &&
      update.fx_rate === Number(original.fx_rate ?? 1)
    if (!notesOnly && !(await validateOpeningDates(update))) return
    setSavingEdit(true)
    const { error } = notesOnly
      ? await supabase.from('transactions').update({ notes: update.notes }).eq('id', id).eq('user_id', user.id)
      : await writeTransaction(supabase, { ...update, id, user_id: user.id }, latest)
    setSavingEdit(false)

    if (error) {
      await notify({ title: 'Something went wrong', message: 'Failed to update: ' + error.message, tone: 'danger' })
      load()
      return
    }
    if (money.account_id) rememberWallet(money.account_id)
    setEditingId(null)
    load()
  }

  // Used by the floating button on phones: always opens (never toggles) and
  // scrolls up, since the form renders at the top of the page.
  const openAddForm = () => {
    setForm((prev) => ({ ...prev, date: defaultDateForSelectedMonth() }))
    setShowForm(true)
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  // The API also accepts a foreign amount without an assigned wallet.
  const editCurrency = editDraft.account_id ? walletCurrency(wallets, editDraft.account_id) : editDraft.original?.currency || 'PHP'
  const editIsIncome = editDraft.original && isEditedIncome(editDraft.original, editDraft.category, allIncome)
  const onEditCategory = category => setEditDraft(prev => ({
    ...prev, category,
    from_account_id: isEditedIncome(prev.original, category, allIncome) ? prev.from_account_id : ''
  }))
  const byWallet = useMemo(() => new Map(wallets.map(w => [w.id, w])), [wallets])

  return (
    <div className="space-y-6 pb-16 sm:pb-0">
      {/* Phones: title + tool icons on one line, month selector full-width below.
          sm and up: title, month selector, then the labelled buttons (wrapping as needed). */}
      <div className="flex flex-wrap items-start sm:items-center gap-3">
        <div className="flex-1">
          <h1 className="text-2xl font-bold tracking-tight">Transactions</h1>
          <p className="text-sm text-slate-500">Income, expenses and wallet transfers</p>
        </div>
        <div className="flex items-center gap-1 sm:gap-2 sm:order-last">
          <button
            onClick={() => setShowReport(true)}
            disabled={!walletsReady}
            className="btn-ghost h-10 sm:h-auto"
            title="Monthly report"
            aria-label="Monthly report"
          >
            <FileText className="w-4 h-4" />
            <span className="hidden sm:inline">Report</span>
          </button>
          <button
            onClick={() => setShowManage((v) => !v)}
            disabled={!showManage && (categoriesLoading || !!categoryError)}
            className="btn-ghost h-10 sm:h-auto"
            title="Manage categories"
            aria-label="Manage categories"
          >
            <Tags className="w-4 h-4" />
            <span className="hidden sm:inline">Categories</span>
          </button>
          <button
            onClick={() => (selectMode ? exitSelectMode() : setSelectMode(true))}
            disabled={!selectMode && (!walletsReady || !!editingId)}
            className="btn-ghost h-10 sm:h-auto"
            title="Select multiple"
            aria-label={selectMode ? 'Cancel selection' : 'Select multiple'}
          >
            <CheckSquare className="w-4 h-4" />
            <span className="hidden sm:inline">{selectMode ? 'Cancel' : 'Select'}</span>
          </button>
          <button
            onClick={() => {
              setForm((prev) => ({
                ...prev,
                date: defaultDateForSelectedMonth()
              }))
              setShowForm((v) => !v)
            }}
            className="btn-primary hidden sm:inline-flex"
            disabled={saving}
            aria-label="Add transaction"
          >
            <Plus className="w-4 h-4" />
            <span>Add</span>
          </button>
        </div>
        <div className="flex flex-col gap-2 w-full sm:w-auto sm:flex-row sm:items-center">
          <MonthSelector
            year={year}
            month={month}
            onChange={(y, m) => { setYear(y); setMonth(m) }}
            className="w-full sm:w-auto"
          />
          <label className="flex items-center gap-2 text-sm text-slate-500">
            <span className="shrink-0">Wallet</span>
            <select
              className="input sm:w-40"
              aria-label="Filter by wallet"
              value={walletFilter}
              onChange={(e) => setWalletFilter(e.target.value)}
            >
              <option value="all">All</option>
              {wallets.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}{w.is_active ? '' : ' (inactive)'}
                </option>
              ))}
              <option value="none">No wallet</option>
            </select>
          </label>
        </div>
      </div>

      {(loadError || categoryError) && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-sm rounded-xl bg-amber-500/10 p-4">
          <div>
            <p className="font-medium">Could not sync transactions. Changes are paused.</p>
            <p className="text-xs">{categoryError || loadError} {visibleTxs.length > 0 && 'Showing the last loaded entries.'}</p>
          </div>
          <button className="btn-ghost" disabled={loading || categoriesLoading} onClick={() => { refreshCategories(); load() }}>Retry</button>
        </div>
      )}

      {roles && today && !showForm && !selectMode && (walletFilter === 'all' || walletFilter === roles.usd.id) && (
        <VooMode userId={user.id} reload={load} settings={settings} today={today} disabled={!walletsReady} />
      )}

      {!showForm && !selectMode && (
        <button
          onClick={openAddForm}
          className="sm:hidden fixed right-4 bottom-[calc(4.5rem_+_env(safe-area-inset-bottom))] z-30 w-14 h-14 rounded-full bg-emerald-600 hover:bg-emerald-700 active:scale-95 text-white shadow-lg shadow-black/30 flex items-center justify-center transition"
          aria-label="Add transaction"
        >
          <Plus className="w-6 h-6" />
        </button>
      )}

      {showReport && !categoryError && (
        <TransactionReport
          year={year}
          month={month}
          allIncome={allIncome}
          allExpense={allExpense}
          onClose={() => setShowReport(false)}
        />
      )}

      {showManage && (
        <fieldset disabled={categoriesLoading || !!categoryError} className="min-w-0">
          <ManageCategories
            custom={custom}
            deleted={deleted}
            addCategory={addCategory}
            removeCategory={removeCategory}
            deleteDefault={deleteDefault}
            restoreDefault={restoreDefault}
            onClose={() => setShowManage(false)}
          />
        </fieldset>
      )}

      {showForm && (
        <form onSubmit={handleAdd} className="card space-y-4">
          <fieldset disabled={saving} className="grid min-w-0 grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <div>
              <label className="label">Date</label>
              <input
                type="date"
                required
                className="input"
                value={form.date}
                onChange={(e) => setForm({ ...form, date: e.target.value })}
              />
            </div>
            <div>
              <label className="label">Wallet</label>
              <WalletPicker
                wallets={wallets}
                value={formWalletId}
                onChange={onFormWallet}
              />
            </div>
            {formIsIncome && formWalletId && (
              <div className="sm:col-span-2">
                <TakenFromField
                  wallets={wallets}
                  destId={formWalletId}
                  value={form.from_account_id}
                  onChange={(from_account_id) => setForm((prev) => ({ ...prev, from_account_id }))}
                />
              </div>
            )}
            <div>
              <label className="label">Category</label>
              <CategorySelect
                value={form.category}
                onChange={(v) => setForm((prev) => ({
                  ...prev,
                  category: v,
                  from_account_id: isIncomeCat(v) ? prev.from_account_id : ''
                }))}
                incomeList={allIncome}
                expenseList={allExpense}
              />
            </div>
            <div>
              <label className="label">Amount ({formCurrency === 'PHP' ? '₱' : formCurrency})</label>
              <input
                ref={amountRef}
                type="number"
                inputMode="decimal"
                step="0.01"
                min="0"
                required
                placeholder="0.00"
                className="input"
                value={form.amount}
                onChange={(e) => setForm({ ...form, amount: e.target.value })}
              />
            </div>
            {formCurrency !== 'PHP' && (
              <RateField
                currency={formCurrency}
                rate={form.fx_rate}
                amount={form.amount}
                onChange={(fx_rate) => setForm({ ...form, fx_rate })}
              />
            )}
            <div>
              <label className="label">Notes</label>
              <input
                type="text"
                placeholder="Optional"
                className="input"
                value={form.notes}
                onChange={(e) => setForm({ ...form, notes: e.target.value })}
              />
            </div>
            {walletsReady && <BufferWarning mari={mari} today={today} date={form.date}
              wallet={formIsIncome ? form.from_account_id : formWalletId} amount={form.amount} />}
          </fieldset>
          <div className="flex justify-end gap-2">
            <button type="button" disabled={saving} onClick={() => {
              setShowForm(false)
              setDraftId(newTransactionId())
              setForm(prev => ({ ...prev, amount: '', notes: '', from_account_id: '' }))
            }} className="btn-ghost">
              Cancel
            </button>
            <button type="submit" disabled={saving || !walletsReady} className="btn-primary">
              {saving ? 'Saving…' : 'Save Transaction'}
            </button>
          </div>
        </form>
      )}

      {/* Selection action bar */}
      {selectMode && (
        <div className="card flex flex-wrap items-center justify-between gap-3 border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-500/5">
          <div className="flex items-center gap-3">
            <button
              onClick={toggleSelectAll}
              disabled={!walletsReady || !editable.length || bulkDeleting}
              className="flex items-center gap-2 text-sm font-medium text-slate-700 dark:text-slate-200"
            >
              <span className={`w-4 h-4 rounded border flex items-center justify-center ${
                allVisibleSelected
                  ? 'bg-emerald-500 border-emerald-500'
                  : 'border-slate-400 dark:border-slate-600'
              }`}>
                {allVisibleSelected && <Check className="w-3 h-3 text-white" />}
              </span>
              {allVisibleSelected ? 'Deselect all' : 'Select all'}
            </button>
            <span className="text-sm text-slate-500">{selected.length} selected</span>
          </div>
          <div className="flex items-center gap-2">
            <button onClick={exitSelectMode} className="btn-ghost text-sm">Cancel</button>
            <button
              onClick={handleBulkDelete}
              disabled={!walletsReady || selected.length === 0 || bulkDeleting}
              className="btn bg-expense text-white hover:bg-expense/90 text-sm disabled:opacity-50"
            >
              <Trash2 className="w-3.5 h-3.5" />
              {bulkDeleting ? 'Deleting…' : `Delete${selected.length > 0 ? ` (${selected.length})` : ''}`}
            </button>
          </div>
          {editable.length < visibleTxs.length && (
            <p className="w-full text-xs text-slate-500">Linked entries are managed separately and cannot be selected.</p>
          )}
        </div>
      )}

      <div className="card overflow-hidden p-0">
        {loading && !txs.length && !transfers.length ? (
          <div className="p-6 text-sm text-slate-500">Loading…</div>
        ) : loadError && !visibleTxs.length ? null : !txs.length && !transfers.length ? (
          <div className="p-12 text-center">
            <Receipt className="w-10 h-10 mx-auto text-slate-400 mb-3" />
            <p className="font-medium">No transactions for this month</p>
            <p className="text-sm text-slate-500 mt-1">Click "Add" above to record your first one.</p>
          </div>
        ) : visibleTxs.length === 0 ? (
          <div className="p-12 text-center">
            <Receipt className="w-10 h-10 mx-auto text-slate-400 mb-3" />
            <p className="font-medium">No transactions for this wallet</p>
            <p className="text-sm text-slate-500 mt-1">Try another wallet, or All.</p>
          </div>
        ) : (
          <>
            {/* Desktop table (lg+). Tablets get the card list: with the sidebar open, a 768px
                screen leaves ~500px, which pushes the edit/delete column out of view. */}
            <div className="hidden lg:block overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 dark:bg-slate-800/50 text-slate-500">
                  <tr>
                    {selectMode && <th className="w-10 px-4 py-3"></th>}
                    <th className="text-left px-4 py-3 font-medium">Date</th>
                    <th className="text-left px-4 py-3 font-medium">Category</th>
                    <th className="text-right px-4 py-3 font-medium">Money in</th>
                    <th className="text-right px-4 py-3 font-medium">Money out</th>
                    <th className="text-left px-4 py-3 font-medium">Notes</th>
                    <th className="px-4 py-3"></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                  {visibleTxs.map((t) => {
                    if (t.voo) return <VooAllocation key={t.id} entry={t} selectMode={selectMode} userId={user.id} reload={load} disabled={!walletsReady} desktop />
                    if (!t.owner && editingId === t.id) {
                      return (
                        <tr key={t.id} className="bg-emerald-50/40 dark:bg-emerald-500/5">
                          <td className="px-4 py-2">
                            <input
                              type="date"
                              className="input !py-1 !text-sm"
                              value={editDraft.date}
                              onChange={(e) => setEditDraft({ ...editDraft, date: e.target.value })}
                            />
                          </td>
                          <td className="px-4 py-2 space-y-1">
                            <CategorySelect
                              value={editDraft.category}
                              onChange={onEditCategory}
                              compact
                              incomeList={allIncome}
                              expenseList={allExpense}
                            />
                            <WalletPicker
                              wallets={wallets}
                              value={editDraft.account_id}
                              onChange={onEditWallet}
                              allowNone
                              compact
                            />
                            {editIsIncome && editDraft.account_id && (
                              <TakenFromField
                                wallets={wallets}
                                destId={editDraft.account_id}
                                value={editDraft.from_account_id}
                                onChange={(from_account_id) => setEditDraft((prev) => ({ ...prev, from_account_id }))}
                                compact
                              />
                            )}
                          </td>
                          <td className="px-4 py-2" colSpan={2}>
                            <div className="flex flex-col items-end gap-1">
                              <div className="flex items-center gap-2 justify-end">
                                <span className={`text-xs ${editIsIncome ? 'text-income' : 'text-expense'}`}>
                                  {editIsIncome ? 'Income' : 'Expense'}
                                  {editCurrency !== 'PHP' ? ` · ${editCurrency}` : ''}
                                </span>
                                <input
                                  type="number"
                                  step="0.01"
                                  min="0"
                                  className="input !py-1 !text-sm w-32 text-right"
                                  value={editDraft.amount}
                                  onChange={(e) => setEditDraft({ ...editDraft, amount: e.target.value })}
                                />
                              </div>
                              {editCurrency !== 'PHP' && (
                                <RateField
                                  currency={editCurrency}
                                  rate={editDraft.fx_rate}
                                  amount={editDraft.amount}
                                  compact
                                  onChange={(fx_rate) => setEditDraft({ ...editDraft, fx_rate })}
                                />
                              )}
                            </div>
                          </td>
                          <td className="px-4 py-2">
                            <input
                              type="text"
                              placeholder="Notes"
                              className="input !py-1 !text-sm"
                              value={editDraft.notes}
                              onChange={(e) => setEditDraft({ ...editDraft, notes: e.target.value })}
                            />
                          </td>
                          <td className="px-4 py-2 text-right whitespace-nowrap">
                            <button
                              onClick={() => saveEdit(t.id)}
                              disabled={savingEdit || !walletsReady}
                              className="p-1.5 rounded text-emerald-500 hover:bg-emerald-500/10 disabled:opacity-50"
                              aria-label="Save"
                            >
                              <Check className="w-4 h-4" />
                            </button>
                            <button
                              onClick={cancelEdit}
                              className="p-1.5 rounded text-slate-400 hover:bg-slate-500/10"
                              aria-label="Cancel"
                            >
                              <X className="w-4 h-4" />
                            </button>
                          </td>
                        </tr>
                      )
                    }
                    const selectable = selectMode && !t.owner && walletsReady
                    const isSelected = !t.owner && selectedIds.has(t.id)
                    return (
                      <tr
                        key={t.id}
                        className={`hover:bg-slate-50 dark:hover:bg-slate-800/30 ${selectable ? 'cursor-pointer' : ''} ${isSelected ? 'bg-emerald-50/60 dark:bg-emerald-500/10' : ''}`}
                        onClick={selectable ? () => toggleSelect(t.id) : undefined}
                      >
                        {selectMode && (
                          <td className="px-4 py-3">
                            {selectable && <span className={`w-4 h-4 rounded border flex items-center justify-center ${
                              isSelected ? 'bg-emerald-500 border-emerald-500' : 'border-slate-400 dark:border-slate-600'
                            }`}>
                              {isSelected && <Check className="w-3 h-3 text-white" />}
                            </span>}
                          </td>
                        )}
                        <td className="px-4 py-3 whitespace-nowrap">
                          {new Date(t.date).toLocaleDateString('en-US', {
                            month: 'short', day: 'numeric'
                          })}
                        </td>
                        <td className="px-4 py-3">
                          <ActivityCategory entry={t} byWallet={byWallet} />
                        </td>
                        <ActivityAmount entry={t} byWallet={byWallet} filter={walletFilter} table />
                        <td className="px-4 py-3 text-slate-500 max-w-[10rem] xl:max-w-xs truncate">
                          {t.notes || '—'}
                        </td>
                        <td className="px-4 py-3 text-right whitespace-nowrap">
                          {t.owner ? <OwnerLink owner={t.owner} /> : !selectMode && walletsReady && (
                            <>
                              <button
                                onClick={() => startEdit(t)}
                                className="p-1.5 rounded text-slate-400 hover:text-emerald-500 hover:bg-emerald-500/10"
                                aria-label="Edit"
                              >
                                <Pencil className="w-4 h-4" />
                              </button>
                              <button
                                onClick={() => handleDelete(t.id)}
                                className="p-1.5 rounded text-slate-400 hover:text-expense hover:bg-expense/10"
                                aria-label="Delete"
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            </>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>

            {/* Phone + tablet list */}
            <ul className="lg:hidden divide-y divide-slate-200 dark:divide-slate-800">
              {visibleTxs.map((t) => {
                if (t.voo) return <VooAllocation key={t.id} entry={t} selectMode={selectMode} userId={user.id} reload={load} disabled={!walletsReady} />
                if (!t.owner && editingId === t.id) {
                  return (
                    <li key={t.id} className="p-4 space-y-3 bg-emerald-50/40 dark:bg-emerald-500/5">
                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <label className="label">Date</label>
                          <input
                            type="date"
                            className="input"
                            value={editDraft.date}
                            onChange={(e) => setEditDraft({ ...editDraft, date: e.target.value })}
                          />
                        </div>
                        <div>
                          <label className="label">Amount ({editCurrency === 'PHP' ? '₱' : editCurrency})</label>
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            className="input"
                            value={editDraft.amount}
                            onChange={(e) => setEditDraft({ ...editDraft, amount: e.target.value })}
                          />
                        </div>
                      </div>
                      <div>
                        <label className="label">Wallet</label>
                        <WalletPicker
                          wallets={wallets}
                          value={editDraft.account_id}
                          onChange={onEditWallet}
                          allowNone
                        />
                      </div>
                      {editIsIncome && editDraft.account_id && (
                        <TakenFromField
                          wallets={wallets}
                          destId={editDraft.account_id}
                          value={editDraft.from_account_id}
                          onChange={(from_account_id) => setEditDraft((prev) => ({ ...prev, from_account_id }))}
                        />
                      )}
                      {editCurrency !== 'PHP' && (
                        <RateField
                          currency={editCurrency}
                          rate={editDraft.fx_rate}
                          amount={editDraft.amount}
                          onChange={(fx_rate) => setEditDraft({ ...editDraft, fx_rate })}
                        />
                      )}
                      <div>
                        <label className="label">Category</label>
                        <CategorySelect
                          value={editDraft.category}
                          onChange={onEditCategory}
                          incomeList={allIncome}
                          expenseList={allExpense}
                        />
                      </div>
                      <div>
                        <label className="label">Notes</label>
                        <input
                          type="text"
                          className="input"
                          value={editDraft.notes}
                          onChange={(e) => setEditDraft({ ...editDraft, notes: e.target.value })}
                        />
                      </div>
                      <div className="flex justify-end gap-2 pt-1">
                        <button onClick={cancelEdit} className="btn-ghost">Cancel</button>
                        <button
                          onClick={() => saveEdit(t.id)}
                          disabled={savingEdit || !walletsReady}
                          className="btn-primary"
                        >
                          {savingEdit ? 'Saving…' : 'Save'}
                        </button>
                      </div>
                    </li>
                  )
                }
                const selectable = selectMode && !t.owner && walletsReady
                const isSelected = !t.owner && selectedIds.has(t.id)
                return (
                  <li
                    key={t.id}
                    className={`p-4 flex items-start gap-3 ${selectable ? 'cursor-pointer' : ''} ${isSelected ? 'bg-emerald-50/60 dark:bg-emerald-500/10' : ''}`}
                    onClick={selectable ? () => toggleSelect(t.id) : undefined}
                  >
                    {selectable && (
                      <span className={`mt-0.5 w-5 h-5 flex-shrink-0 rounded border flex items-center justify-center ${
                        isSelected ? 'bg-emerald-500 border-emerald-500' : 'border-slate-400 dark:border-slate-600'
                      }`}>
                        {isSelected && <Check className="w-3.5 h-3.5 text-white" />}
                      </span>
                    )}
                    <div className="flex-1 min-w-0">
                      <div className="flex items-start justify-between gap-2 mb-1">
                        <ActivityCategory entry={t} byWallet={byWallet} />
                        <ActivityAmount entry={t} byWallet={byWallet} filter={walletFilter} />
                      </div>
                      <div className="flex justify-between items-center text-xs text-slate-500">
                        <span>
                          {new Date(t.date).toLocaleDateString('en-US', {
                            month: 'short', day: 'numeric', year: 'numeric'
                          })}
                        </span>
                        {t.owner ? <OwnerLink owner={t.owner} /> : !selectMode && walletsReady && (
                          <div className="flex items-center gap-1 -my-2 -mr-3">
                            <button
                              onClick={() => startEdit(t)}
                              className="icon-btn text-slate-400 hover:text-emerald-500"
                              aria-label="Edit"
                            >
                              <Pencil className="w-4 h-4" />
                            </button>
                            <button
                              onClick={() => handleDelete(t.id)}
                              className="icon-btn text-slate-400 hover:text-expense"
                              aria-label="Delete"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>
                        )}
                      </div>
                      {t.notes && (
                        <div className="text-xs text-slate-500 mt-1 truncate">{t.notes}</div>
                      )}
                    </div>
                  </li>
                )
              })}
            </ul>
          </>
        )}
      </div>
    </div>
  )
}

// Drafts older than this are dropped so a forgotten one doesn't reopen days later.
const DRAFT_MAX_AGE_MS = 12 * 60 * 60 * 1000

function readDraft(key) {
  try {
    const d = JSON.parse(localStorage.getItem(key))
    if (!d?.form || Date.now() - d.savedAt > DRAFT_MAX_AGE_MS) return null
    return d
  } catch {
    return null
  }
}

function ManageCategories({ custom, deleted, addCategory, removeCategory, deleteDefault, restoreDefault, onClose }) {
  const { confirm } = useConfirm()
  const [name, setName] = useState('')
  const [type, setType] = useState('expense')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  const handleAdd = async (e) => {
    e.preventDefault()
    setError('')
    setSaving(true)
    const res = await addCategory(name, type)
    setSaving(false)
    if (!res.ok) { setError(res.error); return }
    setName('')
  }

  // Build full lists: defaults (active + hidden) + custom
  const defaultIncome = INCOME_CATEGORIES.map((n) => ({ name: n, type: 'income', isDefault: true, hidden: deleted.includes(n) }))
  const defaultExpense = EXPENSE_CATEGORIES.map((n) => ({ name: n, type: 'expense', isDefault: true, hidden: deleted.includes(n) }))
  const customIncome = custom.filter((c) => c.type === 'income').map((c) => ({ ...c, isDefault: false, hidden: false }))
  const customExpense = custom.filter((c) => c.type === 'expense').map((c) => ({ ...c, isDefault: false, hidden: false }))

  const incomeItems = [...defaultIncome, ...customIncome]
  const expenseItems = [...defaultExpense, ...customExpense]

  const handleRemove = async (item) => {
    const ok = await confirm({
      title: item.isDefault ? `Hide "${item.name}"?` : `Remove "${item.name}"?`,
      message: item.isDefault
        ? "It won't appear in dropdowns anymore. You can restore it later."
        : "Existing transactions keep the label but it won't appear in the dropdown.",
      confirmText: item.isDefault ? 'Hide' : 'Remove',
      tone: 'danger',
    })
    if (!ok) return
    const result = await (item.isDefault ? deleteDefault(item.name) : removeCategory(item.name))
    setError(result?.error || '')
  }

  const handleRestore = async name => {
    const result = await restoreDefault(name)
    setError(result.error || '')
  }

  return (
    <div className="card space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Settings2 className="w-4 h-4 text-slate-400" />
          <h2 className="font-semibold">Manage categories</h2>
        </div>
        <button onClick={onClose} className="btn-ghost !p-2" aria-label="Close">
          <X className="w-4 h-4" />
        </button>
      </div>

      <p className="text-xs text-slate-500">
        Protected categories (Salary, Food, Bills, etc.) can't be removed. Others can be hidden or deleted.
        Hidden defaults can be restored with the <RotateCcw className="inline w-3 h-3" /> button.
      </p>

      <form onSubmit={handleAdd} className="grid grid-cols-1 sm:grid-cols-[1fr_auto_auto] gap-2">
        <input
          type="text"
          required
          maxLength={32}
          placeholder="New category name"
          className="input"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <select className="input sm:w-36" value={type} onChange={(e) => setType(e.target.value)}>
          <option value="expense">Expense</option>
          <option value="income">Income</option>
        </select>
        <button type="submit" disabled={saving} className="btn-primary">
          <Plus className="w-4 h-4" /> Add
        </button>
      </form>

      {error && <div className="text-sm text-expense bg-expense/10 px-3 py-2 rounded-lg">{error}</div>}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <CategoryColumn title="Income" items={incomeItems} onRemove={handleRemove} onRestore={handleRestore} tone="income" />
        <CategoryColumn title="Expenses" items={expenseItems} onRemove={handleRemove} onRestore={handleRestore} tone="expense" />
      </div>
    </div>
  )
}

function CategoryColumn({ title, items, onRemove, onRestore, tone }) {
  return (
    <div>
      <h3 className="text-xs uppercase tracking-wide text-slate-500 font-semibold mb-2">{title}</h3>
      <ul className="space-y-1.5">
        {items.map((c) => {
          const isProtected = PROTECTED_CATEGORIES.has(c.name)
          return (
            <li
              key={c.name}
              className={`flex items-center justify-between rounded-lg px-3 py-1.5 ${
                c.hidden
                  ? 'bg-slate-50 dark:bg-slate-800/30 opacity-50'
                  : 'bg-slate-100 dark:bg-slate-800/60'
              }`}
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <span className={`text-sm truncate ${c.hidden ? 'line-through text-slate-400' : tone === 'income' ? 'text-income' : 'text-expense'}`}>
                  {c.name}
                </span>
                {isProtected && (
                  <span className="text-[9px] text-slate-400 border border-slate-300 dark:border-slate-600 rounded px-1">lock</span>
                )}
                {!c.isDefault && (
                  <span className="text-[9px] text-slate-400 border border-slate-300 dark:border-slate-600 rounded px-1">custom</span>
                )}
              </div>
              {c.hidden ? (
                <button
                  onClick={() => onRestore(c.name)}
                  className="p-1 rounded text-slate-400 hover:text-emerald-500"
                  aria-label={`Restore ${c.name}`}
                  title="Restore"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                </button>
              ) : !isProtected ? (
                <button
                  onClick={() => onRemove(c)}
                  className="p-1 rounded text-slate-400 hover:text-expense"
                  aria-label={`Remove ${c.name}`}
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              ) : (
                <div className="w-6" />
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function CategorySelect({ value, onChange, compact, incomeList, expenseList }) {
  const income = (incomeList || INCOME_CATEGORIES).filter((c) => c !== RECONCILIATION_CATEGORY)
  const expense = (expenseList || EXPENSE_CATEGORIES).filter((c) => c !== RECONCILIATION_CATEGORY)
  return (
    <select
      className={`input ${compact ? '!py-1 !text-sm' : ''}`}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    >
      {value && !income.includes(value) && !expense.includes(value) && (
        <option value={value}>{value} (hidden)</option>
      )}
      <optgroup label="Income">
        {income.map((c) => <option key={c}>{c}</option>)}
      </optgroup>
      <optgroup label="Expenses">
        {expense.map((c) => <option key={c}>{c}</option>)}
      </optgroup>
    </select>
  )
}

// Active wallets, plus the row's own wallet when it has been deactivated.
function walletOptions(wallets, value) {
  const active = wallets.filter((w) => w.is_active)
  if (value && !active.some((w) => w.id === value)) {
    const extra = wallets.find((w) => w.id === value)
    if (extra) return [...active, extra]
  }
  return active
}

function walletCurrency(wallets, id) {
  if (!id) return 'PHP'
  return wallets.find((w) => w.id === id)?.currency || 'PHP'
}

// Active wallets in the destination's currency, excluding the destination itself.
function sourceChoices(wallets, destId) {
  if (!destId) return []
  const currency = walletCurrency(wallets, destId)
  return wallets.filter((w) => w.is_active && w.id !== destId && walletCurrency(wallets, w.id) === currency)
}

// Same currency and not the destination. Inactive still counts so an edit keeps
// a source wallet that was turned off after the entry was saved.
function sourceKept(wallets, destId, sourceId) {
  if (!destId || !sourceId || sourceId === destId) return false
  const dest = wallets.find((w) => w.id === destId)
  const source = wallets.find((w) => w.id === sourceId)
  if (!dest || !source) return false
  return (source.currency || 'PHP') === (dest.currency || 'PHP')
}

function fromAccountIdForSave(isIncome, wallets, destId, sourceId) {
  if (!isIncome || !sourceKept(wallets, destId, sourceId)) return null
  return sourceId
}

// last wallet if it is still active, else the first active PHP wallet named
// Maya or Cash (list order), else the first active PHP wallet, else the first active wallet.
function defaultWalletId(active) {
  const last = lastWalletId()
  if (last && active.some((w) => w.id === last)) return last
  const named = active.find((w) => w.currency === 'PHP' && (w.name === 'Maya' || w.name === 'Cash'))
  if (named) return named.id
  const php = active.find((w) => w.currency === 'PHP')
  if (php) return php.id
  return active[0]?.id || ''
}

const invalidAmount = {
  title: 'Check amount and rate',
  message: 'The amount must be worth at least ₱0.01. Use a positive rate up to 1,000,000 PHP per unit.'
}

function moneyFields(wallets, accountId, amount, rateInput, unassignedCurrency = 'PHP') {
  const wallet = accountId ? wallets.find((w) => w.id === accountId) : null
  if (accountId && !wallet) return null
  const currency = wallet?.currency || unassignedCurrency || 'PHP'
  const rate = currency === 'PHP' ? 1 : storedRate(rateInput)
  const original = round2(amount)
  const php = toPhp(original, currency, rate)
  if (!Number.isFinite(php) || php < 0.01) return null
  return {
    account_id: wallet ? wallet.id : null,
    currency,
    original_amount: original,
    fx_rate: rate,
    php
  }
}

function walletSelectLabel(w) {
  return `${w.name}${w.currency && w.currency !== 'PHP' ? ` (${w.currency})` : ''}${w.is_active ? '' : ' (inactive)'}`
}

function TakenFromField({ wallets, destId, value, onChange, compact = false }) {
  const options = sourceChoices(wallets, destId)
  const extra = value && !options.some((w) => w.id === value) && sourceKept(wallets, destId, value)
    ? wallets.find((w) => w.id === value)
    : null
  return (
    <div>
      <label className="label">Taken from</label>
      <select
        className={`input ${compact ? '!py-1 !text-sm' : ''}`}
        value={value || ''}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">Nowhere (new money)</option>
        {options.map((w) => (
          <option key={w.id} value={w.id}>{walletSelectLabel(w)}</option>
        ))}
        {extra && <option value={extra.id}>{walletSelectLabel(extra)}</option>}
      </select>
      <p className="text-xs text-slate-500 mt-1">
        Pick this when you moved your own money here, e.g. from MariBank. That wallet goes down by the same amount.
      </p>
    </div>
  )
}

function WalletPicker({ wallets, value, onChange, allowNone = false, compact = false }) {
  const options = walletOptions(wallets, value)
  if (options.length === 0) {
    return (
      <div>
        <div className={`input text-slate-400 ${compact ? '!py-1 !text-sm' : ''}`}>No wallet</div>
        <Link to="/wallets" className="text-xs text-emerald-600 dark:text-emerald-400 hover:underline mt-1 inline-block">
          Set up wallets
        </Link>
      </div>
    )
  }
  return (
    <select
      className={`input ${compact ? '!py-1 !text-sm' : ''}`}
      value={value || ''}
      onChange={(e) => onChange(e.target.value)}
    >
      {allowNone && <option value="">No wallet</option>}
      {options.map((w) => (
        <option key={w.id} value={w.id}>
          {w.name}{w.currency && w.currency !== 'PHP' ? ` (${w.currency})` : ''}{w.is_active ? '' : ' (inactive)'}
        </option>
      ))}
    </select>
  )
}

function RateField({ currency, rate, amount, onChange, compact = false }) {
  const php = toPhp(round2(amount), currency, storedRate(rate))
  return (
    <div className={compact ? 'w-full' : ''}>
      <label className="label">PHP per 1 {currency}</label>
      <input
        type="number"
        inputMode="decimal"
        step="any"
        min="0"
        required
        className={`input ${compact ? '!py-1 !text-sm text-right' : ''}`}
        value={rate}
        onChange={(e) => onChange(e.target.value)}
      />
      <p className="text-xs text-slate-500 mt-1">= {formatMoney(php)}</p>
    </div>
  )
}

function OwnerLink({ owner }) {
  return (
    <Link to={owner.path} className="inline-flex items-center min-h-9 text-xs text-emerald-700 dark:text-emerald-400 hover:underline">
      Manage in {owner.label}
    </Link>
  )
}

function ActivityCategory({ entry, byWallet }) {
  const from = byWallet.get(entry.from_account_id)?.name
  const to = byWallet.get(entry.account_id)?.name
  const action = entry.transfer?.plan_action
  return (
    <div className="flex flex-wrap items-center gap-1.5 min-w-0 break-words">
      <span className={`pill max-w-full break-all ${categoryBg(entry.category)}`}>{entry.category}</span>
      {entry.linkedFee && <span className="text-xs text-slate-500 dark:text-slate-400">Included in wallet movement</span>}
      {action === 'save' && <span className="text-xs text-savings">Set aside</span>}
      {action === 'release' && <span className="text-xs text-savings">Released from savings</span>}
      {entry.from_account_id ? (
        <span className="text-xs break-all text-slate-500 dark:text-slate-400">{from || 'Unknown'} → {to || 'Unknown'}</span>
      ) : to && (
        <span className="pill max-w-full break-all bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400 text-[10px]">{to}</span>
      )}
    </div>
  )
}

function ActivityAmount({ entry, byWallet, filter, table = false }) {
  const { transfer, from_account_id, account_id, income, expense, currency, original_amount, fx_rate } = entry
  const showBoth = filter === 'all' && !!from_account_id
  const isIn = !entry.source && (!!transfer || Number(income) > 0)
  const incoming = transfer
    ? formatMoney(transfer.to_amount, byWallet.get(account_id)?.currency)
    : formatPeso(income)
  const outgoing = transfer
    ? formatMoney(transfer.from_amount, byWallet.get(from_account_id)?.currency)
    : formatPeso(from_account_id ? income : expense)
  const foreign = !transfer && currency && currency !== 'PHP' && original_amount != null && (
    <div className="text-[11px] font-normal text-slate-500">
      {formatMoney(original_amount, currency)} @ {Number(fx_rate)}
    </div>
  )
  if (table) return (
    <>
      <td className="px-4 py-3 text-right text-income font-medium">
        {isIn ? <>{incoming}{foreign}</> : '—'}
      </td>
      <td className="px-4 py-3 text-right text-expense font-medium">
        {showBoth || !isIn ? <>{outgoing}{!isIn && foreign}</> : '—'}
      </td>
    </>
  )
  return (
    <div className="text-right shrink-0 font-semibold text-sm">
      {(showBoth || !isIn) && <div className="text-expense">-{outgoing}</div>}
      {isIn && <div className="text-income">+{incoming}</div>}
      {foreign}
    </div>
  )
}
