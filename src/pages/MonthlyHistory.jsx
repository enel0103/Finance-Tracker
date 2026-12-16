import { useMemo, useState } from 'react'
import { History, TrendingUp, TrendingDown, Wallet, PiggyBank, FileText, Download } from 'lucide-react'
import { formatPeso, monthLabel } from '../lib/utils'
import { planRows, summarize } from '../lib/ledger'
import { paycheckWallets } from '../../supabase/functions/_shared/paycheck.ts'
import { useLedger } from '../lib/useLedger'
import ReportModal, { downloadAllReports } from '../components/ReportModal.jsx'
import { useCategories } from '../contexts/CategoriesContext.jsx'
import { useAuth } from '../contexts/AuthContext.jsx'

export default function MonthlyHistory() {
  const { user } = useAuth()
  const { allIncome, allExpense } = useCategories()
  const { transactions, transfers, kinds, wallets, loading, refreshing, error, reload } = useLedger(user.id)
  const [reportKey, setReportKey] = useState(null)

  // The cards, modal and printable export all use the same completed pages.
  const months = useMemo(() => {
    const map = new Map()
    const bucket = ({ date }) => {
      const key = date.slice(0, 7)
      if (!map.has(key)) {
        const [year, month] = key.split('-').map(Number)
        map.set(key, { key, year, month: month - 1, txs: [], transfers: [] })
      }
      return map.get(key)
    }
    for (const t of transactions) bucket(t).txs.push(t)
    for (const t of transfers) bucket(t).transfers.push(t)
    return Array.from(map.values()).map(m => ({
      ...m, ...summarize(planRows(m.txs, wallets, m.transfers), kinds)
    })).sort((a, b) => b.key.localeCompare(a.key))
  }, [transactions, transfers, wallets, kinds])
  const report = months.find(m => m.key === reportKey)
  const downloadAll = () => downloadAllReports({ months, allIncome, allExpense, kinds, wallets })

  if (error) return <div role="alert" className="card">Could not sync history. <button onClick={reload} className="underline">Retry</button></div>
  if (loading) {
    return <div className="card text-sm text-slate-500">Loading…</div>
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Monthly History</h1>
          <p className="text-sm text-slate-500">Income, spending, saved, and savings rate by month</p>
        </div>
        {months.length > 0 && (
          <button
            onClick={downloadAll}
            disabled={refreshing}
            className="btn bg-emerald-600 text-white hover:bg-emerald-700 text-sm shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            Download all
          </button>
        )}
      </div>

      {months.length === 0 ? (
        <div className="card text-center py-12">
          <History className="w-10 h-10 mx-auto text-slate-400 mb-3" />
          <p className="font-medium">No history yet</p>
          <p className="text-sm text-slate-500 mt-1">
            Add transactions to start building your monthly history.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {months.map((m) => {
            const net = m.left
            const savingsRate = m.earned > 0 ? (m.saved / m.earned) * 100 : 0
            return (
              <div key={`${m.year}-${m.month}`} className="card">
                <div className="flex items-center justify-between mb-4">
                  <h3 className="font-semibold">{monthLabel(m.year, m.month)}</h3>
                  <span
                    className={`pill text-xs ${
                      savingsRate >= 0
                        ? 'bg-income/15 text-income'
                        : 'bg-expense/15 text-expense'
                    }`}
                  >
                    {savingsRate >= 0 ? '+' : ''}{savingsRate.toFixed(1)}%
                  </span>
                </div>

                <div className="space-y-2.5 text-sm">
                  <Row
                    icon={<TrendingUp className="w-3.5 h-3.5 text-income" />}
                    label="Income"
                    value={m.earned}
                    color="text-income"
                  />
                  {m.funding > 0 && (
                    <Row icon={<Wallet className="w-3.5 h-3.5" />} label="Own funds released" value={m.funding} color="text-savings" />
                  )}
                  {m.repaid > 0 && (
                    <Row icon={<Wallet className="w-3.5 h-3.5" />} label="Loans repaid" value={m.repaid} color="text-savings" />
                  )}
                  {m.carried > 0 && (
                    <Row icon={<Wallet className="w-3.5 h-3.5" />} label="Carried in" value={m.carried} color="text-savings" />
                  )}
                  <Row
                    icon={<TrendingDown className="w-3.5 h-3.5 text-expense" />}
                    label="Spending"
                    value={m.spending}
                    color="text-expense"
                  />
                  <Row
                    icon={<PiggyBank className="w-3.5 h-3.5 text-savings" />}
                    label="Saved"
                    value={m.saved}
                    color="text-savings"
                  />
                  {m.adjustments !== 0 && (
                    <Row
                      icon={<FileText className="w-3.5 h-3.5 text-slate-400" />}
                      label="Adjustments"
                      value={m.adjustments}
                      color="text-slate-500"
                    />
                  )}
                  <div className="pt-2 mt-2 border-t border-slate-200 dark:border-slate-800">
                    <Row
                      icon={<PiggyBank className="w-3.5 h-3.5" />}
                      label={paycheckWallets(wallets) ? "Monthly remainder" : "Buffer"}
                      value={net}
                      color={net >= 0 ? 'text-emerald-500' : 'text-expense'}
                      bold
                    />

                  </div>
                </div>

                <div className="mt-4">
                  <div className="text-xs text-slate-500 mb-1.5 flex justify-between">
                    <span>Saved as a share of income</span>
                    <span>{savingsRate.toFixed(1)}%</span>
                  </div>
                  <div className="w-full h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                    <div
                      className={`h-full ${savingsRate >= 0 ? 'bg-income' : 'bg-expense'}`}
                      style={{ width: `${Math.min(100, Math.abs(savingsRate))}%` }}
                    />
                  </div>
                </div>

                <button
                  onClick={() => setReportKey(m.key)}
                  className="btn-ghost w-full mt-4 text-sm justify-center"
                >
                  <FileText className="w-3.5 h-3.5" />
                  View Report
                </button>
              </div>
            )
          })}
        </div>
      )}

      {report && (
        <ReportModal
          txs={report.txs}
          transfers={report.transfers}
          wallets={wallets}
          kinds={kinds}
          year={report.year}
          month={report.month}
          allIncome={allIncome}
          allExpense={allExpense}
          onClose={() => setReportKey(null)}
        />
      )}
    </div>
  )
}

function Row({ icon, label, value, color, bold }) {
  return (
    <div className="flex items-center justify-between">
      <span className="flex items-center gap-1.5 text-slate-500">
        {icon}
        {label}
      </span>
      <span className={`${bold ? 'font-bold' : 'font-medium'} ${color}`}>
        {formatPeso(value)}
      </span>
    </div>
  )
}
