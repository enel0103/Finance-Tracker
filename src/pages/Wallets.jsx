import { paycheckWallets, wiseRate } from '../../supabase/functions/_shared/paycheck.ts'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowLeftRight, Check, Pencil, Plus, Scale, Wallet, X } from 'lucide-react'
import { supabase } from '../lib/supabase'
import { useAuth } from '../contexts/AuthContext.jsx'
import { useCategories } from '../contexts/CategoriesContext.jsx'
import { useConfirm } from '../contexts/ConfirmContext.jsx'
import MonthSelector from '../components/MonthSelector.jsx'
import { monthRange, todayISO } from '../lib/utils.js'
import { EXPENSE_CATEGORIES, INCOME_CATEGORIES } from '../lib/constants.js'
import {
  FX_FEE_CATEGORY,
  FX_GAIN_CATEGORY,
  RECONCILIATION_CATEGORY,
  fetchRates,
  fetchWallets,
  formatMoney,
  round2,
  saveRate,
  transferGapPhp,
  walletPhp,
  walletTotals
} from '../lib/ledger.js'

const PRESET_CURRENCIES = ['PHP', 'USD']
const CUSTOM_KEY = 'custom_categories'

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
  return ''
}

// Prices a transfer the way it will be saved. Same-currency gaps use the from wallet's book rate.
function priceTransfer({ fromW, toW, sent, received, fee, rates, typedFrom, typedTo }) {
  const sentN = round2(sent)
  const recvN = round2(received)
  const feeN = round2(Number(fee) || 0)
  const same = fromW.currency === toW.currency
  const bookInfo = bookRateOf(fromW, rates)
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
  const toInfo = toRateOf(toW, rates)
  const needsToRate = !same && toW.currency !== 'PHP' && toInfo.rate == null
  if (toW.currency === 'PHP') {
    toRate = 1
    toSource = 'php'
  } else if (same) {
    toRate = book
    toSource = bookSource
  } else if (toInfo.rate != null) {
    toRate = toInfo.rate
    toSource = toInfo.source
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

  return { sentN, recvN, feeN, same, book, bookSource, toRate, toSource, needsFromRate, needsToRate, gap }
}

// PHP per 1 unit of the foreign side. USD→PHP uses what arrived over what was converted.
function dealRate(fromCur, toCur, sentN, recvN, feeN) {
  if (!(sentN > 0) || !(recvN > 0)) return null
  if (fromCur !== 'PHP' && toCur === 'PHP') {
    const base = round2(sentN - feeN)
    if (!(base > 0)) return null
    return { currency: fromCur, rate: recvN / base }
  }
  if (fromCur === 'PHP' && toCur !== 'PHP') {
    return { currency: toCur, rate: sentN / recvN }
  }
  return null
}

function effectiveLabel(fromW, toW, sentN, recvN, feeN) {
  if (!fromW || !toW || fromW.currency === toW.currency) return null
  const deal = dealRate(fromW.currency, toW.currency, sentN, recvN, feeN)
  if (deal) return `1 ${deal.currency} = ${formatMoney(deal.rate, 'PHP').replace(/\.00$/, '')}`.includes('₱')
    ? `1 ${deal.currency} = ₱${formatRate(deal.rate)}`
    : null
  const base = round2(sentN - feeN)
  if (!(base > 0) || !(recvN > 0)) return null
  return `1 ${fromW.currency} = ${formatRate(recvN / base)} ${toW.currency}`
}

async function countWalletActivity(userId, walletId) {
  const filters = [
    supabase.from('transactions').select('id', { count: 'exact', head: true }).eq('user_id', userId).eq('account_id', walletId),
    supabase.from('transfers').select('id', { count: 'exact', head: true }).eq('user_id', userId).eq('from_account_id', walletId),
    supabase.from('transfers').select('id', { count: 'exact', head: true }).eq('user_id', userId).eq('to_account_id', walletId)
  ]
  const results = await Promise.all(filters)
  const failed = results.find((row) => row.error)
  if (failed) return { error: failed.error, count: null }
  return { error: null, count: results.reduce((sum, row) => sum + (row.count || 0), 0) }
}

async function ensureCustomCategory(userId, name, type) {
  const { data, error } = await supabase
    .from('settings')
    .select('value')
    .eq('user_id', userId)
    .eq('key', CUSTOM_KEY)
    .maybeSingle()
  if (error) return { error, added: false }

  let list = []
  if (data?.value) {
    try {
      const parsed = JSON.parse(data.value)
      if (!Array.isArray(parsed)) return { error: { message: 'Categories setting is not a list.' }, added: false }
      list = parsed
    } catch {
      return { error: { message: 'Categories setting could not be read.' }, added: false }
    }
  }

  const known = new Set([
    ...INCOME_CATEGORIES.map((item) => item.toLowerCase()),
    ...EXPENSE_CATEGORIES.map((item) => item.toLowerCase()),
    ...list.map((item) => String(item?.name || '').toLowerCase())
  ])
  if (known.has(name.toLowerCase())) return { error: null, added: false }

  const { error: writeError } = await supabase.from('settings').upsert(
    { user_id: userId, key: CUSTOM_KEY, value: JSON.stringify([...list, { name, type }]) },
    { onConflict: 'user_id,key' }
  )
  return { error: writeError, added: !writeError }
}

async function saveTransferRecord(userId, input, existing) {
  const fields = {
    date: input.date,
    from_account_id: input.fromW.id,
    to_account_id: input.toW.id,
    from_amount: input.sentN,
    to_amount: input.recvN,
    fee_amount: input.feeN,
    notes: input.notes
  }
  const abs = round2(Math.abs(input.gap))
  const wantGap = abs >= 0.01
  let added = false
  let gapRow = null

  if (wantGap) {
    const loss = input.gap > 0
    const ensured = await ensureCustomCategory(
      userId,
      loss ? FX_FEE_CATEGORY : FX_GAIN_CATEGORY,
      loss ? 'expense' : 'income'
    )
    if (ensured.error) return { error: ensured.error, added: false }
    added = ensured.added
    const php = round2(abs * 1)
    gapRow = {
      date: input.date,
      category: loss ? FX_FEE_CATEGORY : FX_GAIN_CATEGORY,
      income: loss ? 0 : php,
      expense: loss ? php : 0,
      notes: `FX gap: ${input.fromW.name} → ${input.toW.name}`,
      account_id: null,
      currency: 'PHP',
      original_amount: abs,
      fx_rate: 1
    }
  }

  if (!existing) {
    let feeTxId = null
    if (gapRow) {
      const { data, error } = await supabase
        .from('transactions')
        .insert({ ...gapRow, user_id: userId })
        .select('id')
        .single()
      if (error) return { error, added }
      feeTxId = data.id
    }
    const { error } = await supabase.from('transfers').insert({ ...fields, fee_tx_id: feeTxId, user_id: userId })
    if (error) {
      if (feeTxId) await supabase.from('transactions').delete().eq('id', feeTxId).eq('user_id', userId)
      return { error, added }
    }
    return { error: null, added }
  }

  const oldId = existing.fee_tx_id || null
  if (wantGap && oldId) {
    const { error: txErr } = await supabase.from('transactions').update(gapRow).eq('id', oldId).eq('user_id', userId)
    if (txErr) return { error: txErr, added }
    const { error } = await supabase.from('transfers').update({ ...fields, fee_tx_id: oldId }).eq('id', existing.id).eq('user_id', userId)
    return { error, added }
  }
  if (wantGap && !oldId) {
    const { data, error: txErr } = await supabase
      .from('transactions')
      .insert({ ...gapRow, user_id: userId })
      .select('id')
      .single()
    if (txErr) return { error: txErr, added }
    const { error } = await supabase.from('transfers').update({ ...fields, fee_tx_id: data.id }).eq('id', existing.id).eq('user_id', userId)
    if (error) {
      await supabase.from('transactions').delete().eq('id', data.id).eq('user_id', userId)
      return { error, added }
    }
    return { error: null, added }
  }

  const { error } = await supabase.from('transfers').update({ ...fields, fee_tx_id: null }).eq('id', existing.id).eq('user_id', userId)
  if (error) return { error, added }
  if (oldId) {
    const { error: delErr } = await supabase.from('transactions').delete().eq('id', oldId).eq('user_id', userId)
    if (delErr) {
      return {
        error: { message: 'The transfer was updated, but the old gap entry is still there. ' + delErr.message },
        added
      }
    }
  }
  return { error: null, added }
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
          Currency can't be changed because this wallet already has entries or transfers.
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

function TransferForm({ userId, wallets, rates, initial, onSaved, onCategoriesChanged, onCancel }) {
  const active = wallets.filter((w) => w.is_active)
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
    ? priceTransfer({ fromW, toW, sent, received, fee, rates, typedFrom, typedTo })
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
    setError('')
    if (!fromW || !toW) { setError('Pick both wallets.'); return }
    if (fromW.id === toW.id) { setError('Pick two different wallets.'); return }
    if (!walletAllowed(fromW.id, initial?.from_account_id) || !walletAllowed(toW.id, initial?.to_account_id)) {
      setError('Both wallets have to be active.')
      return
    }
    if (!(priced.sentN > 0)) { setError('Amount sent must be more than zero.'); return }
    if (!(priced.recvN > 0)) { setError('Amount received must be more than zero.'); return }
    if (priced.feeN < 0) { setError("Fee can't be negative."); return }
    if (priced.feeN > priced.sentN) { setError("Fee can't be more than the amount sent."); return }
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
    const result = await saveTransferRecord(userId, {
      ...priced,
      fromW,
      toW,
      date,
      notes: notes.trim() || null
    }, initial || null)
    if (result.added) await onCategoriesChanged?.()
    if (result.error) {
      setSaving(false)
      setError(result.error.message || 'Could not save the transfer.')
      return
    }
    const deal = dealRate(fromW.currency, toW.currency, priced.sentN, priced.recvN, priced.feeN)
    if (deal) await saveRate(userId, deal.currency, deal.rate, date)
    await onSaved()
    setSaving(false)
  }

  const gap = priced?.gap
  const showPreview = priced && (!priced.same || (gap != null && Math.abs(gap) >= 0.01) || priced.needsFromRate)

  return (
    <form onSubmit={handleSubmit} className="space-y-3">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label htmlFor="transfer-from" className="label">From</label>
          <select
            id="transfer-from" className="input"
            required
            value={fromId}
            onChange={(e) => {
              const id = e.target.value
              setFromId(id)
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
            id="transfer-to" className="input"
            required
            value={toId}
            onChange={(e) => setToId(e.target.value)}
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
            type="number"
            required
            min="0"
            step="0.01"
            id="transfer-sent" className="input"
            placeholder="0.00"
            value={sent}
            onChange={(e) => setSent(e.target.value)}
          />
        </div>
        <div>
          <label htmlFor="transfer-received" className="label">Amount received{toW ? ` (${toW.currency})` : ''} *</label>
          <input
            type="number"
            required
            min="0"
            step="0.01"
            id="transfer-received" className="input"
            placeholder="0.00"
            value={received}
            onChange={(e) => { setReceivedTouched(true); setReceived(e.target.value) }}
          />
        </div>
        <div>
          <label htmlFor="transfer-fee" className="label">Fee{fromW ? ` (${fromW.currency})` : ''}</label>
          <input
            type="number"
            min="0"
            step="0.01"
            id="transfer-fee" className="input"
            value={fee}
            onChange={(e) => setFee(e.target.value)}
          />
        </div>
        <div>
          <label className="label">Date</label>
          <input type="date" required className="input" value={date} onChange={(e) => setDate(e.target.value)} />
        </div>
        <div className="sm:col-span-2">
          <label className="label">Notes (optional)</label>
          <input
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
          {gap == null ? (
            <div className="text-xs text-slate-500">Enter the amounts and the rate to see the gap.</div>
          ) : Math.abs(gap) < 0.01 ? (
            <div className="text-xs text-slate-500">No gap to record.</div>
          ) : gap > 0 ? (
            <div className="text-expense">Gap {formatMoney(gap)} — records a Transaction Fee</div>
          ) : (
            <div className="text-income">Gap {formatMoney(gap)} — records an FX gain</div>
          )}
        </div>
      )}

      {error && <p className="text-sm text-expense">{error}</p>}

      <div className="flex gap-2 justify-end">
        <button type="button" onClick={onCancel} className="btn-ghost">
          <X className="w-4 h-4" /> Cancel
        </button>
        <button type="submit" disabled={saving} className="btn-primary">
          <Check className="w-4 h-4" /> {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </form>
  )
}

function ReconcileForm({ userId, wallet, rates, onSaved, onCancel }) {
  const foreign = wallet.currency !== 'PHP'
  const latest = rates[wallet.currency]
  const [actual, setActual] = useState('')
  const [rate, setRate] = useState(latest?.rate != null ? String(Number(latest.rate)) : '')
  const [date, setDate] = useState(todayISO())
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const actualN = actual === '' || Number.isNaN(Number(actual)) ? null : round2(actual)
  const diff = actualN == null ? null : round2(actualN - round2(wallet.balance))
  const fx = foreign ? Number(rate) : 1
  const php = diff == null || (foreign && !(fx > 0)) ? null : round2(round2(Math.abs(diff)) * fx)

  const handleSubmit = async (e) => {
    e.preventDefault()
    setError('')
    if (actualN == null) { setError('Enter the amount you actually have.'); return }
    if (diff === 0) { setError('That already matches the recorded balance.'); return }
    if (foreign && !(fx > 0)) { setError(`Enter the rate in PHP for 1 ${wallet.currency}.`); return }

    const original = round2(Math.abs(diff))
    const phpAmount = round2(original * fx)
    const positive = diff > 0
    setSaving(true)
    const { error: insertError } = await supabase.from('transactions').insert({
      date,
      category: RECONCILIATION_CATEGORY,
      income: positive ? phpAmount : 0,
      expense: positive ? 0 : phpAmount,
      notes: `Reconciliation: balance set to ${formatMoney(actualN, wallet.currency)}`,
      user_id: userId,
      account_id: wallet.id,
      currency: wallet.currency,
      original_amount: original,
      fx_rate: fx
    })
    if (insertError) {
      setSaving(false)
      setError(insertError.message || 'Could not save the adjustment.')
      return
    }
    if (foreign) await saveRate(userId, wallet.currency, fx, date)
    await onSaved()
    setSaving(false)
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-3">
      <p className="text-sm text-slate-500">
        Recorded balance: <span className="font-medium text-slate-700 dark:text-slate-200">{formatMoney(wallet.balance, wallet.currency)}</span>
      </p>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label className="label">Amount you have ({wallet.currency}) *</label>
          <input
            type="number"
            required
            step="0.01"
            className="input"
            placeholder="0.00"
            value={actual}
            onChange={(e) => setActual(e.target.value)}
          />
        </div>
        <div>
          <label className="label">Date</label>
          <input type="date" required className="input" value={date} onChange={(e) => setDate(e.target.value)} />
        </div>
        {foreign && (
          <div className="sm:col-span-2">
            <label className="label">Rate (PHP per 1 {wallet.currency}) *</label>
            <input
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

      {diff != null && (
        <div className="rounded-lg border border-slate-200 dark:border-slate-700 p-3 text-sm">
          {diff === 0 ? (
            <span className="text-slate-500">Difference: {formatMoney(0, wallet.currency)}. Nothing to record.</span>
          ) : (
            <span>
              Difference: <span className={diff > 0 ? 'text-income font-medium' : 'text-expense font-medium'}>{formatMoney(diff, wallet.currency)}</span>
              {php != null && (
                <span className="block text-xs text-slate-500 mt-1">
                  Records {formatMoney(php)} as {diff > 0 ? 'income' : 'an expense'} in Reconciliation.
                </span>
              )}
            </span>
          )}
        </div>
      )}

      {error && <p className="text-sm text-expense">{error}</p>}

      <div className="flex gap-2 justify-end">
        <button type="button" onClick={onCancel} className="btn-ghost">
          <X className="w-4 h-4" /> Cancel
        </button>
        <button type="submit" disabled={saving || diff === 0 || diff == null} className="btn-primary">
          <Check className="w-4 h-4" /> {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </form>
  )
}

function gapEntryText(tx) {
  if (!tx) return '—'
  const income = Number(tx.income) || 0
  const expense = Number(tx.expense) || 0
  if (expense > 0) return `${formatMoney(expense)} fee`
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
  const [transfersLoading, setTransfersLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [showInactive, setShowInactive] = useState(false)
  const [walletModal, setWalletModal] = useState(null)
  const [transferModal, setTransferModal] = useState(null)
  const [reconcileWallet, setReconcileWallet] = useState(null)
  const [editingRate, setEditingRate] = useState(null)
  const [rateDraft, setRateDraft] = useState('')
  const [rateSaving, setRateSaving] = useState(false)
  const [rateError, setRateError] = useState('')

  const loadWallets = useCallback(async () => {
    const [list, rateMap] = await Promise.all([
      fetchWallets(user.id, { includeInactive: true }),
      fetchRates(user.id)
    ])
    setWallets(list)
    setRates(rateMap || {})
  }, [user.id])

  const loadTransfers = useCallback(async () => {
    const { start, end } = monthRange(year, month)
    const { data, error } = await supabase
      .from('transfers')
      .select('*')
      .eq('user_id', user.id)
      .gte('date', start)
      .lt('date', end)
      .order('date', { ascending: false })
      .order('created_at', { ascending: false })
    if (error) throw error
    const ids = (data || []).map((row) => row.fee_tx_id).filter(Boolean)
    let byId = {}
    if (ids.length) {
      const { data: txs, error: txErr } = await supabase
        .from('transactions')
        .select('id, income, expense')
        .in('id', ids)
        .eq('user_id', user.id)
      if (txErr) throw txErr
      byId = Object.fromEntries((txs || []).map((tx) => [tx.id, tx]))
    }
    setTransfers((data || []).map((row) => ({
      ...row,
      gapTx: row.fee_tx_id ? byId[row.fee_tx_id] || null : null
    })))
  }, [user.id, year, month])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    loadWallets()
      .then(() => { if (!cancelled) setLoadError('') })
      .catch((err) => { if (!cancelled) setLoadError(err?.message || 'Could not load wallets.') })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [loadWallets])

  useEffect(() => {
    let cancelled = false
    setTransfersLoading(true)
    loadTransfers()
      .catch((err) => { if (!cancelled) setLoadError(err?.message || 'Could not load transfers.') })
      .finally(() => { if (!cancelled) setTransfersLoading(false) })
    return () => { cancelled = true }
  }, [loadTransfers])

  const refreshAll = async () => {
    await Promise.all([loadWallets(), loadTransfers()])
  }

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
    try { await loadWallets() } catch (err) {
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
    try { await loadWallets() } catch (err) {
      await notify({ title: 'Updated, but the list did not refresh', message: err?.message || 'Reload the page.', tone: 'danger' })
    }
  }

  const saveManualRate = async (currency) => {
    const value = Number(rateDraft)
    if (!(value > 0)) { setRateError('Enter a rate greater than zero.'); return }
    setRateSaving(true)
    setRateError('')
    await saveRate(user.id, currency, value, todayISO())
    try { await loadWallets() } catch (err) {
      setRateError(err?.message || 'The rate was saved, but the list did not refresh.')
    }
    setRateSaving(false)
    setEditingRate(null)
  }

  return (
    <div className="space-y-6 max-w-2xl">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Wallets</h1>
          <p className="text-sm text-slate-500">Places your money sits. A transfer moves money between them and is not income or spending.</p>
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            className="btn-ghost flex-1 sm:flex-none"
            disabled={active.length < 2}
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

      {loadError && (
        <div className="card border-red-200 dark:border-red-900 text-sm text-expense">{loadError}</div>
      )}

      {loading ? (
        <div className="text-sm text-slate-400 text-center py-8">Loading…</div>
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
            {transfersLoading ? (
              <div className="text-sm text-slate-400 text-center py-6">Loading…</div>
            ) : transfers.length === 0 ? (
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
                            <span>Fee {formatMoney(row.fee_amount, from?.currency || 'PHP')}</span>
                            <span>Gap {gapEntryText(row.gapTx)}</span>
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
            onCancel={() => setTransferModal(null)}
            onCategoriesChanged={() => refresh?.()}
            onSaved={async () => {
              setTransferModal(null)
              try { await refreshAll() } catch (err) {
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
