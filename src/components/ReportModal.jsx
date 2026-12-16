import { useMemo, useState } from 'react'
import { FileText, X } from 'lucide-react'
import { formatPeso, monthLabel, todayISO } from '../lib/utils'
import { categoryBg } from '../lib/constants'
import { formatMoney, kindOf, planRows, reportCategory, summarize } from '../lib/ledger'
import { useLedger } from '../lib/useLedger'
import { useAuth } from '../contexts/AuthContext.jsx'
import { monthRange } from '../lib/utils'
import { useCategories } from '../contexts/CategoriesContext.jsx'

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

const PRINT_STYLE = `
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: system-ui, sans-serif; font-size: 13px; color: #1e293b; padding: 32px; }
  h1 { font-size: 20px; font-weight: 700; margin-bottom: 4px; }
  .subtitle { color: #64748b; font-size: 12px; margin-bottom: 24px; }
  .summary { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-bottom: 24px; }
  .summary-card { border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px; }
  .summary-card .slabel { font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em; color: #94a3b8; font-weight: 600; }
  .summary-card .sval { font-size: 18px; font-weight: 700; margin-top: 4px; }
  .income-val { color: #16a34a; }
  .expense-val { color: #dc2626; }
  .savings-val { color: #ca8a04; }
  .adjust-val { color: #64748b; }
  .section { margin-bottom: 24px; }
  .section h2 { font-size: 13px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: #64748b; margin-bottom: 8px; border-bottom: 1px solid #e2e8f0; padding-bottom: 6px; }
  table { width: 100%; border-collapse: collapse; }
  th { text-align: left; font-size: 11px; color: #94a3b8; font-weight: 600; padding: 4px 8px; }
  th.right, td.right { text-align: right; }
  td { padding: 5px 8px; border-bottom: 1px solid #f1f5f9; font-size: 12px; }
  tr.cat-row td { font-weight: 600; background: #f8fafc; }
  tr.entry-row td { color: #475569; padding-left: 20px; }
  .total-row td { font-weight: 700; border-top: 2px solid #e2e8f0; padding-top: 8px; }
  .kind-tag { font-size: 10px; text-transform: uppercase; letter-spacing: 0.04em; color: #64748b; margin-left: 6px; font-weight: 600; }
  .transfer-note { color: #64748b; font-size: 11px; margin: 0 0 8px; }
  .footer { margin-top: 32px; font-size: 10px; color: #94a3b8; text-align: center; }
  .month-block { margin-top: 32px; padding-top: 12px; border-top: 1px solid #e2e8f0; }
`

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[ch]))
}

function formatEntryDate(dateStr) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateStr ?? ''))
  if (!match) return ''
  const monthIdx = Number(match[2]) - 1
  const day = Number(match[3])
  if (monthIdx < 0 || monthIdx > 11 || day < 1) return ''
  return `${SHORT_MONTHS[monthIdx]} ${day}`
}

function formatRate(rate) {
  const n = Number(rate)
  if (!Number.isFinite(n)) return ''
  return n.toFixed(6).replace(/\.?0+$/, '')
}

// Foreign rows show the original amount and rate, then the PHP value.
function formatEntryAmount(entry, phpAmount) {
  const currency = entry.currency || 'PHP'
  if (currency === 'PHP' || entry.original_amount == null || entry.original_amount === '') {
    return formatPeso(phpAmount)
  }
  const rate = entry.fx_rate
  const ratePart = rate != null && rate !== '' ? ` @ ${formatRate(rate)}` : ''
  return `${formatMoney(entry.original_amount, currency)}${ratePart} = ${formatPeso(phpAmount)}`
}

// Income categories ignore kind. Excluded still shows, so adjustments can be hidden.
function rowKind(cat, side, kinds) {
  if (kindOf(cat, kinds) === 'excluded') return 'excluded'
  return side === 'income' ? 'income' : kindOf(cat, kinds)
}

function summaryCards(items) {
  return `<div class="summary grid grid-cols-1 sm:grid-cols-3 gap-2 sm:gap-3 mb-6">${items.map((item) => `
    <div class="summary-card card !p-3 flex items-baseline justify-between gap-2 sm:block min-w-0">
      <div class="slabel text-[10px] uppercase tracking-wide text-slate-400 font-semibold">${esc(item.label)}</div>
      <div class="sval text-lg font-bold sm:mt-1 tabular-nums truncate ${item.cls}">${esc(item.text)}</div>
    </div>`).join('')}
  </div>`
}

function categorySection({ heading, rows, totalLabel, amountClass, side, kinds, phpOfEntry, showPct, pctBase }) {
  if (!rows.length) return ''
  const total = rows.reduce((sum, row) => sum + row.amount, 0)
  const pctOf = (amount) => (pctBase > 0 ? `${((amount / pctBase) * 100).toFixed(1)}%` : '')
  const body = rows.map((row) => `
    <tr class="cat-row bg-slate-50 dark:bg-slate-800/40">
      <td class="py-1.5 px-2 font-semibold" colspan="2">
        <span class="pill text-xs ${categoryBg(row.cat)}">${esc(row.cat)}</span>
        <span class="kind-tag ml-2 text-[10px] uppercase tracking-wide text-slate-400 font-semibold">${esc(rowKind(row.cat, side, kinds))}</span>
        ${showPct ? `<span class="ml-2 text-xs font-medium text-slate-400 tabular-nums">${esc(pctOf(row.amount))}</span>` : ''}
      </td>
      <td class="py-1.5 px-2 text-right font-semibold ${amountClass}">${esc(formatPeso(row.amount))}</td>
    </tr>
    ${row.entries.map((entry) => `
      <tr class="entry-row text-slate-500 dark:text-slate-400">
        <td class="py-1 px-2 pl-5 text-xs">${esc(formatEntryDate(entry.date))}</td>
        <td class="py-1 px-2 text-xs">${esc(entry.notes || '—')}</td>
        <td class="py-1 px-2 text-right text-xs">${esc(formatEntryAmount(entry, phpOfEntry(entry)))}</td>
      </tr>`).join('')}
  `).join('')

  return `<div class="section mb-6">
    <h2 class="text-xs uppercase tracking-wide text-slate-500 font-semibold mb-2 pb-1 border-b border-slate-200 dark:border-slate-700">${esc(heading)}</h2>
    <table class="w-full text-sm">
      <thead>
        <tr class="text-xs text-slate-400">
          <th class="text-left py-1 px-2 font-medium">Category / Date</th>
          <th class="text-left py-1 px-2 font-medium">Notes</th>
          <th class="right text-right py-1 px-2 font-medium">Amount</th>
        </tr>
      </thead>
      <tbody>
        ${body}
        <tr class="total-row border-t-2 border-slate-200 dark:border-slate-700 font-bold">
          <td class="py-2 px-2" colspan="2">${esc(totalLabel)}</td>
          <td class="py-2 px-2 text-right ${amountClass}">${esc(formatPeso(total))}</td>
        </tr>
      </tbody>
    </table>
  </div>`
}

function transfersSection(transfers, wallets) {
  const byId = new Map((wallets || []).map((wallet) => [wallet.id, wallet]))
  const nameOf = (id) => byId.get(id)?.name || 'Unknown wallet'
  const currencyOf = (id) => byId.get(id)?.currency || 'PHP'
  const rows = transfers.slice().sort((a, b) => String(a.date).localeCompare(String(b.date)))
  const body = rows.map((transfer) => {
    const fromCur = currencyOf(transfer.from_account_id)
    const toCur = currencyOf(transfer.to_account_id)
    const fee = Number(transfer.fee_amount) || 0
    const plan = transfer.plan_action === 'save' ? 'Set aside for savings' : transfer.plan_action === 'release' ? 'Released to plan' : ''
    const notes = [plan, transfer.notes, fee > 0 ? `Fee ${formatMoney(fee, fromCur)}` : ''].filter(Boolean).join(' · ') || '—'
    const route = `${nameOf(transfer.from_account_id)} → ${nameOf(transfer.to_account_id)}`
    const amounts = `${formatMoney(transfer.from_amount, fromCur)} → ${formatMoney(transfer.to_amount, toCur)}`
    return `<tr>
      <td class="py-1 px-2 text-xs">${esc(formatEntryDate(transfer.date))}</td>
      <td class="py-1 px-2 text-xs">${esc(route)}</td>
      <td class="right py-1 px-2 text-right text-xs whitespace-nowrap">${esc(amounts)}</td>
      <td class="py-1 px-2 text-xs">${esc(notes)}</td>
    </tr>`
  }).join('')

  return `<div class="section mb-4">
    <h2 class="text-xs uppercase tracking-wide text-slate-500 font-semibold mb-2 pb-1 border-b border-slate-200 dark:border-slate-700">Transfers</h2>
    <p class="transfer-note text-xs text-slate-500 mb-2">Wallet movements appear here. Only transfers marked for the monthly plan change its allocations.</p>
    <div class="overflow-x-auto">
      <table class="w-full text-sm">
        <thead>
          <tr class="text-xs text-slate-400">
            <th class="text-left py-1 px-2 font-medium">Date</th>
            <th class="text-left py-1 px-2 font-medium">From → To</th>
            <th class="right text-right py-1 px-2 font-medium">Amount</th>
            <th class="text-left py-1 px-2 font-medium">Notes</th>
          </tr>
        </thead>
        <tbody>${body}</tbody>
      </table>
    </div>
  </div>`
}

// One month of the finance report. The modal and "Download all" both use this.
export function buildMonthReportHtml({
  txs = [],
  year,
  month,
  allIncome = [],
  allExpense = [],
  kinds = {},
  transfers = null,
  wallets = [],
  showAdjustments = true,
  showTransfers = true,
  view = 'full'
} = {}) {
  const expensesOnly = view === 'expenses'
  const label = monthLabel(year, month)
  const title = expensesOnly ? 'Spending Report' : 'Finance Report'
  const byCategory = Object.create(null)
  const rows = planRows(txs, wallets, transfers || [])
  rows.forEach((tx) => {
    if (expensesOnly && (tx.plan_action || kindOf(tx.category, kinds) !== 'spending')) return
    const cat = reportCategory(tx)
    if (!byCategory[cat]) byCategory[cat] = { income: 0, expense: 0, entries: [] }
    byCategory[cat].income += Number(tx.income) || 0
    byCategory[cat].expense += Number(tx.expense) || 0
    byCategory[cat].entries.push(tx)
  })

  // Active categories first, then anything else that still has money this month.
  const orderedCats = (preferred) => {
    const seen = new Set(preferred || [])
    const extras = Object.keys(byCategory).filter((cat) => !seen.has(cat))
    return [...(preferred || []), ...extras]
  }

  const incomeRows = orderedCats(allIncome)
    .map((cat) => ({
      cat,
      amount: byCategory[cat]?.income || 0,
      entries: (byCategory[cat]?.entries || []).filter((entry) => Number(entry.income) > 0)
    }))
    .filter((row) => row.amount > 0)

  const expenseRows = orderedCats(allExpense)
    .map((cat) => ({
      cat,
      amount: byCategory[cat]?.expense || 0,
      entries: (byCategory[cat]?.entries || []).filter((entry) => Number(entry.expense) > 0)
    }))
    .filter((row) => row.amount > 0)
  if (expensesOnly) expenseRows.sort((a, b) => b.amount - a.amount)

  const hideExcluded = (rows, side) => (
    showAdjustments ? rows : rows.filter((row) => rowKind(row.cat, side, kinds) !== 'excluded')
  )
  const visibleIncome = hideExcluded(incomeRows, 'income')
  const visibleExpense = hideExcluded(expenseRows, 'expense')

  const lines = summarize(rows, kinds)
  const spentAll = expenseRows.reduce((sum, row) => sum + row.amount, 0)
  const shareOf = (amount) => (spentAll > 0 ? `${((amount / spentAll) * 100).toFixed(1)}%` : '')
  // Full-view lines come from summarize() on every row, so the adjustments
  // toggle can hide category rows without changing these totals.
  const summary = expensesOnly
    ? [
        { label: 'Total Spent', text: formatPeso(spentAll), cls: 'text-expense expense-val' },
        { label: 'Categories', text: String(expenseRows.length), cls: '' },
        { label: 'Biggest', text: expenseRows[0] ? `${expenseRows[0].cat} · ${shareOf(expenseRows[0].amount)}` : '—', cls: '' }
      ]
    : [
        { label: 'Income', text: formatPeso(lines.earned), cls: 'text-income income-val' },
        ...(lines.funding ? [{ label: 'Own funds', text: formatPeso(lines.funding), cls: 'text-savings' }] : []),
        ...(lines.repaid ? [{ label: 'Loans repaid', text: formatPeso(lines.repaid), cls: 'text-savings' }] : []),
        ...(lines.carried ? [{ label: 'Carried in', text: formatPeso(lines.carried), cls: 'text-savings' }] : []),
        { label: 'Spending', text: formatPeso(lines.spending), cls: 'text-expense expense-val' },
        { label: 'Saved', text: formatPeso(lines.saved), cls: 'text-savings savings-val' },
        { label: 'Adjustments', text: formatPeso(lines.adjustments), cls: 'text-slate-500 adjust-val' },
        { label: 'Left', text: formatPeso(lines.left), cls: lines.left >= 0 ? 'text-emerald-500 income-val' : 'text-expense expense-val' }
      ]

  const transferHtml = !expensesOnly && Array.isArray(transfers) && showTransfers && transfers.length > 0
    ? transfersSection(transfers, wallets)
    : ''

  let emptyNote = ''
  if (expensesOnly && expenseRows.length === 0) emptyNote = 'No expenses for this month.'
  else if (!expensesOnly && rows.length === 0 && !transferHtml) emptyNote = 'No transactions for this month.'

  return `<h1 style="font-size:20px;font-weight:700">${esc(title)}</h1>
    <div class="subtitle" style="color:#64748b;font-size:12px;margin-bottom:16px">${esc(label)}</div>
    ${summaryCards(summary)}
    ${expensesOnly ? '' : categorySection({
      heading: 'Funds in',
      rows: visibleIncome,
      totalLabel: 'Total funds in',
      amountClass: 'text-income income-val',
      side: 'income',
      kinds,
      phpOfEntry: (entry) => entry.income
    })}
    ${categorySection({
      heading: expensesOnly ? 'Expenses' : 'Expenses & allocations',
      rows: visibleExpense,
      totalLabel: expensesOnly ? 'Total Expenses' : 'Total expenses & allocations',
      amountClass: 'text-expense expense-val',
      side: 'expense',
      kinds,
      phpOfEntry: (entry) => entry.expense,
      showPct: expensesOnly,
      pctBase: spentAll
    })}
    ${transferHtml}
    ${emptyNote ? `<div class="text-sm text-slate-500 text-center py-8">${esc(emptyNote)}</div>` : ''}
    <div class="footer text-xs text-slate-400 text-center mt-6">Generated by Yutori Finance Tracker · ${esc(label)}</div>`
}

export function printReportDocument(title, bodyHtml) {
  const win = window.open('', '_blank')
  if (!win) return
  win.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>${PRINT_STYLE}</style></head><body>${bodyHtml}</body></html>`)
  win.document.close()
  win.focus()
  setTimeout(() => { win.print(); win.close() }, 300)
}

function overviewTable(months, kinds, wallets) {
  const rows = months.map((item) => {
    const lines = summarize(planRows(item.txs, wallets, item.transfers), kinds)
    return `<tr>
      <td class="py-1 px-2">${esc(monthLabel(item.year, item.month))}</td>
      <td class="right py-1 px-2">${esc(formatPeso(lines.earned))}</td>
      <td class="right py-1 px-2">${esc(formatPeso(lines.funding + lines.repaid + lines.carried))}</td>
      <td class="right py-1 px-2">${esc(formatPeso(lines.spending))}</td>
      <td class="right py-1 px-2">${esc(formatPeso(lines.saved))}</td>
      <td class="right py-1 px-2">${esc(formatPeso(lines.adjustments))}</td>
      <td class="right py-1 px-2">${esc(formatPeso(lines.left))}</td>
    </tr>`
  }).join('')

  return `<div class="section">
    <h1 style="font-size:20px;font-weight:700">All reports</h1>
    <div class="subtitle" style="color:#64748b;font-size:12px;margin-bottom:16px">Every month with data, oldest first</div>
    <h2 class="text-xs uppercase tracking-wide text-slate-500 font-semibold mb-2 pb-1 border-b border-slate-200 dark:border-slate-700">Overview</h2>
    <div class="overflow-x-auto">
      <table class="w-full text-sm">
        <thead>
          <tr class="text-xs text-slate-400">
            <th class="text-left py-1 px-2 font-medium">Month</th>
            <th class="right text-right py-1 px-2 font-medium">Income</th>
            <th class="right text-right py-1 px-2 font-medium">Other funds in</th>
            <th class="right text-right py-1 px-2 font-medium">Spending</th>
            <th class="right text-right py-1 px-2 font-medium">Saved</th>
            <th class="right text-right py-1 px-2 font-medium">Adjustments</th>
            <th class="right text-right py-1 px-2 font-medium">Left</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  </div>`
}

// One printable file: overview, then each month's report, oldest first.
export function downloadAllReports({ months = [], allIncome, allExpense, kinds = {}, wallets = [], transfersFailed = false } = {}) {
  const ordered = months.slice().sort((a, b) => a.year - b.year || a.month - b.month)
  const sections = ordered.map((item) => `<div class="month-block">${buildMonthReportHtml({
    txs: item.txs || [],
    year: item.year,
    month: item.month,
    allIncome,
    allExpense,
    kinds,
    wallets,
    transfers: transfersFailed ? null : (item.transfers || []),
    showAdjustments: true,
    showTransfers: true,
    view: 'full'
  })}</div>`).join('')
  printReportDocument(`yutori-all-reports-${todayISO()}`, overviewTable(ordered, kinds, wallets) + sections)
}

// view="expenses" shows only spending, biggest category first with its share
// of the total. The default "full" view is the monthly income + expense report.
export default function ReportModal({ txs, year, month, wallets, transfers, kinds, allIncome, allExpense, onClose, view = 'full' }) {
  const categories = useCategories()
  const label = monthLabel(year, month)
  const expensesOnly = view === 'expenses'
  const [showAdjustments, setShowAdjustments] = useState(true)
  const [showTransfers, setShowTransfers] = useState(true)
  const html = useMemo(() => buildMonthReportHtml({
    txs, year, month, allIncome, allExpense, kinds: kinds ?? categories.kinds,
    wallets, transfers, showAdjustments, showTransfers, view
  }), [txs, year, month, allIncome, allExpense, kinds, categories.kinds, wallets, transfers, showAdjustments, showTransfers, view])
  const hasTransfers = !expensesOnly && transfers.length > 0
  const docTitle = `${expensesOnly ? 'Spending Report' : 'Finance Report'} – ${label}`

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 overflow-y-auto p-4">
      <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl w-full max-w-2xl my-4">
        <div className="flex flex-wrap items-center justify-between gap-3 p-4 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-2 min-w-0">
            <FileText className="w-5 h-5 text-emerald-500" />
            <h2 className="font-semibold">{expensesOnly ? 'Spending' : 'Monthly Report'} — {label}</h2>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {!expensesOnly && <label className="inline-flex items-center gap-1.5 text-xs text-slate-500">
              <input
                type="checkbox"
                className="accent-emerald-600"
                checked={showAdjustments}
                onChange={(e) => setShowAdjustments(e.target.checked)}
              />
              Show adjustments
            </label>}
            {hasTransfers && (
              <label className="inline-flex items-center gap-1.5 text-xs text-slate-500">
                <input
                  type="checkbox"
                  className="accent-emerald-600"
                  checked={showTransfers}
                  onChange={(e) => setShowTransfers(e.target.checked)}
                />
                Show transfers
              </label>
            )}
            <button
              onClick={() => { if (html) printReportDocument(docTitle, html) }}
              disabled={!html}
              className="btn bg-emerald-600 text-white hover:bg-emerald-700 text-sm"
            >
              <FileText className="w-3.5 h-3.5" />
              Download PDF
            </button>
            <button onClick={onClose} className="btn-ghost !p-2" aria-label="Close">
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="p-4 overflow-y-auto max-h-[75vh]">
          <div id="report-print-area" dangerouslySetInnerHTML={{ __html: html }} />
        </div>
      </div>
    </div>
  )
}

// A purchase can draw on allocations from earlier months.
export function TransactionReport({ year, month, onClose, ...props }) {
  const { user } = useAuth()
  const { transactions, transfers, wallets, kinds, loading, error } = useLedger(user.id)
  const { start, end } = monthRange(year, month)
  const within = t => t.date >= start && t.date < end
  if (loading) return <p role="status">Loading report…</p>
  if (error) return <p role="alert">Could not load the report. <button onClick={onClose}>Close</button></p>
  return <ReportModal {...props} onClose={onClose} year={year} month={month} wallets={wallets} kinds={kinds}
    txs={transactions.filter(within)} transfers={transfers.filter(within)} />
}
