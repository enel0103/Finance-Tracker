import { round2, dealRate } from './ledger.ts'

type Row = Record<string, any>
const named = (wallet: Row, name: string, currency = 'PHP') =>
  wallet.is_active && wallet.currency === currency && wallet.name?.trim().toLowerCase() === name

export function paycheckWallets(wallets: Row[]) {
  const find = (name: string, currency = 'PHP') => wallets.find(w => named(w, name, currency))
  const hub = find('maribank')
  const maya = find('maya')
  const usd = find('wise usd', 'USD')
  if (!hub || !maya || !usd) return null
  return { hub, maya, usd, php: find('wise php'), gcash: find('gcash') }
}

export function isDistribution(from?: Row, to?: Row) {
  return !!from && !!to && named(from, 'maribank') && (named(to, 'maya') || named(to, 'gcash'))
}

export function isWiseConversion(from: Row, to: Row) {
  return named(from, 'wise usd', 'USD') && named(to, 'wise php')
}

export function isHubTransfer(from?: Row, to?: Row) {
  return isDistribution(from, to) || (!!from && !!to && named(from, 'wise php') && named(to, 'maribank'))
}

// A Wise conversion is valued at the executed rate. Older USD deposits
// must not turn a difference in valuation into another fee.
export function wiseRate(from: Row, to: Row, sent: number, received: number, fee: number) {
  if (!isWiseConversion(from, to)) return null
  return dealRate(from.currency, to.currency, sent, received, fee)?.rate ?? null
}

export function mayaBudget(prefs?: Row) {
  const amount = prefs?.maya_fortnight_php
  return Number.isFinite(amount) && amount >= 0 ? round2(amount) : 6000
}

// Start only on a real payday. Two salary rows on the same day (e.g. a
// Christmas bonus) share one allowance. Never invent a missing paycheck.
export function paycheckFlow(wallets: Row[], transactions: Row[], today: string, prefs: Row = {}) {
  const roles = paycheckWallets(wallets)
  if (!roles) return null
  const { hub, maya, usd, php, gcash } = roles
  let payday: string | null = null
  for (const t of transactions) {
    if (t.account_id === usd.id && t.category === 'Salary' && t.income > 0 && !t.from_account_id &&
        t.date >= usd.opening_date && t.date <= today && (!payday || t.date > payday)) payday = t.date
  }
  const start = payday && Date.parse(today) - Date.parse(payday) < 14 * 86400000 ? payday : null
  const spent = start ? round2(transactions.reduce((sum, t) => {
    if (t.date < start || t.date > today || t.date < maya.opening_date || t.account_id !== maya.id ||
        t.category === 'Reconciliation') return sum
    return sum + Number(t.expense || 0)
  }, 0)) : null
  const budget = mayaBudget(prefs)
  return {
    as_of: today, buffer_php: hub.balance, buffer_wallet: hub.name,
    maya_php: maya.balance, gcash_php: gcash?.balance ?? null,
    wise_usd: usd.balance, wise_php: php?.balance ?? null,
    payday: start, maya_spent: spent, maya_fortnight_php: budget,
    maya_remaining: spent == null ? null : round2(budget - spent),
    voo_per_paycheck_usd: 60, voo_target_usd: 200,
    voo_shortfall_usd: round2(Math.max(0, 200 - usd.balance))
  }
}
