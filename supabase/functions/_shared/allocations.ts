import { paycheckWallets } from './paycheck.ts'
import { round2 } from './ledger.ts'

// Reporting only. Never post an allocation or feed these rows to wallet math.
// A bonus paid alongside salary shares that payday's single VOO contribution.
type Row = Record<string, any>
type Day = { gross: number; peso: number; converted: number; fees: number; purchases: Row[] }

export function vooMode(settings: Record<string, string>, date: string) {
  const key = Object.keys(settings).filter(k => k.startsWith('voo:mode:') && k <= 'voo:mode:' + date).sort().at(-1)
  return key && settings[key] === 'manual' ? 'manual' : 'auto'
}

export function budgetEntries(entries: Row[], transfers: Row[], wallets: Row[], today: string, settings: Record<string,string> = {}, paydays: Row[] = []): Row[] {
  const roles = paycheckWallets(wallets)
  if (!roles) return entries
  const { usd, php } = roles
  const days = new Map<string, Day>()
  function day(date: string) {
    if (!days.has(date)) days.set(date, { gross: 0, peso: 0, converted: 0, fees: 0, purchases: [] })
    return days.get(date)!
  }
  const eligible = (date: string) => date >= usd.opening_date && date <= today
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
    const d = days.get(date)!
    if (d.gross) batch = d
    else if (batch) {
      batch.converted += d.converted
      batch.fees += d.fees
    }
    if (d.purchases.length) batch = null
  }

  const allocations = []
  const covered = new Map<Row,Row>()
  // The opening Wise stash predates the tracked paychecks.
  let reserve = Math.max(0, Number(usd.opening_balance) || 0)
  for (const date of dates) {
    const d = days.get(date)!
    if (d.gross > 0 && d.peso > 0) {
      const limit = round2(Math.max(0, d.gross - d.converted - d.fees))
      const override = settings['voo:amount:' + date]
      const custom = override != null && override !== '' && Number.isFinite(Number(override))
      const automatic = !custom && vooMode(settings, date) === 'auto'
      const requested = custom ? Number(override) : automatic ? 60 : 0
      const amount = round2(Math.min(limit, Math.max(0, requested)))
      const rate = d.peso / d.gross
      paydays.push({ id: 'voo-' + date, date, account_id: usd.id, voo: true, automatic, custom,
        limit, requested, original_amount: amount, fx_rate: rate, expense: round2(amount * rate) })
      if (amount > 0) {
        reserve = round2(reserve + amount)
        allocations.push({
          date, category: 'Investments', plan_action: 'save', voo: true,
          currency: 'USD', original_amount: amount, fx_rate: rate,
          expense: round2(amount * rate), income: 0,
          notes: '$' + amount.toFixed(2) + ' left in Wise USD for VOO'
        })
      }
    }
    for (const t of d.purchases) {
      const applied = Math.min(reserve, Number(t.original_amount))
      if (!applied) continue
      reserve = round2(reserve - applied)
      const excess = round2(t.original_amount - applied)
      covered.set(t, { ...t, voo_covered_usd: applied, original_amount: excess, expense: round2(t.expense * excess / t.original_amount),
        notes: t.notes + ' · only the amount above the VOO reserve counts here' })
    }
  }
  return entries.map(t => covered.get(t) || t).concat(allocations)
}
