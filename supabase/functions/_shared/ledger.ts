// Pure calculations shared by the browser and both reporting paths of the API.
// IDs on wallet movements remain in their source tables. Plan rows are never posted.
type Row = Record<string, any>
export const DEFAULT_CATEGORY_KINDS: Record<string, string> = {
  Savings: 'savings', Investments: 'savings', 'Emergency Fund': 'savings',
  'Future Wants': 'savings', Reconciliation: 'excluded'
}
export const CARRYOVER = ['Buffer Carryover', 'Cash on Hand']
export const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100

export function storedRate(input: unknown) {
  const n = Number(input)
  return Number.isFinite(n) && n > 0 && n <= 1e6 ? Math.round(n * 1e6) / 1e6 : 0
}

// The stated fee comes out of the amount sent before conversion. Keep it
// separate when deriving the deal's rate in PHP per unit of foreign currency.
export function dealRate(from: string, to: string, sent: number, received: number, fee: number) {
  const net = round2(sent - fee)
  if (!(net > 0) || !(received > 0)) return null
  if (from !== 'PHP' && to === 'PHP') return { currency: from, rate: received / net }
  if (from === 'PHP' && to !== 'PHP') return { currency: to, rate: net / received }
  return null
}

// Positive is the total loss including fees. Negative is a net gain.
export function transferGapPhp({ fromAmount, toAmount, fromCur, toCur, bookRate, toRate = 1 }: {
  fromAmount: number; toAmount: number; fromCur: string; toCur: string; bookRate: number; toRate?: number
}) {
  const fromPhp = fromCur === 'PHP' ? Number(fromAmount) : Number(fromAmount) * Number(bookRate)
  const toPhpVal = toCur === 'PHP' ? Number(toAmount) : Number(toAmount) * Number(toRate)
  return round2(fromPhp - toPhpVal)
}

export function kindOf(category: string, kinds: Record<string,string> = {}) {
  if (Object.hasOwn(kinds, category)) return kinds[category]
  return Object.hasOwn(DEFAULT_CATEGORY_KINDS, category) ? DEFAULT_CATEGORY_KINDS[category] : 'spending'
}

// Keep the stored category on the underlying entry, including when it was
// entered as Salary. Only group the funds differently in reports.
export function reportCategory(row: Row) {
  if (row.from_account_id && row.income > 0) return 'Own funds released'
  return row.category || 'Misc'
}

export function isSavingsAdjustment(tx: Row, ids: Set<string>) {
  return String(tx?.category || '').trim().toLowerCase() === 'reconciliation'
    && (tx.reconciliation_kind != null ? tx.reconciliation_kind === 'savings' : ids.has(tx.account_id))
}

export function planRows(transactions: Row[], wallets: Row[], transfers: Row[] = []): Row[] {
  const savings = new Set(wallets.filter(w => w.kind === 'savings').map(w => w.id))
  const rows = transactions.filter(tx => !isSavingsAdjustment(tx, savings))
  for (const tr of transfers) {
    if (tr.plan_action !== 'save' && tr.plan_action !== 'release') continue
    const saving = tr.plan_action === 'save'
    // The existing fee row accounts for the difference between the two legs.
    const amount = Number(saving ? tr.to_amount : tr.from_amount)
    rows.push({
      transfer_id: tr.id, plan_action: tr.plan_action, date: tr.date, notes: tr.notes,
      category: saving ? 'Savings' : 'Released from savings',
      currency: 'PHP', original_amount: amount, fx_rate: 1,
      expense: saving ? amount : 0, income: saving ? 0 : amount
    })
  }
  return rows
}

// Keep the existing income total compatible. Expose the split so that a top-up
// can fund the plan without being presented as new earnings.
export function summarize(rows: Row[], kinds: Record<string,string> = {}) {
  const out = { income: 0, earned: 0, funding: 0, repaid: 0, carried: 0, spending: 0, saved: 0, adjustments: 0, left: 0 }
  for (const row of rows) {
    const inc = Number(row.income) || 0
    const exp = Number(row.expense) || 0
    const kind = row.plan_action === 'save' ? 'savings' : row.plan_action === 'release' ? 'income' : kindOf(row.category, kinds)
    if (kind === 'excluded') { out.adjustments += exp - inc; continue }
    out.income += inc
    if (CARRYOVER.includes(row.category)) out.carried += inc
    else if (row.from_account_id || row.plan_action === 'release' || row.category === 'EF withdrawal') out.funding += inc
    else if (row.category === 'Loan') out.repaid += inc
    else out.earned += inc
    if (kind === 'savings') out.saved += exp
    else out.spending += exp
  }
  out.left = out.income - out.spending - out.saved - out.adjustments
  for (const key of Object.keys(out) as (keyof typeof out)[]) out[key] = round2(out[key])
  return out
}

export function bufferSummary(rows: Row[], year: number, month: number) {
  const selected = year * 12 + month
  let unclaimed = 0, claimed = 0, lastMonth = 0
  for (const row of rows) {
    const index = Number(row.date.slice(0,4)) * 12 + Number(row.date.slice(5,7)) - 1
    const carry = CARRYOVER.includes(row.category) ? Number(row.income) || 0 : 0
    const net = (Number(row.income) || 0) - (Number(row.expense) || 0)
    // Each prior month's unclaimed money plus its remaining claimed money
    // equals the cumulative net of actual flows, excluding carryover credits.
    if (index < selected) unclaimed += net - carry
    if (index === selected - 1) lastMonth += net
    if (index === selected) claimed += carry
  }
  return { availableFromPast: Math.max(0,round2(unclaimed - claimed)),
    lastMonth: round2(lastMonth), selectedClaimed: round2(claimed) }
}
