import { paycheckWallets } from '../../supabase/functions/_shared/paycheck.ts'
import { round2 } from '../../supabase/functions/_shared/ledger.ts'

// Reporting only. Never post an allocation or feed these rows to wallet math.
// A bonus paid alongside salary shares that payday's single VOO contribution.
export function budgetEntries(entries, transfers, wallets, today) {
  const roles = paycheckWallets(wallets)
  if (!roles) return entries
  const { usd, php } = roles
  const days = new Map()
  function day(date) {
    if (!days.has(date)) days.set(date, { gross: 0, peso: 0, converted: 0, fees: 0, purchases: [] })
    return days.get(date)
  }
  const eligible = date => date >= usd.opening_date && date <= today
  for (const t of entries) {
    if (t.account_id !== usd.id || !eligible(t.date)) continue
    const amount = Number(t.original_amount)
    if (!(amount > 0)) continue
    const d = day(t.date)
    if (t.category === 'Salary' && t.income > 0 && !t.from_account_id) {
      d.gross += amount
      d.peso += Number(t.income)
    } else if (t.expense > 0 && /^(Transaction Fee|Fees)$/i.test(t.category)) {
      d.fees += amount
    } else if (t.expense > 0 && t.category === 'Investments' && /\bVOO\b/i.test(t.notes || '')) {
      d.purchases.push(t)
    }
  }
  for (const t of transfers) {
    if (php && t.from_account_id === usd.id && t.to_account_id === php.id && eligible(t.date)) {
      day(t.date).converted += Number(t.from_amount)
    }
  }

  // Allow fees and conversions to settle after payday, including across a
  // month boundary. A later salary or VOO purchase ends the previous batch.
  const dates = [...days.keys()].sort()
  let batch = null
  for (const date of dates) {
    const d = days.get(date)
    if (d.gross) batch = d
    else if (batch) {
      batch.converted += d.converted
      batch.fees += d.fees
    }
    if (d.purchases.length) batch = null
  }

  const allocations = []
  const covered = new Map()
  // The opening Wise stash predates the tracked paychecks.
  let reserve = Math.max(0, Number(usd.opening_balance) || 0)
  for (const date of dates) {
    const d = days.get(date)
    const amount = round2(Math.min(60, d.gross - d.converted - d.fees))
    if (amount > 0 && d.peso > 0) {
      const rate = d.peso / d.gross
      reserve = round2(reserve + amount)
      allocations.push({
        date, category: 'Investments', plan_action: 'save', voo: true,
        currency: 'USD', original_amount: amount, fx_rate: rate,
        expense: round2(amount * rate), income: 0,
        notes: 'VOO allocation · held in Wise USD'
      })
    }
    for (const t of d.purchases) {
      const applied = Math.min(reserve, Number(t.original_amount))
      if (!applied) continue
      reserve = round2(reserve - applied)
      const excess = round2(t.original_amount - applied)
      covered.set(t, { ...t, original_amount: excess, expense: round2(t.expense * excess / t.original_amount),
        notes: t.notes + ' · only the amount above the VOO reserve counts here' })
    }
  }
  return entries.map(t => covered.get(t) || t).concat(allocations)
}
