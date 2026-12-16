import { useEffect, useState } from 'react'
import { Routes, Route, Navigate } from 'react-router-dom'
import Layout from './components/Layout.jsx'
import Dashboard from './pages/Dashboard.jsx'
import Transactions from './pages/Transactions.jsx'
import BudgetPlan from './pages/BudgetPlan.jsx'
import MonthlyHistory from './pages/MonthlyHistory.jsx'
import Login from './pages/Login.jsx'
import Settings from './pages/Settings.jsx'
import Bills from './pages/Bills.jsx'
import Loans from './pages/Loans.jsx'
import Wallets from './pages/Wallets.jsx'
import { ensureSeed } from './lib/seed.js'
import { useAuth } from './contexts/AuthContext.jsx'
import { CategoriesProvider } from './contexts/CategoriesContext.jsx'

export default function App() {
  const { user, loading } = useAuth()
  const [seeded, setSeeded] = useState(null)
  const userId = user?.id

  useEffect(() => {
    let active = true
    if (userId) ensureSeed(userId).finally(() => { if (active) setSeeded(userId) })
    return () => { active = false }
  }, [userId])

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center text-slate-400">
        Loading…
      </div>
    )
  }

  if (!user) {
    return <Login />
  }

  if (seeded !== userId) {
    return (
      <div className="min-h-screen flex items-center justify-center text-slate-400">
        Setting up your account…
      </div>
    )
  }

  return (
    <CategoriesProvider key={userId}>
      <Routes>
        <Route element={<Layout />}>
          <Route path="/" element={<Dashboard />} />
          <Route path="/transactions" element={<Transactions />} />
          <Route path="/budget" element={<BudgetPlan />} />
          <Route path="/history" element={<MonthlyHistory />} />
          <Route path="/bills" element={<Bills />} />
          <Route path="/loans" element={<Loans />} />
          <Route path="/wallets" element={<Wallets />} />
          <Route path="/settings" element={<Settings />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </CategoriesProvider>
  )
}
