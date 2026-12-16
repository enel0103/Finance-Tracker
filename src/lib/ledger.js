// Shared wallet / currency / category-kind helpers. Pure functions plus a few
// Supabase reads. Every page that deals with wallets, currencies or the
// spending/savings split goes through here so the numbers agree everywhere.
import { supabase } from './supabase'

// ---------------------------------------------------------------- categories
// Each category has a kind. Income categories are always 'income'.
//   spending  - real spending (default for expense categories)
//   savings   - money parked in savings / investments / EF
//   excluded  - adjustments that should not count as spending (Reconciliation, ...)
export const CATEGORY_KINDS = ['spending', 'savings', 'excluded']
export const DEFAULT_CATEGORY_KINDS = {
  Savings: 'savings',
  Investments: 'savings',
  'Emergency Fund': 'savings',
  'Future Wants': 'savings',
  Reconciliation: 'excluded'
}
export const CATEGORY_KINDS_SETTING = 'category_kinds' // settings.value = JSON { [name]: kind }

// System categories written only by app logic.
export const RECONCILIATION_CATEGORY = 'Reconciliation' // income if a wallet had more than recorded, expense if less
export const FX_FEE_CATEGORY = 'Transaction Fee'        // expense: conversion fee + rate gap
export const FX_GAIN_CATEGORY = 'FX gain'               // income: conversion came out better than the average rate

// Reconciliation on a savings wallet corrects interest or drift inside savings.
// Buffer math ignores both its income and its expense. savingsIds is a Set of
// wallet ids (accounts.kind === 'savings'). An empty set, or no wallet, does not skip.
export function isSavingsAdjustment(tx, savingsIds) {
  if (!tx || !savingsIds || typeof savingsIds.has !== 'function') return false
  if (String(tx.category || '').trim().toLowerCase() !== RECONCILIATION_CATEGORY.toLowerCase()) return false
  const id = tx.account_id
  if (id == null || id === '') return false
  return savingsIds.has(id)
}

// kinds: the parsed category_kinds setting ({} if none). Unknown names are 'spending'.
export function kindOf(category, kinds = {}) {
  return kinds[category] || DEFAULT_CATEGORY_KINDS[category] || 'spending'
}

// Splits rows ({category, income, expense}) into the monthly summary lines.
// left is always total income - total expense, the same number as before this feature.
export function summarize(rows, kinds = {}) {
  const out = { income: 0, spending: 0, saved: 0, adjustments: 0, left: 0 }
  for (const r of rows) {
    const inc = Number(r.income) || 0
    const exp = Number(r.expense) || 0
    const kind = kindOf(r.category, kinds)
    if (kind === 'excluded') { out.adjustments += exp - inc; continue }
    out.income += inc
    if (kind === 'savings') out.saved += exp
    else out.spending += exp
  }
  out.left = out.income - out.spending - out.saved - out.adjustments
  for (const k of Object.keys(out)) out[k] = round2(out[k])
  return out
}

// ---------------------------------------------------------------- money
export const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100

const SYMBOLS = { PHP: '₱', USD: '$', EUR: '€', GBP: '£', JPY: '¥' }

// formatMoney(320, 'USD') -> "$320.00"; formatMoney(16500) -> "₱16,500.00"
export function formatMoney(n, currency = 'PHP', { decimals = 2 } = {}) {
  const num = Number(n) || 0
  const sym = SYMBOLS[currency] ?? currency + ' '
  const sign = num < 0 ? '-' : ''
  return sign + sym + Math.abs(num).toLocaleString('en-PH', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals
  })
}

// PHP value of an amount in `currency` at `rate` (PHP per unit), rounded to centavos.
export function toPhp(amount, currency, rate) {
  if (currency === 'PHP') return round2(amount)
  return round2(Number(amount) * Number(rate))
}

// The FX gap of a conversion, in PHP. Positive = loss (fee + worse rate),
// negative = gain. Same-currency transfers: from_amount - to_amount, priced at bookRate.
//   fromCur/toCur: wallet currencies; bookRate: PHP per unit of fromCur
//   (account_balances.avg_in_rate, else the latest rate; 1 for PHP);
//   toRate: PHP per unit of toCur (1 for PHP).
export function transferGapPhp({ fromAmount, toAmount, fromCur, toCur, bookRate, toRate = 1 }) {
  const fromPhp = fromCur === 'PHP' ? Number(fromAmount) : Number(fromAmount) * Number(bookRate)
  const toPhpVal = toCur === 'PHP' ? Number(toAmount) : Number(toAmount) * Number(toRate)
  return round2(fromPhp - toPhpVal)
}

// ---------------------------------------------------------------- rates
export const FX_RATES_SETTING = 'fx_rates' // settings.value = JSON { USD: { rate, date } }

export async function fetchRates(userId) {
  const { data } = await supabase.from('settings').select('value')
    .eq('user_id', userId).eq('key', FX_RATES_SETTING).maybeSingle()
  try { return data ? JSON.parse(data.value) || {} : {} } catch { return {} }
}

// Remember the latest rate for a currency (called whenever an entry or transfer uses one).
export async function saveRate(userId, currency, rate, date) {
  if (currency === 'PHP' || !(Number(rate) > 0)) return
  const rates = await fetchRates(userId)
  rates[currency] = { rate: Number(rate), date }
  await supabase.from('settings').upsert(
    { user_id: userId, key: FX_RATES_SETTING, value: JSON.stringify(rates) },
    { onConflict: 'user_id,key' }
  )
}

export async function fetchCategoryKinds(userId) {
  const { data } = await supabase.from('settings').select('value')
    .eq('user_id', userId).eq('key', CATEGORY_KINDS_SETTING).maybeSingle()
  try { return data ? JSON.parse(data.value) || {} : {} } catch { return {} }
}

// ---------------------------------------------------------------- wallets
// Wallets with live balances, from the account_balances view, ordered for display.
// Each: { id, name, currency, kind, is_active, balance, avg_in_rate, opening_* }
export async function fetchWallets(userId, { includeInactive = false } = {}) {
  let q = supabase.from('account_balances').select('*').eq('user_id', userId)
  if (!includeInactive) q = q.eq('is_active', true)
  const { data, error } = await q.order('sort_order').order('name')
  if (error) throw error
  return (data || []).map((w) => ({
    ...w,
    balance: Number(w.balance) || 0,
    avg_in_rate: w.avg_in_rate == null ? null : Number(w.avg_in_rate)
  }))
}

// PHP value of a wallet: PHP wallets at face value; foreign wallets at the latest
// rate (else avg_in_rate, else opening_rate). estimate=true when a rate was needed.
export function walletPhp(wallet, rates = {}) {
  if (wallet.currency === 'PHP') return { php: wallet.balance, estimate: false, rate: 1 }
  const rate = rates[wallet.currency]?.rate ?? wallet.avg_in_rate ?? wallet.opening_rate ?? null
  return { php: rate == null ? null : round2(wallet.balance * rate), estimate: true, rate }
}

export function walletTotals(wallets, rates = {}) {
  let total = 0, savings = 0, estimate = false, missingRate = false
  for (const w of wallets) {
    const v = walletPhp(w, rates)
    if (v.php == null) { missingRate = true; continue }
    if (v.estimate) estimate = true
    total += v.php
    if (w.kind === 'savings') savings += v.php
  }
  return { total: round2(total), savings: round2(savings), estimate, missingRate }
}

const LAST_WALLET_KEY = 'yutori.lastWalletId'
export function rememberWallet(id) { try { localStorage.setItem(LAST_WALLET_KEY, id) } catch {} }
export function lastWalletId() { try { return localStorage.getItem(LAST_WALLET_KEY) } catch { return null } }
