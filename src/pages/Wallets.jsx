import { isHubTransfer, paycheckWallets, wiseRate } from '../../supabase/functions/_shared/paycheck.ts'
import { useLedger } from '../lib/useLedger'
import { BufferWarning } from '../components/MariSavings'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowLeftRight, Check, Pencil, Plus, Scale, Wallet, X } from 'lucide-react'
import { supabase } from '../lib/supabase'
import { newTransactionId } from '../lib/addTransaction.js'
import { fetchAll } from '../lib/fetchAll.js'
import { markSynced, useRefresh } from '../lib/useRefresh.js'
import { useAuth } from '../contexts/AuthContext.jsx'
import { useCategories } from '../contexts/CategoriesContext.jsx'
import { useConfirm } from '../contexts/ConfirmContext.jsx'
import MonthSelector from '../components/MonthSelector.jsx'
import { monthRange, todayISO } from '../lib/utils.js'
import {
  FX_FEE_CATEGORY,
  FX_GAIN_CATEGORY,
  fetchRates,
  fetchWallets,
  formatMoney,
  dealRate,
  round2,
  saveRate,
  storedRate,
  transferGapPhp,
  walletPhp,
  walletTotals
} from '../lib/ledger.js'

const PRESET_CURRENCIES = ['PHP', 'USD']

function formatRate(rate) {
  const n = Number(rate)
  if (!Number.isFinite(n)) return ''
  return n.toLocaleString('en-PH', { maximumFractionDigits: 6 })
}

function shortDate(iso) {
  if (!iso) return ''
  return new Date(iso + 'T00:00:00').toLocaleDateString('en-US', {
    month: 'short', day: 'numeric', year: 'numeric'
  })
}

function friendlyWalletError(error) {
  const msg = error?.message || 'Something went wrong.'
  if (error?.code === '23505' || /accounts_user_name_key/i.test(msg)) {
    return 'You already have a wallet with that name.'
  }
  if (/currency/i.test(msg)) return 'Use a 3-letter currency code, like PHP or USD.'
  return msg
}

// Book rate for money leaving: average in-rate, else latest, else opening. PHP is 1.
function bookRateOf(wallet, rates) {
  if (!wallet) return { rate: null, source: 'missing' }
  if (wallet.currency === 'PHP') return { rate: 1, source: 'php' }
  if (wallet.avg_in_rate != null && Number(wallet.avg_in_rate) > 0) {
    return { rate: Number(wallet.avg_in_rate), source: 'average' }
  }
  const latest = rates[wallet.currency]?.rate
  if (latest != null && Number(latest) > 0) return { rate: Number(latest), source: 'latest' }
  if (wallet.opening_rate != null && Number(wallet.opening_rate) > 0) {
    return { rate: Number(wallet.opening_rate), source: 'opening' }
  }
  return { rate: null, source: 'missing' }
}

// What arriving foreign money is worth: latest, else that wallet's average, else opening.
function toRateOf(wallet, rates) {
  if (!wallet) return { rate: null, source: 'missing' }
  if (wallet.currency === 'PHP') return { rate: 1, source: 'php' }
  const latest = rates[wallet.currency]?.rate
  if (latest != null && Number(latest) > 0) return { rate: Number(latest), source: 'latest' }
  if (wallet.avg_in_rate != null && Number(wallet.avg_in_rate) > 0) {
    return { rate: Number(wallet.avg_in_rate), source: 'average' }
  }
  if (wallet.opening_rate != null && Number(wallet.opening_rate) > 0) {
    return { rate: Number(wallet.opening_rate), source: 'opening' }
  }
  return { rate: null, source: 'missing' }
}

function rateSourceLabel(source) {
  if (source === 'average') return 'average rate money came in at'
  if (source === 'latest') return 'latest rate'
  if (source === 'opening') return 'opening rate'
  if (source === 'typed') return 'rate you entered'
  if (source === 'saved') return 'saved with this transfer'
  if (source === 'deal') return 'from the amounts entered'
  return ''
}

// Prices a transfer the way it will be saved. Same-currency gaps use the from wallet's book rate.
function priceTransfer({ fromW, toW, sent, received, fee, rates, typedFrom, typedTo, initial }) {
  const sentN = round2(sent)
  const recvN = round2(received)
  const feeN = round2(Number(fee) || 0)
  const same = fromW.currency === toW.currency
  const sameWallets = initial?.from_account_id === fromW.id && initial?.to_account_id === toW.id
  const sameMoney = sameWallets && sentN === Number(initial.from_amount)
    && recvN === Number(initial.to_amount) && feeN === Number(initial.fee_amount)
  if (sameMoney) {
    // Old transfers can predate book_rate/to_rate. Keep their original gap.
    const gap = round2(Number(initial.gapTx?.expense || 0) - Number(initial.gapTx?.income || 0))
    return {
      sentN, recvN, feeN, same, sameMoney, gap,
      book: initial.book_rate ?? null, toRate: initial.to_rate ?? null,
      bookSource: 'saved', toSource: 'saved'
    }
  }
  const bookInfo = sameWallets && initial.book_rate != null
    ? { rate: Number(initial.book_rate), source: 'saved' }
    : bookRateOf(fromW, rates)
  const executed = wiseRate(fromW, toW, sentN, recvN, feeN)
  let book = executed ?? bookInfo.rate
  let bookSource = executed ? 'deal' : bookInfo.source
  const needsFromRate = fromW.currency !== 'PHP' && book == null
  if (needsFromRate && Number(typedFrom) > 0) {
    book = Number(typedFrom)
    bookSource = 'typed'
  }

  let toRate = null
  let toSource = 'missing'
  const toInfo = sameWallets && initial.to_rate != null
    ? { rate: Number(initial.to_rate), source: 'saved' }
    : toRateOf(toW, rates)
  const needsToRate = !same && fromW.currency !== 'PHP' && toW.currency !== 'PHP' && toInfo.rate == null
  if (toW.currency === 'PHP') {
    toRate = 1
    toSource = 'php'
  } else if (same) {
    toRate = book
    toSource = bookSource
  } else if (toInfo.rate != null) {
    toRate = toInfo.rate
    toSource = toInfo.source
  } else if (fromW.currency === 'PHP' && recvN > 0 && sentN > 0) {
    toRate = dealRate(fromW.currency, toW.currency, sentN, recvN, feeN)?.rate ?? null
    toSource = 'deal'
  } else if (Number(typedTo) > 0) {
    toRate = Number(typedTo)
    toSource = 'typed'
  }

  let gap = null
  if (book != null && toRate != null && sentN > 0 && recvN > 0) {
    gap = transferGapPhp({
      fromAmount: sentN,
      toAmount: recvN,
      fromCur: fromW.currency,
      toCur: toW.currency,
      bookRate: book,
      toRate
    })
  }

  return { sentN, recvN, feeN, same, sameMoney, book, bookSource, toRate, toSource, needsFromRate, needsToRate, gap }
}

function effectiveLabel(fromW, toW, sentN, recvN, feeN) {
  if (!fromW || !toW || fromW.currency === toW.currency) return null
  const deal = dealRate(fromW.currency, toW.currency, sentN, recvN, feeN)
  if (deal) return `1 ${deal.currency} = ₱${formatRate(deal.rate)}`
  const base = round2(sentN - feeN)
  if (!(base > 0) || !(recvN > 0)) return null
  return `1 ${fromW.currency} = ${formatRate(recvN / base)} ${toW.currency}`
}

async function countWalletActivity(userId, walletId) {
  const filters = [
    supabase.from('wallet_checks').select('id', { count: 'exact', head: true }).eq('user_id', userId).eq('account_id', walletId),
    supabase.from('transactions').select('id', { count: 'exact', head: true }).eq('user_id', userId).eq('account_id', walletId),
    supabase.from('transactions').select('id', { count: 'exact', head: true }).eq('user_id', userId).eq('from_account_id', walletId),
    supabase.from('transfers').select('id', { count: 'exact', head: true }).eq('user_id', userId).eq('from_account_id', walletId),
    supabase.from('transfers').select('id', { count: 'exact', head: true }).eq('user_id', userId).eq('to_account_id', walletId)
  ]
  const results = await Promise.all(filters)
  const failed = results.find((row) => row.error)
  if (failed) return { error: failed.error, count: null }
  return { error: null, count: results.reduce((sum, row) => sum + (row.count || 0), 0) }
}

// The transfer, its optional gap and any rate update commit together.
async function saveTransferRecord(userId, id, input, existing) {
  const { fromW, toW, sentN, recvN, feeN, sameMoney, date, gap } = input
  let gapRow = null
  if (sameMoney) {
    if (existing.fee_tx_id && !existing.gapTx) {
      throw new Error('Reload the transfer to check its linked entry.')
    }
    if (existing.gapTx) gapRow = { ...existing.gapTx, date }
  } else if (Math.abs(gap) >= 0.01) {
    const loss = gap > 0
    gapRow = {
      id: existing?.fee_tx_id || newTransactionId(),
      date,
      category: loss ? FX_FEE_CATEGORY : FX_GAIN_CATEGORY,
      income: loss ? 0 : -gap,
      expense: loss ? gap : 0,
      notes: `FX gap: ${fromW.name} → ${toW.name}`,
      account_id: null,
      currency: 'PHP',
      original_amount: Math.abs(gap),
      fx_rate: 1
    }
  }
  const deal = !sameMoney && dealRate(fromW.currency, toW.currency, sentN, recvN, feeN)
  const { error } = await supabase.rpc('write_ledger_entries', {
    p_user_id: userId,
    p_transfer: {
      id, date, from_account_id: fromW.id, to_account_id: toW.id,
      from_currency: fromW.currency, to_currency: toW.currency,
      from_amount: sentN, to_amount: recvN, fee_amount: feeN, fee_tx_id: gapRow?.id || null,
      book_rate: input.book, to_rate: input.toRate, plan_action: input.planAction, notes: input.notes
    },
    p_entries: gapRow ? [gapRow] : [],
    p_rates: deal ? { [deal.currency]: { rate: deal.rate, date } } : {},
    p_previous: existing
  })
  if (error) throw error
}

function Modal({ title, onClose, children }) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 overflow-y-auto p-4"
      onClick={onClose}
    >
      <div
        className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl w-full max-w-lg my-4"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="wallet-modal-title"
      >
        <div className="flex items-center justify-between gap-3 p-4 border-b border-slate-200 dark:border-slate-800">
          <h2 id="wallet-modal-title" className="font-semibold text-slate-900 dark:text-white">{title}</h2>
          <button type="button" onClick={onClose} className="btn-ghost !p-2" aria-label="Close">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="p-4">{children}</div>
      </div>
    </div>
  )
}

function WalletForm({ userId, initial, onSave, onToggleActive, onCancel }) {
  const [name, setName] = useState(initial?.name || '')
  const [choice, setChoice] = useState(
    initial && !PRESET_CURRENCIES.includes(initial.currency) ? 'OTHER' : (initial?.currency || 'PHP')
  )
  const [otherCode, setOtherCode] = useState(
    initial && !PRESET_CURRENCIES.includes(initial.currency) ? initial.currency : ''
  )
  const [kind, setKind] = useState(initial?.kind || 'spending')
  const [openingBalance, setOpeningBalance] = useState(
    initial ? String(Number(initial.opening_balance) || 0) : ''
  )
  const [openingDate, setOpeningDate] = useState(initial?.opening_date || todayISO())
  const [openingRate, setOpeningRate] = useState(
    initial?.opening_rate != null ? String(Number(initial.opening_rate)) : ''
  )
  const [currencyState, setCurrencyState] = useState(initial ? 'checking' : 'open')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const currency = (choice === 'OTHER' ? otherCode : choice).toUpperCase()
  const currencyLocked = !!initial && currencyState !== 'open'

  useEffect(() => {
    if (!initial?.id) return undefined
    let cancelled = false
    setCurrencyState('checking')
    countWalletActivity(userId, initial.id).then((result) => {
      if (cancelled) return
      if (result.error || result.count > 0) setCurrencyState(result.error ? 'unknown' : 'locked')
      else setCurrencyState('open')
    })
    return () => { cancelled = true }
  }, [initial?.id, userId])

  const handleSubmit = async (e) => {
    e.preventDefault()
    setError('')
    const trimmed = name.trim()
    if (!trimmed) { setError('Name is required.'); return }
    if (!/^[A-Z]{3}$/.test(currency)) {
      setError('Use a 3-letter currency code, like PHP or USD.')
      return
    }
    if (currency !== 'PHP' && !(Number(openingRate) > 0)) {
      setError(`Enter the opening rate in PHP for 1 ${currency}.`)
      return
    }
    setSaving(true)
    const fields = {
      name: trimmed,
      kind,
      opening_balance: round2(openingBalance),
      opening_date: openingDate,
      opening_rate: currency === 'PHP' ? null : Number(openingRate)
    }
    if (!currencyLocked) fields.currency = currency
    const saveError = await onSave(fields)
    setSaving(false)
    if (saveError) setError(friendlyWalletError(saveError))
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-3">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div className="sm:col-span-2">
          <label className="label">Name *</label>
          <input
            type="text"
            required
            maxLength={40}
            className="input"
            placeholder="e.g. Cash, BDO, Dollars"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <div>
          <label className="label">Currency *</label>
          <select
            className="input"
            value={choice}
            disabled={currencyLocked}
            onChange={(e) => setChoice(e.target.value)}
          >
            <option value="PHP">PHP</option>
            <option value="USD">USD</option>
            <option value="OTHER">Other…</option>
          </select>
        </div>
        {choice === 'OTHER' && (
          <div>
            <label className="label">Currency code *</label>
            <input
              type="text"
              required
              maxLength={3}
              className="input uppercase"
              placeholder="EUR"
              disabled={currencyLocked}
              value={otherCode}
              onChange={(e) => setOtherCode(e.target.value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3))}
            />
          </div>
        )}
        <div>
          <label className="label">Kind</label>
          <select className="input" value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="spending">Spending</option>
            <option value="savings">Savings</option>
          </select>
        </div>
        <div>
          <label className="label">Opening balance *</label>
          <input
            type="number"
            required
            step="0.01"
            className="input"
            placeholder="0.00"
            value={openingBalance}
            onChange={(e) => setOpeningBalance(e.target.value)}
          />
        </div>
        <div>
          <label className="label">Opening date</label>
          <input
            type="date"
            required
            className="input"
            value={openingDate}
            onChange={(e) => setOpeningDate(e.target.value)}
          />
        </div>
        {currency !== 'PHP' && /^[A-Z]{3}$/.test(currency) && (
          <div className="sm:col-span-2">
            <label className="label">Opening rate (PHP per 1 {currency}) *</label>
            <input
              type="number"
              required
              min="0"
              step="any"
              className="input"
              placeholder="0.00"
              value={openingRate}
              onChange={(e) => setOpeningRate(e.target.value)}
            />
          </div>
        )}
      </div>

      <p className="text-xs text-slate-500">
        Balance = opening balance + entries and transfers from the opening date on.
      </p>
      {currencyState === 'locked' && (
        <p className="text-xs text-slate-500">
          Currency is fixed after the first entry, transfer or balance check.
        </p>
      )}
      {currencyState === 'unknown' && (
        <p className="text-xs text-amber-600 dark:text-amber-400">
          Currency stays locked because the check for entries and transfers failed.
        </p>
      )}
      {error && <p className="text-sm text-expense">{error}</p>}

      <div className="flex flex-wrap items-center justify-between gap-2">
        {initial ? (
          <button type="button" onClick={onToggleActive} disabled={saving} className="btn-ghost">
            {initial.is_active ? 'Deactivate' : 'Reactivate'}
          </button>
        ) : <span />}
        <div className="flex gap-2 ml-auto">
          <button type="button" onClick={onCancel} className="btn-ghost">
            <X className="w-4 h-4" /> Cancel
          </button>
          <button type="submit" disabled={saving || currencyState === 'checking'} className="btn-primary">
            <Check className="w-4 h-4" /> {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </form>
  )
}

function MariTransferPreview({userId, wallet, date, amount}) {
  const {mari,today,error,loading,refreshing} = useLedger(userId)
  if (loading || refreshing) return <p className="col-span-full text-xs">Checking MariBank savings…</p>
  if (error || !mari) return <p className="col-span-full text-xs">Could not verify the MariBank buffer.</p>
  return <BufferWarning mari={mari} today={today} date={date} wallet={wallet} amount={amount}/>
}

function TransferForm({ userId, wallets, rates, initial, onSaved, onCancel, loading, loadError }) {
  const active = wallets.filter((w) => w.is_active)
  // A retry of an uncertain write reuses the same primary key.
  const [transferId] = useState(() => initial?.id || newTransactionId())
  const [action, setAction] = useState(initial?.plan_action || '')
  const roles = paycheckWallets(active)
  const [fromId, setFromId] = useState(initial?.from_account_id || roles?.hub.id || active[0]?.id || '')
  const [toId, setToId] = useState(() => {
    if (initial?.to_account_id) return initial.to_account_id
    if (roles) return roles.maya.id
    const first = active[0]?.id
    return active.find((w) => w.id !== first)?.id || ''
  })
  const [sent, setSent] = useState(initial ? String(Number(initial.from_amount)) : '')
  const [received, setReceived] = useState(initial ? String(Number(initial.to_amount)) : '')
  const [fee, setFee] = useState(initial ? String(Number(initial.fee_amount) || 0) : '0')
  const [date, setDate] = useState(initial?.date || todayISO())
  const [notes, setNotes] = useState(initial?.notes || '')
  const [typedFrom, setTypedFrom] = useState('')
  const [typedTo, setTypedTo] = useState('')
  const [receivedTouched, setReceivedTouched] = useState(!!initial)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const fromW = wallets.find((w) => w.id === fromId) || null
  const toW = wallets.find((w) => w.id === toId) || null
  const sameCurrency = !!(fromW && toW && fromW.currency === toW.currency)
  const hubTransfer = roles && isHubTransfer(fromW, toW)
  const eligibleAction = !hubTransfer && sameCurrency && fromW.currency === 'PHP' && fromW.kind !== toW.kind
    ? (toW.kind === 'savings' ? 'save' : 'release') : null
  const previousAction = initial?.from_account_id === fromId && initial?.to_account_id === toId
    ? initial?.plan_action : null
  const planAction = action || null
  const earliest = [fromW?.opening_date, toW?.opening_date].filter(Boolean).sort().at(-1)
  const wasSame = useRef(sameCurrency)

  useEffect(() => {
    if (!receivedTouched && wasSame.current && !sameCurrency) setReceived('')
    wasSame.current = sameCurrency
  }, [sameCurrency, receivedTouched])

  useEffect(() => {
    if (receivedTouched || !sameCurrency) return
    const next = round2((Number(sent) || 0) - (Number(fee) || 0))
    setReceived(next > 0 ? String(next) : '')
  }, [sent, fee, sameCurrency, receivedTouched, fromId, toId])

  const priced = fromW && toW
    ? priceTransfer({ fromW, toW, sent, received, fee, rates, typedFrom, typedTo, initial })
    : null
  const effectText = priced ? effectiveLabel(fromW, toW, priced.sentN, priced.recvN, priced.feeN) : null

  const choices = (selectedId, otherId) => {
    const list = active.filter((w) => w.id !== otherId)
    if (selectedId && !list.some((w) => w.id === selectedId)) {
      const current = wallets.find((w) => w.id === selectedId)
      if (current) list.push(current)
    }
    return list
  }

  const walletAllowed = (id, originalId) => {
    const wallet = wallets.find((w) => w.id === id)
    if (!wallet) return false
    return wallet.is_active || id === originalId
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (saving || loading || loadError) return
    setError('')
    if (!fromW || !toW) { setError('Pick both wallets.'); return }
    if (fromW.id === toW.id) { setError('Pick two different wallets.'); return }
    if (date < earliest) { setError(`Both wallets must be open. Choose ${shortDate(earliest)} or later.`); return }
    if (!walletAllowed(fromW.id, initial?.from_account_id) || !walletAllowed(toW.id, initial?.to_account_id)) {
      setError('Both wallets have to be active.')
      return
    }
    if (!(priced.sentN > 0)) { setError('Amount sent must be more than zero.'); return }
    if (!(priced.recvN > 0)) { setError('Amount received must be more than zero.'); return }
    if (priced.feeN < 0) { setError("Fee can't be negative."); return }
    if (priced.feeN >= priced.sentN) { setError('Fee must be less than the amount sent.'); return }
    if (planAction && planAction !== eligibleAction &&
        !(planAction === previousAction && priced.sameMoney && date === initial.date)) {
      setError('The wallet kinds changed. Review the monthly plan before saving.')
      return
    }
    if (priced.needsFromRate && !(priced.book > 0)) {
      setError(`Enter what 1 ${fromW.currency} was worth in PHP.`)
      return
    }
    if (priced.needsToRate && !(priced.toRate > 0)) {
      setError(`Enter what 1 ${toW.currency} is worth in PHP.`)
      return
    }
    if (priced.gap == null) { setError('Enter the amounts to continue.'); return }

    setSaving(true)
    try {
      await saveTransferRecord(userId, transferId, {
        ...priced, fromW, toW, date, planAction, notes: notes.trim() || null
      }, initial || null)
    } catch (err) {
      setSaving(false)
      setError(err.code === '23505'
        ? 'This transfer may already be saved. Close and check your transfer list.'
        : err.message || 'Could not confirm the transfer. Check the list before retrying.')
      return
    }
    await onSaved(Math.abs(priced.gap) >= 0.01)
  }

  const gap = priced?.gap
  const showPreview = priced && (!priced.same || (gap != null && Math.abs(gap) >= 0.01) || priced.needsFromRate)

  return (
    <form onSubmit={handleSubmit} className="space-y-3">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <div className="flex items-baseline justify-between">
            <label htmlFor="transfer-from" className="label">From</label>
            <button
              type="button"
              aria-label="Swap wallets"
              disabled={saving || !fromW?.is_active || !toW?.is_active}
              onClick={() => {
                setFromId(toId)
                setToId(fromId)
                setAction('')
                if (!sameCurrency) {
                  setSent('')
                  setReceived('')
                  setFee('0')
                  setTypedFrom('')
                  setTypedTo('')
                  setReceivedTouched(false)
                }
              }}
              className="text-xs font-medium text-emerald-700 dark:text-emerald-400 disabled:opacity-50"
            >
              Swap
            </button>
          </div>
          <select
            id="transfer-from"
            className="input"
            required
            value={fromId}
            onChange={(e) => {
              const id = e.target.value
              setFromId(id)
              setAction('')
              if (id === toId) {
                const other = active.find((w) => w.id !== id)
                setToId(other?.id || '')
              }
            }}
          >
            <option value="" disabled>Choose</option>
            {choices(fromId, toId).map((w) => (
              <option key={w.id} value={w.id}>
                {w.name} ({w.currency}){w.is_active ? '' : ' — inactive'}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="transfer-to" className="label">To</label>
          <select
            id="transfer-to"
            className="input"
            required
            value={toId}
            onChange={(e) => { setToId(e.target.value); setAction('') }}
          >
            <option value="" disabled>Choose</option>
            {choices(toId, fromId).map((w) => (
              <option key={w.id} value={w.id}>
                {w.name} ({w.currency}){w.is_active ? '' : ' — inactive'}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="transfer-sent" className="label">Amount sent{fromW ? ` (${fromW.currency})` : ''} *</label>
          <input
            id="transfer-sent"
            type="number"
            required
            min="0"
            step="0.01"
            className="input"
            placeholder="0.00"
            value={sent}
            onChange={(e) => setSent(e.target.value)}
          />
        </div>
        <div>
          <label htmlFor="transfer-received" className="label">Amount received{toW ? ` (${toW.currency})` : ''} *</label>
          <input
            id="transfer-received"
            type="number"
            required
            min="0"
            step="0.01"
            className="input"
            placeholder="0.00"
            value={received}
            onChange={(e) => { setReceivedTouched(true); setReceived(e.target.value) }}
          />
        </div>
        <div>
          <label htmlFor="transfer-fee" className="label">Fee{fromW ? ` (${fromW.currency})` : ''}</label>
          <input
            id="transfer-fee"
            type="number"
            min="0"
            step="0.01"
            className="input"
            value={fee}
            onChange={(e) => setFee(e.target.value)}
          />
        </div>
        <div>
          <label htmlFor="transfer-date" className="label">Date</label>
          <input id="transfer-date" type="date" required min={earliest} className="input" value={date} onChange={(e) => setDate(e.target.value)} />
        </div>
        {!initial && roles && fromId===roles.hub.id && <MariTransferPreview userId={userId}
          wallet={fromId} amount={sent} date={date}/>}
        {hubTransfer && !planAction && (
          <p className="sm:col-span-2 text-sm text-slate-500">
            {fromW.id === roles.hub.id ? 'MariBank top-up. Leave the fee at zero for a free transfer.' : 'Funds move into your buffer savings at MariBank.'}
            {' '}Only the fee counts as an expense. No new income.
          </p>
        )}
        {priced && (eligibleAction || previousAction || planAction) && (
          <div className="sm:col-span-2">
            <label htmlFor="transfer-plan" className="label">Monthly plan</label>
            <select id="transfer-plan" className="input" value={planAction || ''} onChange={e => setAction(e.target.value)}>
              <option value="">Just move money</option>
              {eligibleAction && <option value={eligibleAction}>{eligibleAction === 'save' ? 'Set aside for savings' : 'Release to this month'}</option>}
              {previousAction && previousAction !== eligibleAction && <option value={previousAction}>Keep original allocation</option>}
              {planAction && planAction !== previousAction && planAction !== eligibleAction && <option value={planAction} disabled>Review allocation</option>}
            </select>
            <p aria-live="polite" className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              {!planAction ? 'Only fees or gains change this month’s remainder.'
                : planAction === 'save'
                  ? `Counts ${formatMoney(priced.recvN)} as saved. ${roles ? 'Monthly remainder' : 'Buffer'} decreases by ${formatMoney(priced.sentN)} including fees.`
                  : `Releases ${formatMoney(priced.sentN)} from savings. ${roles ? 'Monthly remainder' : 'Buffer'} increases by ${formatMoney(priced.recvN)} after fees.`}
            </p>
          </div>
        )}
        <div className="sm:col-span-2">
          <label htmlFor="transfer-notes" className="label">Notes (optional)</label>
          <input
            id="transfer-notes"
            type="text"
            maxLength={200}
            className="input"
            placeholder="What this transfer was for"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />
        </div>
      </div>

      {sameCurrency && (
        <p className="text-xs text-slate-500">
          Amount received starts as the amount sent minus the fee. You can change it.
        </p>
      )}

      {priced?.needsFromRate && (
        <div>
          <label className="label">What was 1 {fromW.currency} worth in PHP? *</label>
          <input
            type="number"
            required
            min="0"
            step="any"
            className="input"
            placeholder="0.00"
            value={typedFrom}
            onChange={(e) => setTypedFrom(e.target.value)}
          />
          <p className="text-xs text-slate-500 mt-1">This wallet has no rate yet, so the gap needs the rate it was worth.</p>
        </div>
      )}
      {priced?.needsToRate && (
        <div>
          <label className="label">What is 1 {toW.currency} worth in PHP? *</label>
          <input
            type="number"
            required
            min="0"
            step="any"
            className="input"
            placeholder="0.00"
            value={typedTo}
            onChange={(e) => setTypedTo(e.target.value)}
          />
          <p className="text-xs text-slate-500 mt-1">There's no saved rate for {toW.currency} yet.</p>
        </div>
      )}

      {showPreview && (
        <div className="rounded-lg border border-slate-200 dark:border-slate-700 p-3 space-y-1 text-sm">
          {effectText && <div>Effective rate: {effectText}</div>}
          {priced.book != null && fromW.currency !== 'PHP' && (
            <div className="text-xs text-slate-500">
              Book rate {formatRate(priced.book)} PHP per 1 {fromW.currency}
              {rateSourceLabel(priced.bookSource) ? ` (${rateSourceLabel(priced.bookSource)})` : ''}.
            </div>
          )}
          {!priced.same && toW.currency !== 'PHP' && priced.toRate != null && (
            <div className="text-xs text-slate-500">
              {toW.currency} received valued at {formatRate(priced.toRate)} PHP
              {rateSourceLabel(priced.toSource) ? ` (${rateSourceLabel(priced.toSource)})` : ''}.
            </div>
          )}
          {!priced.same && gap != null && priced.book != null && (
            <div className="text-xs text-slate-500">
              Bank fee {formatMoney(priced.feeN, fromW.currency)} · Estimated FX {gap >= round2(priced.feeN * priced.book) ? 'loss' : 'gain'} {formatMoney(Math.abs(gap - round2(priced.feeN * priced.book)))}
            </div>
          )}
          {gap == null ? (
            <div className="text-xs text-slate-500">Enter the amounts and the rate to see the gap.</div>
          ) : Math.abs(gap) < 0.01 ? (
            <div className="text-xs text-slate-500">No gap to record.</div>
          ) : gap > 0 ? (
            <div className="text-expense">Net cost {formatMoney(gap)} · Transaction Fee</div>
          ) : (
            <div className="text-income">Net gain {formatMoney(-gap)} · FX gain</div>
          )}
        </div>
      )}

      {loadError && <p role="alert" className="text-sm text-expense">Wallet data could not refresh. Reconnect before saving.</p>}
      {error && <p role="alert" className="text-sm text-expense">{error}</p>}

      <div className="flex gap-2 justify-end">
        <button type="button" onClick={onCancel} className="btn-ghost">
          <X className="w-4 h-4" /> Cancel
        </button>
        <button type="submit" disabled={saving || loading || !!loadError} className="btn-primary">
          <Check className="w-4 h-4" /> {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </form>
  )
}

function ReconcileForm({ userId, wallet, rates, onSaved, onCancel }) {
  const foreign = wallet.currency !== 'PHP'
  const latest = rates[wallet.currency]
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date())
  const [actual, setActual] = useState('')
  const [rate, setRate] = useState(latest?.rate != null ? String(Number(latest.rate)) : '')
  const [date, setDate] = useState(today)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [preview, setPreview] = useState(null)
  const [retry, setRetry] = useState(0)
  const refresh = useRefresh()
  const validDate = date && date >= wallet.opening_date && date <= today

  // POST the preview to PostgreSQL. A balance fetched for another date (or
  // before a resume) must never enable Save for the current statement.
  useEffect(() => {
    if (!validDate) return
    let cancelled = false
    const read = async () => {
      try {
        const { data, error } = await supabase.rpc('wallet_balance_at', {
          p_user_id: userId, p_account_id: wallet.id, p_date: date
        })
        if (error) throw error
        if (data == null || !Number.isFinite(Number(data))) throw new Error('Wallet balance unavailable.')
        if (!cancelled) setPreview({ date, retry, refresh, balance: Number(data) })
      } catch (err) {
        if (!cancelled) setPreview({ date, retry, refresh, error: err.message || 'Balance check failed.' })
      }
    }
    read()
    return () => { cancelled = true }
  }, [date, validDate, userId, wallet.id, retry, refresh])

  const current = validDate && preview?.date === date && preview.retry === retry && preview.refresh === refresh
    ? preview : null
  const actualN = actual === '' || Number.isNaN(Number(actual)) ? null : round2(actual)
  const diff = actualN == null || current?.balance == null ? null : round2(actualN - current.balance)
  const fx = foreign ? storedRate(rate) : 1
  const php = diff == null || (foreign && !(fx > 0)) ? null : round2(round2(Math.abs(diff)) * fx)

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (saving || diff == null) return
    setError('')
    if (foreign && diff !== 0 && !(fx > 0)) { setError(`Enter the rate in PHP for 1 ${wallet.currency}.`); return }
    setSaving(true)
    try {
      const { error } = await supabase.rpc('reconcile_wallet', {
        p_user_id: userId, p_account_id: wallet.id, p_date: date, p_actual: actualN,
        p_currency: wallet.currency, p_kind: wallet.kind,
        p_expected: current.balance, p_fx_rate: diff === 0 ? null : fx,
        p_notes: `Reconciliation: balance set to ${formatMoney(actualN, wallet.currency)}`
      })
      if (error) throw error
      await onSaved()
    } catch (err) {
      setError(err.code === 'PT409' && !err.message?.includes('wallet settings')
        ? 'The balance changed. Review the new difference before saving.'
        : err.message || 'Could not confirm the save. Check the balance before retrying.')
      setRetry(value => value + 1)
    } finally {
      setSaving(false)
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-3">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label htmlFor="statement-date" className="label">Statement date</label>
          <input id="statement-date" type="date" min={wallet.opening_date} max={today} required disabled={saving}
            className="input" value={date} onChange={(e) => { setDate(e.target.value); setError('') }} />
        </div>
        <div>
          <label htmlFor="statement-actual" className="label">Amount you have ({wallet.currency})</label>
          <input
            id="statement-actual"
            type="number"
            disabled={saving}
            required
            step="0.01"
            className="input"
            placeholder="0.00"
            value={actual}
            onChange={(e) => setActual(e.target.value)}
          />
        </div>
        {foreign && diff !== 0 && (
          <div className="sm:col-span-2">
            <label htmlFor="statement-rate" className="label">Rate (PHP per 1 {wallet.currency}) *</label>
            <input
              id="statement-rate"
              disabled={saving}
              type="number"
              required
              min="0"
              step="any"
              className="input"
              placeholder="0.00"
              value={rate}
              onChange={(e) => setRate(e.target.value)}
            />
            <p className="text-xs text-slate-500 mt-1">
              {latest?.rate != null
                ? `Prefilled with the latest rate${latest.date ? ` from ${shortDate(latest.date)}` : ''}.`
                : 'No latest rate yet. Enter what 1 ' + wallet.currency + ' is worth in PHP.'}
            </p>
          </div>
        )}
      </div>

      <div aria-live="polite" className="text-sm text-slate-500">
        {!validDate ? (
          <span>Choose a date from {shortDate(wallet.opening_date)} through today.</span>
        ) : !current ? 'Checking the balance…' : current.error ? (
          <div className="text-expense">
            {current.error}
            <button type="button" onClick={() => setRetry(value => value + 1)} className="btn-ghost">Retry</button>
          </div>
        ) : (
          <>Recorded through {shortDate(date)} · <strong className="text-slate-700 dark:text-slate-200">{formatMoney(current.balance, wallet.currency)}</strong></>
        )}
      </div>
      {diff != null && (
        <div className="rounded-lg border border-slate-200 dark:border-slate-700 p-3 text-sm">
          {diff === 0 ? (
            <span>Balances match. Save the check without creating a transaction.</span>
          ) : (
            <span>
              Difference: <span className={diff > 0 ? 'text-income font-medium' : 'text-expense font-medium'}>{formatMoney(diff, wallet.currency)}</span>
              {php != null && (
                <span className="block text-xs text-slate-500 mt-1">
                  {wallet.kind === 'savings'
                    ? `Adjusts savings by ${formatMoney(diff > 0 ? php : -php)}. Your monthly remainder stays the same.`
                    : `Your monthly remainder will ${diff > 0 ? 'increase' : 'decrease'} by ${formatMoney(php)}.`}
                </span>
              )}
            </span>
          )}
        </div>
      )}

      {error && <p role="alert" className="text-sm text-expense">{error}</p>}

      <div className="flex gap-2 justify-end">
        <button type="button" onClick={onCancel} className="btn-ghost">
          <X className="w-4 h-4" /> Cancel
        </button>
        <button type="submit" disabled={saving || diff == null} className="btn-primary">
          <Check className="w-4 h-4" /> {saving ? 'Saving…' : diff === 0 ? 'Save match' : 'Save adjustment'}
        </button>
      </div>
    </form>
  )
}

function gapEntryText(tx) {
  if (!tx) return '—'
  const income = Number(tx.income) || 0
  const expense = Number(tx.expense) || 0
  if (expense > 0) return `${formatMoney(expense)} cost`
  if (income > 0) return `${formatMoney(income)} gain`
  return '—'
}

export default function Wallets() {
  const { user } = useAuth()
  const { refresh } = useCategories()
  const { notify } = useConfirm()
  const now = new Date()
  const [year, setYear] = useState(now.getFullYear())
  const [month, setMonth] = useState(now.getMonth())
  const [wallets, setWallets] = useState([])
  const [rates, setRates] = useState({})
  const [transfers, setTransfers] = useState([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [showInactive, setShowInactive] = useState(false)
  const [walletModal, setWalletModal] = useState(null)
  const [transferModal, setTransferModal] = useState(null)
  const [reconcileWallet, setReconcileWallet] = useState(null)
  const [editingRate, setEditingRate] = useState(null)
  const [rateDraft, setRateDraft] = useState('')
  const [rateSaving, setRateSaving] = useState(false)
  const [rateError, setRateError] = useState('')

  const revision = useRefresh()
  const sequence = useRef(0)
  const refreshAll = useCallback(async () => {
    const request = ++sequence.current
    setLoading(true)
    try {
      const { start, end } = monthRange(year, month)
      const [list, rateMap, rows] = await Promise.all([
        fetchWallets(user.id, { includeInactive: true }),
        fetchRates(user.id),
        fetchAll(() => supabase.from('transfers').select('*', { count: 'exact' })
          .eq('user_id', user.id).gte('date', start).lt('date', end)
          .order('date', { ascending: false }).order('created_at', { ascending: false }))
      ])
      // Bounded ID lists keep the GET URL small even for a busy statement.
      const ids = rows.map(t => t.fee_tx_id).filter(Boolean)
      const gaps = new Map()
      for (let i = 0; i < ids.length; i += 75) {
        if (request !== sequence.current) return
        const chunk = ids.slice(i, i + 75)
        const entries = await fetchAll(() => supabase.from('transactions').select('*', { count: 'exact' })
          .eq('user_id', user.id).in('id', chunk))
        for (const entry of entries) gaps.set(entry.id, entry)
      }
      if (request !== sequence.current) return
      setWallets(list)
      setRates(rateMap || {})
      setTransfers(rows.map(row => ({ ...row, gapTx: gaps.get(row.fee_tx_id) || null })))
      setLoadError('')
      markSynced()
    } catch (err) {
      if (request !== sequence.current) return
      setLoadError(err?.message || 'Could not load balances and transfers.')
      throw err
    } finally {
      if (request === sequence.current) setLoading(false)
    }
  }, [user.id, year, month])

  useEffect(() => {
    refreshAll().catch(() => {}) // The page shows the error with a retry button.
    return () => { sequence.current++ }
  }, [refreshAll, revision])

  const active = wallets.filter((w) => w.is_active)
  const roles = paycheckWallets(active)
  const inactive = wallets.filter((w) => !w.is_active)
  const totals = walletTotals(active, rates)
  const savingsEstimate = active.some((w) => {
    if (w.kind !== 'savings') return false
    const value = walletPhp(w, rates)
    return value.estimate && value.php != null
  })
  const foreignCurrencies = [...new Set(wallets.map((w) => w.currency).filter((code) => code && code !== 'PHP'))].sort()

  const walletOf = (id) => wallets.find((w) => w.id === id)

  const saveWallet = async (fields) => {
    if (walletModal?.wallet) {
      const { error } = await supabase.from('accounts').update(fields).eq('id', walletModal.wallet.id).eq('user_id', user.id)
      if (error) return error
    } else {
      const { error } = await supabase.from('accounts').insert({ ...fields, user_id: user.id, is_active: true })
      if (error) return error
    }
    setWalletModal(null)
    try { await refreshAll() } catch (err) {
      await notify({ title: 'Saved, but the list did not refresh', message: err?.message || 'Reload the page.', tone: 'danger' })
    }
    return null
  }

  const toggleActive = async (wallet) => {
    const { error } = await supabase
      .from('accounts')
      .update({ is_active: !wallet.is_active })
      .eq('id', wallet.id)
      .eq('user_id', user.id)
    if (error) {
      await notify({ title: 'Something went wrong', message: error.message, tone: 'danger' })
      return
    }
    setWalletModal(null)
    if (!wallet.is_active) setShowInactive(true)
    try { await refreshAll() } catch (err) {
      await notify({ title: 'Updated, but the list did not refresh', message: err?.message || 'Reload the page.', tone: 'danger' })
    }
  }

  const saveManualRate = async (currency) => {
    const value = storedRate(rateDraft)
    if (!(value > 0)) { setRateError('Use a positive rate up to 1,000,000 with at most six decimals.'); return }
    setRateSaving(true)
    setRateError('')
    try {
      const result = await saveRate(user.id, currency, value, todayISO())
      if (result?.error) throw result.error
      setEditingRate(null)
      await refreshAll()
    } catch (err) {
      setRateError(err?.message || 'Could not confirm the rate. Check it before retrying.')
    } finally {
      setRateSaving(false)
    }
  }

  return (
    <div className="space-y-6 max-w-2xl">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Wallets</h1>
          <p className="text-sm text-slate-500">Check balances and move money. You can also set money aside or release savings to this month.</p>
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            className="btn-ghost flex-1 sm:flex-none"
            disabled={loading || !!loadError || active.length < 2}
            title={active.length < 2 ? 'Add two active wallets to transfer' : 'Transfer'}
            onClick={() => setTransferModal({ transfer: null })}
          >
            <ArrowLeftRight className="w-4 h-4" /> Transfer
          </button>
          <button
            type="button"
            className="btn-primary flex-1 sm:flex-none"
            onClick={() => setWalletModal({ wallet: null })}
          >
            <Plus className="w-4 h-4" /> Add wallet
          </button>
        </div>
      </div>

      {loading ? (
        <div className="text-sm text-slate-400 text-center py-8">Loading…</div>
      ) : loadError ? (
        <div role="alert" className="card border-red-200 dark:border-red-900 text-sm text-expense">
          Balances unavailable. {loadError}
          <button type="button" className="btn-ghost" onClick={() => refreshAll().catch(() => {})}>Retry</button>
        </div>
      ) : wallets.length === 0 ? (
        <div className="card text-center py-10 space-y-3">
          <Wallet className="w-8 h-8 text-slate-300 mx-auto" />
          <p className="text-slate-600 dark:text-slate-300 text-sm max-w-sm mx-auto">
            A wallet is one place your money sits: cash, a bank account, or a savings stash, in pesos or another currency.
            Its balance starts from an opening amount, then follows the entries and transfers you add from that date on.
            You can deactivate a wallet you stop using. Nothing on this page is deleted.
          </p>
          <button type="button" className="btn-primary" onClick={() => setWalletModal({ wallet: null })}>
            <Plus className="w-4 h-4" /> Add wallet
          </button>
        </div>
      ) : (
        <>
          <div className="card grid grid-cols-2 gap-4">
            <div className="min-w-0">
              <div className="text-[10px] uppercase tracking-wide text-slate-400 font-semibold">Total</div>
              <div className="text-lg sm:text-xl font-bold tabular-nums mt-1">
                {totals.estimate ? '≈ ' : ''}{formatMoney(totals.total)}
              </div>
            </div>
            <div className="min-w-0">
              <div className="text-[10px] uppercase tracking-wide text-slate-400 font-semibold">Savings</div>
              <div className="text-lg sm:text-xl font-bold tabular-nums mt-1 text-savings">
                {savingsEstimate ? '≈ ' : ''}{formatMoney(totals.savings)}
              </div>
            </div>
            {totals.missingRate && (
              <p className="col-span-2 text-xs text-amber-600 dark:text-amber-400">
                A wallet with no rate is left out of these totals.
              </p>
            )}
          </div>

          <div className="flex items-center justify-between gap-3">
            <h2 className="font-semibold text-sm">Your wallets</h2>
            <button
              type="button"
              role="switch"
              aria-checked={showInactive}
              onClick={() => setShowInactive((v) => !v)}
              className="flex items-center gap-2 text-xs text-slate-500"
            >
              Show inactive
              <span className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${showInactive ? 'bg-emerald-500' : 'bg-slate-300 dark:bg-slate-700'}`}>
                <span className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${showInactive ? 'translate-x-6' : 'translate-x-1'}`} />
              </span>
            </button>
          </div>

          {active.length === 0 ? (
            <div className="card text-center py-8 text-sm text-slate-500">No active wallets.</div>
          ) : (
            <div className="space-y-2">
              {active.map((w) => (
                <WalletCard
                  key={w.id}
                  wallet={w}
                  roleLabel={w.id === roles?.maya.id ? 'Main spending wallet' : w.id === roles?.hub.id ? 'Buffer savings' : null}
                  rates={rates}
                  onEdit={() => setWalletModal({ wallet: w })}
                  onReconcile={() => setReconcileWallet(w)}
                />
              ))}
            </div>
          )}

          {showInactive && (
            inactive.length === 0 ? (
              <p className="text-xs text-slate-400">No inactive wallets.</p>
            ) : (
              <div className="space-y-2">
                {inactive.map((w) => (
                  <WalletCard
                    key={w.id}
                    wallet={w}
                    rates={rates}
                    muted
                    onEdit={() => setWalletModal({ wallet: w })}
                    onReactivate={() => toggleActive(w)}
                  />
                ))}
              </div>
            )
          )}

          {foreignCurrencies.length > 0 && (
            <div className="card space-y-3">
              <div>
                <h2 className="font-semibold text-sm">Exchange rates</h2>
                <p className="text-xs text-slate-500">latest rate (used for estimates)</p>
              </div>
              {foreignCurrencies.map((code) => {
                const saved = rates[code]
                const editing = editingRate === code
                return (
                  <div key={code} className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-sm font-medium">{code}</div>
                      {!editing && (
                        <div className="text-xs text-slate-500">
                          {saved?.rate != null
                            ? `₱${formatRate(saved.rate)} per 1 ${code}${saved.date ? ` · ${shortDate(saved.date)}` : ''}`
                            : 'Not set'}
                        </div>
                      )}
                    </div>
                    {editing ? (
                      <div className="flex items-center gap-2 w-full sm:w-auto">
                        <input
                          type="number"
                          min="0"
                          step="any"
                          className="input !w-32"
                          value={rateDraft}
                          onChange={(e) => setRateDraft(e.target.value)}
                          aria-label={`Rate for ${code}`}
                        />
                        <button type="button" className="btn-primary" disabled={rateSaving} onClick={() => saveManualRate(code)}>
                          {rateSaving ? 'Saving…' : 'Save'}
                        </button>
                        <button type="button" className="btn-ghost" onClick={() => { setEditingRate(null); setRateError('') }}>
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="btn-ghost"
                        onClick={() => {
                          setEditingRate(code)
                          setRateDraft(saved?.rate != null ? String(Number(saved.rate)) : '')
                          setRateError('')
                        }}
                      >
                        <Pencil className="w-3.5 h-3.5" /> Edit
                      </button>
                    )}
                    {editing && rateError && <p className="w-full text-xs text-expense">{rateError}</p>}
                  </div>
                )
              })}
            </div>
          )}

          <div className="space-y-3">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="font-semibold">Transfers</h2>
                <p className="text-xs text-slate-500">Newest first. Tap one to edit it. Transfers are not deleted.</p>
              </div>
              <MonthSelector year={year} month={month} onChange={(y, m) => { setYear(y); setMonth(m) }} />
            </div>
            {transfers.length === 0 ? (
              <div className="card text-center py-8 text-sm text-slate-500">No transfers this month.</div>
            ) : (
              <div className="space-y-2">
                {transfers.map((row) => {
                  const from = walletOf(row.from_account_id)
                  const to = walletOf(row.to_account_id)
                  return (
                    <button
                      key={row.id}
                      type="button"
                      onClick={() => setTransferModal({ transfer: row })}
                      className="card p-4 w-full text-left text-slate-900 dark:text-slate-100"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0 space-y-1">
                          <div className="text-xs text-slate-500">{shortDate(row.date)}</div>
                          <div className="text-sm font-medium">
                            {from?.name || 'Unknown wallet'} → {to?.name || 'Unknown wallet'}
                          </div>
                          <div className="text-sm tabular-nums">
                            {formatMoney(row.from_amount, from?.currency || 'PHP')}
                            {' → '}
                            {formatMoney(row.to_amount, to?.currency || 'PHP')}
                          </div>
                          <div className="text-xs text-slate-500 flex flex-wrap gap-x-3 gap-y-0.5">
                            {row.plan_action && <span>{row.plan_action === 'save' ? 'Set aside for savings' : 'Released to monthly plan'}</span>}
                            <span>Bank fee {formatMoney(row.fee_amount, from?.currency || 'PHP')}</span>
                            {row.gapTx && <span>Net {gapEntryText(row.gapTx)}</span>}
                          </div>
                          {row.notes && <div className="text-xs text-slate-400">{row.notes}</div>}
                        </div>
                        <Pencil className="w-3.5 h-3.5 text-slate-400 flex-shrink-0 mt-1" />
                      </div>
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        </>
      )}

      {walletModal && (
        <Modal
          title={walletModal.wallet ? 'Edit wallet' : 'Add wallet'}
          onClose={() => setWalletModal(null)}
        >
          <WalletForm
            userId={user.id}
            initial={walletModal.wallet}
            onSave={saveWallet}
            onCancel={() => setWalletModal(null)}
            onToggleActive={() => walletModal.wallet && toggleActive(walletModal.wallet)}
          />
        </Modal>
      )}

      {transferModal && (
        <Modal
          title={transferModal.transfer ? 'Edit transfer' : 'Transfer'}
          onClose={() => setTransferModal(null)}
        >
          <TransferForm
            userId={user.id}
            wallets={wallets}
            rates={rates}
            initial={transferModal.transfer}
            loading={loading}
            loadError={loadError}
            onCancel={() => setTransferModal(null)}
            onSaved={async (hasGap) => {
              setTransferModal(null)
              try { await Promise.all([refreshAll(), hasGap && refresh?.()]) } catch (err) {
                await notify({ title: 'Saved, but the list did not refresh', message: err?.message || 'Reload the page.', tone: 'danger' })
              }
            }}
          />
        </Modal>
      )}

      {reconcileWallet && (
        <Modal
          title={`What do you actually have in ${reconcileWallet.name}?`}
          onClose={() => setReconcileWallet(null)}
        >
          <ReconcileForm
            userId={user.id}
            wallet={reconcileWallet}
            rates={rates}
            onCancel={() => setReconcileWallet(null)}
            onSaved={async () => {
              setReconcileWallet(null)
              try { await refreshAll() } catch (err) {
                await notify({ title: 'Saved, but the balance did not refresh', message: err?.message || 'Reload the page.', tone: 'danger' })
              }
            }}
          />
        </Modal>
      )}
    </div>
  )
}

function WalletCard({ wallet, roleLabel, rates, muted, onEdit, onReconcile, onReactivate }) {
  const value = walletPhp(wallet, rates)
  return (
    <div className={`card p-4 ${muted ? 'opacity-60' : ''}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2 flex-wrap">
            <span className={`font-medium text-sm ${muted ? 'line-through text-slate-400' : ''}`}>{wallet.name}</span>
            <span className={`pill ${
              wallet.kind === 'savings'
                ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                : 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400'
            }`}>
              {roleLabel || (wallet.kind === 'savings' ? 'Savings' : 'Spending')}
            </span>
            {muted && (
              <span className="pill bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400">Inactive</span>
            )}
          </div>
          <div className="text-base font-semibold tabular-nums">{formatMoney(wallet.balance, wallet.currency)}</div>
          {wallet.last_checked_date && (
            <div className="text-xs text-slate-500">Checked through {shortDate(wallet.last_checked_date)}</div>
          )}
          {wallet.currency !== 'PHP' && (
            <div className="text-xs text-slate-500">
              {value.php == null
                ? 'No rate yet'
                : `≈ ${formatMoney(value.php)} @ ${formatRate(value.rate)}`}
            </div>
          )}
        </div>
        <div className="flex items-center gap-1 flex-shrink-0">
          {onReconcile && (
            <button
              type="button"
              onClick={onReconcile}
              className="btn-ghost !px-2 !py-1 text-xs"
              aria-label={`Reconcile ${wallet.name}`}
            >
              <Scale className="w-3.5 h-3.5" /> Reconcile
            </button>
          )}
          {onReactivate && (
            <button type="button" onClick={onReactivate} className="btn-ghost !px-2 !py-1 text-xs">
              Reactivate
            </button>
          )}
          <button
            type="button"
            onClick={onEdit}
            className="icon-btn text-slate-400 hover:text-slate-600 hover:bg-slate-100 dark:hover:bg-slate-800"
            aria-label={`Edit ${wallet.name}`}
          >
            <Pencil className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </div>
  )
}
