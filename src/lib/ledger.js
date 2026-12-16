// Shared wallet / currency / category-kind helpers. Pure functions plus a few
// Supabase reads. Every page that deals with wallets, currencies or the
// spending/savings split goes through here so the numbers agree everywhere.
import { supabase } from './supabase'
import { fetchAll } from './fetchAll'
import { round2 } from '../../supabase/functions/_shared/ledger.ts'

// ---------------------------------------------------------------- categories
// Each category has a kind. Income categories are always 'income'.
//   spending  - real spending (default for expense categories)
//   savings   - money parked in savings / investments / EF
//   excluded  - adjustments that should not count as spending (Reconciliation, ...)
export const CATEGORY_KINDS = ['spending', 'savings', 'excluded']
export {
  round2, storedRate, dealRate, transferGapPhp,
  DEFAULT_CATEGORY_KINDS, kindOf, summarize, isSavingsAdjustment, planRows, bufferSummary, reportCategory
} from '../../supabase/functions/_shared/ledger.ts'
export const CATEGORY_KINDS_SETTING = 'category_kinds' // settings.value = JSON { [name]: kind }

// System categories written only by app logic.
export const RECONCILIATION_CATEGORY = 'Reconciliation' // income if a wallet had more than recorded, expense if less
export const FX_FEE_CATEGORY = 'Transaction Fee'        // expense: conversion fee + rate gap
export const FX_GAIN_CATEGORY = 'FX gain'               // income: conversion came out better than the average rate

// ---------------------------------------------------------------- money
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

// ---------------------------------------------------------------- rates
export const FX_RATES_SETTING = 'fx_rates' // settings.value = JSON { USD: { rate, date } }

export async function fetchRates(userId) {
  const { data, error } = await supabase.from('settings').select('value')
    .eq('user_id', userId).eq('key', FX_RATES_SETTING).maybeSingle()
  if (error) throw error
  return data ? JSON.parse(data.value) || {} : {}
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
  const data = await fetchAll(() => {
    let q = supabase.from('account_balances').select('*', { count: 'exact' }).eq('user_id', userId)
    if (!includeInactive) q = q.eq('is_active', true)
    return q.order('sort_order').order('name')
  })
  return data.map((w) => ({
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
