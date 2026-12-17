import { CARRYOVER_INCOME_CATEGORIES } from './constants.js'

const dashboard = { path: '/', label: 'Dashboard' }
const loans = { path: '/loans', label: 'Loans' }
const wallets = { path: '/wallets', label: 'Wallets' }
const carryovers = new Set(CARRYOVER_INCOME_CATEGORIES.map(name => name.toLowerCase()))

// Use the relationship for fees and FX gains. A user can also have a normal
// expense called Transaction Fee. Old linked rows may have been renamed.
function ownerForTransaction(row, loanIds, feeIds) {
  if (row.voo) return dashboard
  const category = String(row.category || '').trim().toLowerCase()
  if (loanIds.has(row.id) || category === 'loan') return loans
  if (feeIds.has(row.id) || category === 'reconciliation') return wallets
  if (carryovers.has(category)) return dashboard
  return null
}

// Project movements into the selected wallet without changing the stored
// direction, which the editor and monthly reports still need.
export function walletActivity(txs, transfers, loanLinks, feeLinks, filter) {
  const loanIds = new Set(loanLinks.flatMap(l => [l.lend_tx_id, l.repay_tx_id]).filter(Boolean))
  const feeIds = new Set([...feeLinks, ...transfers].map(f => f.fee_tx_id).filter(Boolean))
  const rows = []
  for (const t of txs) {
    const source = Number(t.income) > 0 && t.from_account_id === filter
    if (filter === 'none' ? !!t.account_id : filter !== 'all' && t.account_id !== filter && !source) continue
    rows.push({ ...t, source, linkedFee: feeIds.has(t.id), owner: ownerForTransaction(t, loanIds, feeIds) })
  }
  for (const f of transfers) {
    if (filter !== 'all' && f.from_account_id !== filter && f.to_account_id !== filter) continue
    rows.push({
      id: 'transfer-' + f.id, date: f.date, created_at: f.created_at, notes: f.notes,
      category: 'Transfer', account_id: f.to_account_id, from_account_id: f.from_account_id,
      source: f.from_account_id === filter, owner: wallets, transfer: f
    })
  }
  return rows.sort((a, b) => b.date.localeCompare(a.date) ||
    String(b.created_at || '').localeCompare(String(a.created_at || '')) || a.id.localeCompare(b.id))
}

export function isEditedIncome(original, category, activeIncome) {
  return category === original.category ? Number(original.income) > 0 : activeIncome.includes(category)
}

export function openingDateError(wallets, entry) {
  for (const id of [entry.account_id, entry.from_account_id]) {
    if (!id) continue
    const wallet = wallets.find(w => w.id === id)
    if (!wallet) return 'This wallet is unavailable. Refresh and choose a wallet again.'
    if (wallet.opening_date && entry.date < wallet.opening_date) {
      return `${wallet.name} opened on ${wallet.opening_date}. Choose that date or later.`
    }
  }
  return null
}
