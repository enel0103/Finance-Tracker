import { Outlet, NavLink, useLocation } from 'react-router-dom'
import { LayoutDashboard, Receipt, Wallet, WalletCards, History, Wallet2, LogOut, Settings as SettingsIcon, Bell, HandCoins } from 'lucide-react'
import { useAuth } from '../contexts/AuthContext.jsx'
import { useSyncStatus } from '../lib/useRefresh'

const NAV = [
  { to: '/', label: 'Dashboard', icon: LayoutDashboard },
  { to: '/transactions', label: 'Transactions', icon: Receipt },
  { to: '/budget', label: 'Budget', icon: Wallet },
  { to: '/wallets', label: 'Wallets', icon: WalletCards },
  { to: '/bills', label: 'Bills', icon: Bell },
  { to: '/loans', label: 'Loans', icon: HandCoins },
  { to: '/history', label: 'History', icon: History }
]

// The bottom bar stays five tabs wide. Wallets and History are in the sidebar
// and in the phone header, same place History already lived.
const BOTTOM_PATHS = new Set(['/', '/transactions', '/budget', '/bills', '/loans'])
const BOTTOM_NAV = NAV.filter((item) => BOTTOM_PATHS.has(item.to))
const HEADER_NAV = NAV.filter((item) => !BOTTOM_PATHS.has(item.to))

const headerIconTone = (isActive) =>
  isActive
    ? 'text-emerald-600 dark:text-emerald-400'
    : 'text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800'

export default function Layout() {
  const location = useLocation()
  const title = location.pathname === '/settings'
    ? 'Settings'
    : NAV.find((n) => n.to === location.pathname)?.label || 'Dashboard'
  const { user, signOut } = useAuth()
  const { online, last } = useSyncStatus()

  return (
    <div className="min-h-screen flex">
      {/* Sidebar (desktop) */}
      <aside className="hidden md:flex md:w-64 flex-col border-r border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 sticky top-0 h-screen">
        <div className="px-6 py-6 flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-emerald-500 to-emerald-700 flex items-center justify-center">
            <Wallet2 className="w-5 h-5 text-white" />
          </div>
          <div>
            <div className="font-bold text-slate-900 dark:text-white leading-tight">
              Yutori
            </div>
            <div className="text-xs text-slate-500">Finance Tracker</div>
          </div>
        </div>
        <nav className="px-3 py-2 flex-1 space-y-1">
          {NAV.map(({ to, label, icon: Icon }) => (
            <NavLink
              key={to}
              to={to}
              end={to === '/'}
              className={({ isActive }) =>
                `flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors ${
                  isActive
                    ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400'
                    : 'text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800'
                }`
              }
            >
              <Icon className="w-5 h-5" />
              {label}
            </NavLink>
          ))}
        </nav>
        <div className="p-4 border-t border-slate-200 dark:border-slate-800 space-y-2">
          {user && (
            <NavLink
              to="/settings"
              className={({ isActive }) =>
                `block rounded-lg px-2 py-1.5 -mx-2 transition-colors ${
                  isActive
                    ? 'bg-slate-100 dark:bg-slate-800'
                    : 'hover:bg-slate-100 dark:hover:bg-slate-800'
                }`
              }
            >
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-slate-700 dark:text-slate-200 truncate">
                    {user.user_metadata?.username || user.email?.split('@')[0]}
                  </div>
                  <div className="text-[11px] text-slate-500 truncate" title={user.email}>
                    {user.email}
                  </div>
                </div>
                <SettingsIcon className="w-4 h-4 text-slate-400 flex-shrink-0" />
              </div>
            </NavLink>
          )}
          <button
            onClick={signOut}
            className="w-full flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
          >
            <LogOut className="w-4 h-4" />
            Sign out
          </button>
          <div className="text-[10px] text-slate-400 text-center">
            Built by ENERU
          </div>
        </div>
      </aside>

      {/* Main */}
      <main className="flex-1 flex flex-col min-w-0">
        <header className="md:hidden sticky top-0 z-10 bg-white/80 dark:bg-slate-900/80 backdrop-blur border-b border-slate-200 dark:border-slate-800 px-4 pb-2 pt-[calc(0.5rem_+_env(safe-area-inset-top))] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-emerald-500 to-emerald-700 flex items-center justify-center">
              <Wallet2 className="w-4 h-4 text-white" />
            </div>
            <div className="leading-tight">
              <div className="font-semibold text-sm">Yutori</div>
              <div className="text-[10px] text-slate-500">Finance Tracker</div>
            </div>
          </div>
          <div className="flex items-center gap-1 min-w-0">
            <span className="text-xs text-slate-500 mr-1 truncate">{title}</span>
            {/* Wallets and History don't fit in the 5-tab bottom nav, so phones reach them from here.
                Sign out moved to the Settings page, away from these small icons. */}
            {HEADER_NAV.map(({ to, label, icon: Icon }) => (
              <NavLink
                key={to}
                to={to}
                className={({ isActive }) => `icon-btn ${headerIconTone(isActive)}`}
                aria-label={to === '/history' ? 'Monthly history' : label}
              >
                <Icon className="w-5 h-5" />
              </NavLink>
            ))}
            <NavLink
              to="/settings"
              className={({ isActive }) => `icon-btn ${headerIconTone(isActive)}`}
              aria-label="Settings"
            >
              <SettingsIcon className="w-5 h-5" />
            </NavLink>
          </div>
        </header>

        <div className="flex-1 px-4 md:px-8 py-6 pb-[calc(6rem_+_env(safe-area-inset-bottom))] md:pb-8 max-w-6xl w-full mx-auto">
          {!online ? (
            <div role="status" className="mb-3 text-sm text-amber-600 dark:text-amber-400">
              Offline · Balances may be outdated. Reconnect before saving.
            </div>
          ) : last && location.pathname !== '/settings' ? (
            <p className="mb-2 text-xs text-slate-500 dark:text-slate-400">
              Last sync <time dateTime={last.toISOString()}>{last.toLocaleString('en-PH', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</time>
            </p>
          ) : null}
          <Outlet />
        </div>
      </main>

      {/* Bottom nav (mobile) — five tabs. Wallets and History stay in the header. */}
      <nav className="md:hidden fixed bottom-0 left-0 right-0 z-20 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 pb-[env(safe-area-inset-bottom)]">
        <div className="grid grid-cols-5">
          {BOTTOM_NAV.map(({ to, label, icon: Icon }) => (
            <NavLink
              key={to}
              to={to}
              end={to === '/'}
              className={({ isActive }) =>
                `flex flex-col items-center justify-center py-2 text-[10px] font-medium ${
                  isActive
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-slate-500 dark:text-slate-400'
                }`
              }
            >
              <Icon className="w-5 h-5 mb-0.5" />
              {label}
            </NavLink>
          ))}
        </div>
      </nav>
    </div>
  )
}
