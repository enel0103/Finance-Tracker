import { useState, useEffect, useCallback, useRef } from 'react'
import {
  HandCoins, Plus, Pencil, Trash2, Check, X,
  BellOff, BellRing, ChevronDown, ChevronUp, CalendarDays
} from 'lucide-react'
import { supabase } from '../lib/supabase'
import { fetchAll } from '../lib/fetchAll'
import { markSynced, useRefresh } from '../lib/useRefresh'
import { useAuth } from '../contexts/AuthContext.jsx'
import { formatPeso, todayISO } from '../lib/utils.js'
import { fetchWallets, lastWalletId } from '../lib/ledger.js'
import { newTransactionId } from '../lib/addTransaction.js'
import { openingDateError } from '../lib/transactionActivity.js'
import { getSubscriptionStatus, enablePush, disablePush } from '../lib/push.js'
import { useConfirm } from '../contexts/ConfirmContext.jsx'

const REMIND_PRESETS = [3, 7, 10, 14, 30]
const LOAN_CATEGORY = 'Loan'

function loanExpense(fields) {
  return {
    date: fields.date_lent,
    expense: fields.amount,
    income: 0,
    category: LOAN_CATEGORY,
    notes: `Lent to ${fields.borrower}${fields.notes ? ` — ${fields.notes}` : ''}`,
    account_id: fields.account_id || null,
    currency: 'PHP',
    original_amount: fields.amount,
    fx_rate: 1,
  }
}

async function checkLoan(userId, loan) {
  const { data, error } = await supabase.from('loans').select('*')
    .eq('id', loan.id).eq('user_id', userId).maybeSingle()
  if (error) throw error
  if (!data || Object.keys(loan).some(key => loan[key] !== data[key])) {
    throw new Error('This loan changed elsewhere. Review the latest loan before trying again.')
  }
  if (loan.deduct !== !!loan.lend_tx_id || (loan.deduct && loan.is_settled) !== !!loan.repay_tx_id) {
    throw new Error('Check the missing or invalid transaction link for this loan.')
  }
}

// An error-free response can still mean no row matched. Never advance the
// loan record unless the linked expense and any repayment were accounted for.
async function checkedWrite(query, count = 1) {
  const { data, error, status } = await query.select('id')
  if (error || data?.length !== count) {
    const rejected = (status >= 400 && status < 500 && status !== 408) || (!error && data?.length === 0)
    const message = rejected
      ? error?.message || 'A record is missing or changed. Review the loan and its transactions.'
      : 'Save unconfirmed. Check Loans and Transactions before trying again.'
    throw Object.assign(new Error(message), { rejected })
  }
}

// A missing draft means delete. A missing original means create. Settlement
// itself uses the single database operation below.
async function writeLoan(userId, original, fields, draftIds) {
  if (original) {
    if (fields && original.is_settled) throw new Error('Undo the settlement before editing this loan.')
    await checkLoan(userId, original)
  }
  const linkedIds = [original?.lend_tx_id, original?.repay_tx_id].filter(Boolean)
  const linked = query => query.eq('user_id', userId).eq('category', LOAN_CATEGORY).in('id', linkedIds)
  let lend_tx_id = original?.lend_tx_id || null
  let undo
  if (linkedIds.length) {
    const { data: rows, error } = await linked(supabase.from('transactions').select('*'))
    if (error) throw error
    if (rows?.length !== linkedIds.length || rows.some(row =>
      Number(row.id === lend_tx_id ? row.expense : row.income) !== Number(original.amount))) {
      throw new Error('Check the missing or invalid linked transactions before changing this loan.')
    }
    if (!fields?.deduct) {
      await checkedWrite(linked(supabase.from('transactions').delete()), linkedIds.length)
      undo = () => checkedWrite(supabase.from('transactions').insert(rows), rows.length)
      lend_tx_id = null
    } else {
      const next = loanExpense(fields)
      const previous = Object.fromEntries(Object.keys(next).map(key => [key, rows[0][key]]))
      await checkedWrite(linked(supabase.from('transactions').update(next))
        .eq('expense', original.amount).eq('date', previous.date))
      undo = () => checkedWrite(linked(supabase.from('transactions').update(previous))
        .eq('expense', next.expense).eq('date', next.date).eq('notes', next.notes))
    }
  } else if (fields?.deduct) {
    lend_tx_id = draftIds.expense
    await checkedWrite(supabase.from('transactions').insert({
      id: lend_tx_id, user_id: userId, ...loanExpense(fields)
    }))
    undo = () => checkedWrite(supabase.from('transactions').delete()
      .eq('id', lend_tx_id).eq('user_id', userId).eq('category', LOAN_CATEGORY))
  }

  try {
    const loans = supabase.from('loans')
    if (original) {
      const query = fields ? loans.update({ ...fields, lend_tx_id }) : loans.delete()
      await checkedWrite(query.eq('id', original.id).eq('user_id', userId)
        .eq('is_settled', original.is_settled).eq('deduct', original.deduct)
        .eq('amount', original.amount).eq('date_lent', original.date_lent))
    } else {
      await checkedWrite(loans.insert({ ...fields, id: draftIds.loan, user_id: userId, is_settled: false, lend_tx_id }))
    }
  } catch (error) {
    // A lost response may have committed. Undo only a definite rejection.
    if (undo && error.rejected) {
      try { await undo() } catch {
        throw new Error('Could not restore the linked transactions. Review Loans and Transactions before trying again.')
      }
    }
    throw error
  }
}

function defaultPhpWalletId(phpWallets) {
  const last = lastWalletId()
  if (last && phpWallets.some((w) => w.id === last)) return last
  const named = phpWallets.find((w) => w.name === 'Maya' || w.name === 'Cash')
  if (named) return named.id
  return phpWallets[0]?.id || ''
}

function defaultRepayWalletId(choices, loan) {
  if (choices.some(w => w.id === loan.repay_account_id)) return loan.repay_account_id
  const gcash = choices.find((w) => w.name === 'GCash')
  if (gcash) return gcash.id
  if (loan.account_id && choices.some((w) => w.id === loan.account_id)) return loan.account_id
  return choices[0]?.id || ''
}

function daysSince(dateStr) {
  const lent = new Date(dateStr + 'T00:00:00')
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  return Math.floor((today - lent) / (1000 * 60 * 60 * 24))
}

function LoanStatusBadge({ dateLent, remindEveryDays }) {
  const days = daysSince(dateLent)
  const cycle = days % remindEveryDays
  const daysLeft = remindEveryDays - cycle

  if (days === 0) return <span className="pill bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400">Lent today</span>
  if (daysLeft <= 1) return <span className="pill bg-amber-500/10 text-amber-500">Reminder due</span>
  return <span className="pill bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400">{days}d ago</span>
}

function LoanForm({ initial: source, phpWallets, allWallets, walletsReady, onSave, onCancel }) {
  // Keep the loan we began editing for comparison if the bot edits it on resume.
  const [initial] = useState(source)
  const [draftIds] = useState(() => ({ loan: newTransactionId(), expense: newTransactionId() }))
  const [borrower, setBorrower] = useState(initial?.borrower || '')
  const [amount, setAmount] = useState(initial?.amount ?? '')
  const [dateLent, setDateLent] = useState(initial?.date_lent || todayISO())
  const [remindDays, setRemindDays] = useState(initial?.remind_every_days || 7)
  const [customDays, setCustomDays] = useState(initial?.remind_every_days ?? '')
  const [useCustom, setUseCustom] = useState(
    initial ? !REMIND_PRESETS.includes(initial.remind_every_days) : false
  )
  const [notes, setNotes] = useState(initial?.notes || '')
  const [deduct, setDeduct] = useState(initial?.deduct ?? true)
  const [accountId, setAccountId] = useState(initial?.account_id || '')
  const [saving, setSaving] = useState(false)
  // A pre-wallet loan must stay unassigned when only its note changes.
  const legacy = initial?.deduct && !initial.account_id
  const unavailable = accountId && !phpWallets.some(wallet => wallet.id === accountId)
  const needsWallet = !accountId && !legacy && allWallets.length > 0
  const walletError = walletsReady && deduct && (
    unavailable || needsWallet
      ? 'Choose an active PHP wallet or turn off the deduction.'
      : openingDateError(phpWallets, { account_id: accountId, date: dateLent })
  )

  useEffect(() => {
    if (walletsReady && deduct && !accountId && !legacy && phpWallets.length) {
      setAccountId(defaultPhpWalletId(phpWallets))
    }
  }, [walletsReady, deduct, accountId, legacy, phpWallets])

  const effectiveDays = useCustom ? (Number(customDays) || remindDays) : remindDays

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (useCustom && (!Number(customDays) || Number(customDays) < 1)) return
    if (saving || !walletsReady || walletError || initial?.is_settled || !borrower.trim()) return
    setSaving(true)
    await onSave({
      borrower: borrower.trim(),
      amount: Number(amount),
      date_lent: dateLent,
      remind_every_days: effectiveDays,
      notes: notes.trim() || null,
      deduct,
      account_id: deduct ? (accountId || null) : null,
    }, initial, draftIds)
    setSaving(false)
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-3">
      <div className="grid grid-cols-2 gap-3">
        <div className="col-span-2">
          <label className="label">Borrower name *</label>
          <input
            type="text"
            required
            maxLength={60}
            className="input"
            placeholder="e.g. Juan dela Cruz"
            value={borrower}
            onChange={(e) => setBorrower(e.target.value)}
          />
        </div>
        <div>
          <label className="label">Amount (₱) *</label>
          <input
            type="number"
            required
            min="1"
            step="0.01"
            disabled={initial?.is_settled}
            className="input"
            placeholder="0.00"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
        </div>
        <div>
          <label className="label">Date lent</label>
          <input
            type="date"
            required
            disabled={initial?.is_settled}
            className="input"
            value={dateLent}
            onChange={(e) => setDateLent(e.target.value)}
          />
        </div>
        <div>
          <label className="label">Remind me every</label>
          <select
            className="input"
            value={useCustom ? 'custom' : remindDays}
            onChange={(e) => {
              if (e.target.value === 'custom') {
                setUseCustom(true)
              } else {
                setUseCustom(false)
                setRemindDays(Number(e.target.value))
              }
            }}
          >
            {REMIND_PRESETS.map((d) => (
              <option key={d} value={d}>{d} days</option>
            ))}
            <option value="custom">Custom…</option>
          </select>
        </div>
        {useCustom && (
          <div>
            <label className="label">Custom interval (days)</label>
            <input
              type="number"
              required
              min="1"
              max="365"
              className="input"
              placeholder="e.g. 21"
              value={customDays}
              onChange={(e) => setCustomDays(e.target.value)}
            />
          </div>
        )}
        <div className={useCustom ? 'col-span-2' : ''}>
          <label className="label">Notes (optional)</label>
          <input
            type="text"
            maxLength={120}
            className="input"
            placeholder="What for, any context…"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />
        </div>
      </div>

      {/* Deduct-from-money toggle. Editable for both new and existing loans —
          toggling it on an existing loan creates/removes the linked Loan
          expense transaction (handled in updateLoan). Disabled once settled,
          since the repayment income is already recorded. */}
      <label className={`flex items-start gap-3 rounded-lg border border-slate-200 dark:border-slate-700 p-3 ${initial?.is_settled ? 'opacity-60' : 'cursor-pointer'}`}>
        <input
          type="checkbox"
          className="mt-0.5 h-4 w-4 accent-emerald-500"
          checked={deduct}
          disabled={initial?.is_settled}
          onChange={(e) => setDeduct(e.target.checked)}
        />
        <span className="text-sm">
          <span className="font-medium">Deduct from my money</span>
          <span className="block text-xs text-slate-500 mt-0.5">
            {initial?.is_settled
              ? 'Already settled — change can\'t be applied to a paid loan.'
              : <>Records a <span className="font-medium">Loan</span> expense on the date lent so it lowers your available money. When marked paid, the amount is added back as income. Uncheck to just track it here without touching your transactions.</>}
          </span>
        </span>
      </label>

      {deduct && !initial?.is_settled && (phpWallets.length > 0 || unavailable) && (
        <div>
          <label className="label">Wallet</label>
          <select
            className="input"
            aria-label="Wallet"
            value={accountId}
            onChange={(e) => setAccountId(e.target.value)}
            required={!legacy}
          >
            {legacy && <option value="">No wallet</option>}
            {unavailable && <option value={accountId} disabled>Wallet unavailable</option>}
            {phpWallets.map((w) => (
              <option key={w.id} value={w.id}>{w.name}</option>
            ))}
          </select>
        </div>
      )}
      {walletError && <p role="alert" className="text-sm text-expense">{walletError}</p>}

      <div className="flex gap-2 justify-end">
        <button type="button" disabled={saving} onClick={onCancel} className="btn-ghost">
          <X className="w-4 h-4" /> Cancel
        </button>
        <button type="submit" disabled={saving || !walletsReady || !!walletError || initial?.is_settled} className="btn-primary">
          <Check className="w-4 h-4" /> {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </form>
  )
}

export default function Loans() {
  const { user } = useAuth()
  const { confirm, notify } = useConfirm()
  const [loans, setLoans] = useState([])
  const [loading, setLoading] = useState(true)
  const [wallets, setWallets] = useState([])
  const [walletsReady, setWalletsReady] = useState(false)
  const [settleLoanId, setSettleLoanId] = useState(null)
  const [settleAccountId, setSettleAccountId] = useState('')
  const [showAdd, setShowAdd] = useState(false)
  const [editingId, setEditingId] = useState(null)
  const [showSettled, setShowSettled] = useState(false)
  const [pushStatus, setPushStatus] = useState({ supported: false, subscribed: false })
  const [pushLoading, setPushLoading] = useState(false)
  const [pushMsg, setPushMsg] = useState('')

  const refresh = useRefresh()
  const [readError, setReadError] = useState('')
  const revision = useRef(0)
  const loadLoans = useCallback(async () => {
    const current = ++revision.current
    setWalletsReady(false)
    try {
      const [data, accounts] = await Promise.all([
        fetchAll(() => supabase.from('loans').select('*', { count: 'exact' })
          .eq('user_id', user.id).order('date_lent', { ascending: false })),
        fetchWallets(user.id, { includeInactive: true })
      ])
      if (current !== revision.current) return
      setLoans(data)
      setWallets(accounts)
      setWalletsReady(true)
      setReadError('')
      markSynced()
    } catch {
      if (current !== revision.current) return
      setReadError('Could not sync loans and wallets. Check your connection and retry.')
    } finally {
      if (current === revision.current) setLoading(false)
    }
  }, [user.id])

  const checkPushStatus = useCallback(async () => {
    const status = await getSubscriptionStatus(user.id)
    setPushStatus(status)
  }, [user.id])

  useEffect(() => {
    loadLoans()
    checkPushStatus()
    return () => { revision.current++ }
  }, [loadLoans, checkPushStatus, refresh])

  const phpWallets = wallets.filter((w) => w.is_active && w.currency === 'PHP')
  const repayWallets = phpWallets.filter(w => !w.opening_date || w.opening_date <= todayISO())
  const canRepay = repayWallets.some(w => w.id === settleAccountId)
  const walletName = (id) => (id ? wallets.find((w) => w.id === id)?.name || '' : '')

  const [writing, setWriting] = useState(false)
  const ready = walletsReady && !writing

  const saveLoan = async (fields, original, draftIds) => {
    if (!ready) return
    setWriting(true)
    try {
      await writeLoan(user.id, original, fields, draftIds)
      if (!original) setShowAdd(false)
      else if (fields) setEditingId(null)
    } catch (error) {
      await notify({ title: 'Check loan changes', message: error.message, tone: 'danger' })
    } finally {
      await loadLoans()
      setWriting(false)
    }
  }

  const deleteLoan = async (loan) => {
    const current = revision.current
    const ok = await confirm({
      title: 'Delete loan?',
      message: `This will permanently remove the loan record for ${loan.borrower}${loan.deduct ? ' and its linked transactions' : ''}.`,
      confirmText: 'Delete',
      tone: 'danger',
    })
    if (ok && current === revision.current) await saveLoan(null, loan)
  }

  const changeSettlement = async (loan, paid, accountId = null) => {
    if (!ready) return
    if (paid) {
      const current = revision.current
      const ok = await confirm({
        title: 'Mark as paid?',
        message: `Mark the loan to ${loan.borrower} as settled (paid back)?${loan.deduct ? ' The amount will be added back to your money.' : ''}`,
        confirmText: 'Mark paid',
      })
      if (!ok || current !== revision.current) return
    }
    setWriting(true)
    try {
      await checkLoan(user.id, loan)
      const { error } = await supabase.rpc('set_loan_settlement', {
        p_user_id: user.id, p_loan_id: loan.id, p_settled: paid,
        p_date: paid ? todayISO() : null, p_account_id: accountId || null
      })
      if (error) throw error
      setSettleLoanId(null)
    } catch (error) {
      await notify({ title: 'Check loan status', message: error.message, tone: 'danger' })
    } finally {
      await loadLoans()
      setWriting(false)
    }
  }

  const askSettle = (loan) => {
    if (!ready) return
    if (!loan.deduct || (!wallets.length && !loan.account_id)) {
      changeSettlement(loan, true)
      return
    }
    if (!repayWallets.length) {
      notify({ title: 'Check repayment wallet', message: 'Choose an active PHP wallet open today to receive this repayment.' })
      return
    }
    setSettleAccountId(defaultRepayWalletId(repayWallets, loan))
    setSettleLoanId(loan.id)
  }

  const handlePushToggle = async () => {
    setPushLoading(true)
    setPushMsg('')
    try {
      if (pushStatus.subscribed) {
        await disablePush(user.id)
        setPushMsg('Notifications disabled.')
      } else {
        await enablePush(user.id)
        setPushMsg('Notifications enabled! You\'ll be reminded about outstanding loans.')
      }
      await checkPushStatus()
    } catch (err) {
      setPushMsg(err.message)
    }
    setPushLoading(false)
  }

  const activeLoans = loans.filter((l) => !l.is_settled)
  const settledLoans = loans.filter((l) => l.is_settled)
  const totalLent = activeLoans.reduce((s, l) => s + Number(l.amount), 0)

  const dueTodayLoans = activeLoans.filter((l) => {
    const days = daysSince(l.date_lent)
    return days > 0 && days % l.remind_every_days === 0
  })

  return (
    <div className="space-y-6 max-w-2xl">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Loans</h1>
          <p className="text-sm text-slate-500">Track money you've lent out and get periodic reminders</p>
        </div>
        <button disabled={writing} onClick={() => { setShowAdd(true); setEditingId(null); setSettleLoanId(null) }} className="btn-primary flex-shrink-0 whitespace-nowrap">
          <Plus className="w-4 h-4" /> Add loan
        </button>
      </div>

      {readError && <div role="alert" className="text-expense">{readError} <button className="underline" onClick={loadLoans}>Retry</button></div>}
      {/* Summary */}
      {activeLoans.length > 0 && (
        <div className="card flex items-center gap-4">
          <div className="p-2.5 rounded-xl bg-amber-500/10 text-amber-500">
            <HandCoins className="w-5 h-5" />
          </div>
          <div>
            <div className="text-xs text-slate-500 uppercase tracking-wide font-semibold">Total outstanding</div>
            <div className="text-xl font-bold text-amber-500">{formatPeso(totalLent)}</div>
          </div>
          <div className="ml-auto text-xs text-slate-400">{activeLoans.length} active loan{activeLoans.length > 1 ? 's' : ''}</div>
        </div>
      )}

      {/* Push notification toggle */}
      <div className="card flex items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          {pushStatus.subscribed
            ? <BellRing className="w-5 h-5 text-emerald-500" />
            : <BellOff className="w-5 h-5 text-slate-400" />}
          <div>
            <div className="text-sm font-medium">
              {pushStatus.subscribed ? 'Notifications on' : 'Notifications off'}
            </div>
            <div className="text-xs text-slate-500">
              {!pushStatus.supported
                ? 'Not supported in this browser'
                : pushStatus.subscribed
                  ? 'You\'ll receive periodic loan reminders'
                  : 'Enable to get reminders for outstanding loans'}
            </div>
            {pushMsg && <div className="text-xs mt-1 text-emerald-600 dark:text-emerald-400">{pushMsg}</div>}
          </div>
        </div>
        {pushStatus.supported && (
          <button
            onClick={handlePushToggle}
            disabled={pushLoading}
            className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none ${
              pushStatus.subscribed ? 'bg-emerald-500' : 'bg-slate-300 dark:bg-slate-700'
            }`}
            aria-label="Toggle notifications"
          >
            <span className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${
              pushStatus.subscribed ? 'translate-x-6' : 'translate-x-1'
            }`} />
          </button>
        )}
      </div>

      {/* Reminder due alert */}
      {dueTodayLoans.length > 0 && (
        <div className="card border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 space-y-2">
          <div className="flex items-center gap-2 text-amber-700 dark:text-amber-400 font-medium text-sm">
            <BellRing className="w-4 h-4" />
            {dueTodayLoans.length} loan reminder{dueTodayLoans.length > 1 ? 's' : ''} due today
          </div>
          {dueTodayLoans.map((l) => (
            <div key={l.id} className="flex justify-between text-sm">
              <span className="text-slate-700 dark:text-slate-300">{l.borrower}</span>
              <span className="text-amber-600 dark:text-amber-400 font-medium">{formatPeso(l.amount)}</span>
            </div>
          ))}
        </div>
      )}

      {/* Add form */}
      {showAdd && (
        <div className="card space-y-4">
          <h2 className="font-semibold text-sm flex items-center gap-2">
            <Plus className="w-4 h-4 text-slate-400" /> New loan
          </h2>
          <LoanForm
            phpWallets={phpWallets}
            allWallets={wallets}
            walletsReady={ready}
            onSave={saveLoan}
            onCancel={() => setShowAdd(false)}
          />
        </div>
      )}

      {/* Active loans */}
      {loading ? (
        <div className="text-sm text-slate-400 text-center py-8">Loading…</div>
      ) : !readError && activeLoans.length === 0 && !showAdd ? (
        <div className="card text-center py-10 space-y-2">
          <CalendarDays className="w-8 h-8 text-slate-300 mx-auto" />
          <p className="text-slate-500 text-sm">No active loans. Add one to start tracking.</p>
        </div>
      ) : (
        <div className="space-y-2">
          {activeLoans.map((loan) => (
            <div key={loan.id} className="card p-4 space-y-3">
              {editingId === loan.id ? (
                <>
                  <p className="text-xs font-medium text-slate-400 uppercase tracking-wide">Editing</p>
                  <LoanForm
                    initial={loan}
                    phpWallets={phpWallets}
                    allWallets={wallets}
                    walletsReady={ready}
                    onSave={saveLoan}
                    onCancel={() => setEditingId(null)}
                  />
                </>
              ) : (
                <>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-medium text-sm">{loan.borrower}</span>
                      <LoanStatusBadge dateLent={loan.date_lent} remindEveryDays={loan.remind_every_days} />
                      {loan.deduct && (
                        <span className="pill bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400 text-[10px]" title="Deducted from your money">
                          From wallet
                        </span>
                      )}
                      {walletName(loan.account_id) && (
                        <span className="pill bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400 text-[10px]">
                          {walletName(loan.account_id)}
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-slate-500 flex flex-wrap gap-x-3 gap-y-0.5">
                      <span className="font-semibold text-amber-500">{formatPeso(loan.amount)}</span>
                      <span>Lent {new Date(loan.date_lent + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}</span>
                      <span>Remind every {loan.remind_every_days}d</span>
                    </div>
                    {loan.notes && <div className="text-xs text-slate-400">{loan.notes}</div>}
                  </div>
                  <div className="flex items-center gap-1 flex-shrink-0">
                    <button
                      onClick={() => askSettle(loan)}
                      disabled={!ready}
                      className="icon-btn text-slate-400 hover:text-emerald-500 hover:bg-emerald-500/10"
                      aria-label="Mark settled"
                      title="Mark as settled (paid back)"
                    >
                      <Check className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => { setEditingId(loan.id); setShowAdd(false); setSettleLoanId(null) }}
                      disabled={!ready}
                      className="icon-btn text-slate-400 hover:text-slate-600 hover:bg-slate-100 dark:hover:bg-slate-800"
                      aria-label="Edit"
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => deleteLoan(loan)}
                      disabled={!ready}
                      className="icon-btn text-slate-400 hover:text-expense hover:bg-expense/10"
                      aria-label="Delete"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
                {settleLoanId === loan.id && (
                  <div className="flex flex-wrap items-end gap-2 pt-1">
                    <div className="flex-1 min-w-[12rem]">
                      <label className="label">Repaid into</label>
                      <select
                        className="input"
                        aria-label="Repaid into"
                        value={settleAccountId}
                        onChange={(e) => setSettleAccountId(e.target.value)}
                      >
                        {!canRepay && <option value={settleAccountId} disabled>Choose an available wallet</option>}
                        {repayWallets.map((w) => (
                          <option key={w.id} value={w.id}>{w.name}</option>
                        ))}
                      </select>
                    </div>
                    <button type="button" onClick={() => setSettleLoanId(null)} className="btn-ghost">Cancel</button>
                    <button type="button" disabled={!ready || !canRepay} onClick={() => changeSettlement(loan, true, settleAccountId)} className="btn-primary">Mark paid</button>
                  </div>
                )}
                </>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Settled loans */}
      {settledLoans.length > 0 && (
        <div>
          <button
            onClick={() => setShowSettled((v) => !v)}
            className="flex items-center gap-1.5 text-xs text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 mb-2"
          >
            {showSettled ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            {settledLoans.length} settled loan{settledLoans.length > 1 ? 's' : ''}
          </button>
          {showSettled && (
            <div className="space-y-2 opacity-60">
              {settledLoans.map((loan) => (
                <div key={loan.id} className="card p-4 flex items-center justify-between gap-3">
                  <div>
                    <span className="text-sm font-medium line-through text-slate-400">{loan.borrower}</span>
                    <div className="text-xs text-slate-400">
                      {formatPeso(loan.amount)}
                      {walletName(loan.account_id) ? ` · ${walletName(loan.account_id)}` : ''}
                      {walletName(loan.repay_account_id) && walletName(loan.repay_account_id) !== walletName(loan.account_id)
                        ? ` → ${walletName(loan.repay_account_id)}`
                        : ''}
                      {loan.settled_at && ` · Settled ${new Date(loan.settled_at + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`}
                    </div>
                  </div>
                  <div className="flex gap-1">
                    <button
                      onClick={() => changeSettlement(loan, false)}
                      disabled={!ready}
                      className="icon-btn text-slate-400 hover:text-amber-500 hover:bg-amber-50 dark:hover:bg-amber-900/20"
                      aria-label="Mark unsettled"
                      title="Mark as unsettled"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => deleteLoan(loan)}
                      disabled={!ready}
                      className="icon-btn text-slate-400 hover:text-expense hover:bg-expense/10"
                      aria-label="Delete"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
