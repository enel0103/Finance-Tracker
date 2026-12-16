import { useState } from 'react'
import { supabase } from '../lib/supabase'
import { formatMoney, round2 } from '../lib/ledger'
import { categoryBg } from '../lib/constants'
import { vooMode } from '../lib/allocations'

const usd = n => formatMoney(n, 'USD')

function usePreference({ userId, reload }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function save(key, value) {
    setBusy(true)
    setError('')
    try {
      const result = await supabase.from('settings').upsert(
        { user_id: userId, key, value: String(value) }, { onConflict: 'user_id,key' })
      if (result.error) throw result.error
      reload()
      return true
    } catch {
      setError('Could not save. Please try again.')
      return false
    } finally {
      setBusy(false)
    }
  }
  return { save, busy, error }
}

export function VooMode({ settings, today, ...props }) {
  const { save, busy, error } = usePreference(props)
  const tomorrow = new Date(Date.parse(today) + 86400000).toISOString().slice(0, 10)
  const current = vooMode(settings, tomorrow)
  return (
    <div className="card !p-4 flex flex-wrap gap-3 items-center justify-between">
      <div>
        <p className="text-sm font-semibold">VOO · Future Wise paydays</p>
        <p className="text-xs text-slate-500">Applies from {tomorrow}. Edit individual amounts below.</p>
      </div>
      <select aria-label="Future VOO allocations" disabled={busy || props.disabled} className="input !w-auto max-w-full"
        value={current} onChange={e => save('voo:mode:' + tomorrow, e.target.value)}>
        <option value="manual">Manual · choose each time</option>
        <option value="auto">Auto · up to $60</option>
      </select>
      {error && <p role="alert">{error}</p>}
    </div>
  )
}

export function VooAllocation({ entry, desktop, selectMode, ...props }) {
  const { save, busy, error } = usePreference(props)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const { date, expense, original_amount: amount, automatic, limit } = entry
  const label = new Date(date + 'T00:00:00').toLocaleDateString('en-US', {month:'short',day:'numeric'})
  const badges = <span className="flex flex-wrap items-center gap-1.5">
    <span className={'pill ' + categoryBg('Investments')}>Investments</span>
    <span className="pill bg-slate-500/10 text-slate-500">{automatic ? 'Auto' : 'Manual'}</span>
  </span>
  const value = <div className="text-right tabular-nums shrink-0">
    <div className="font-semibold text-expense">{!desktop && amount > 0 && '−'}{formatMoney(expense)}</div>
    <div className="text-xs text-slate-500">{usd(amount)}</div>
  </div>
  const note = amount ? usd(amount) + ' left in Wise USD for VOO' : 'VOO · Nothing set aside'
  const action = !selectMode && <button type="button" className="text-sm text-emerald-600 dark:text-emerald-400 underline"
    disabled={props.disabled || busy} onClick={() => { setDraft(amount ? String(amount) : ''); setEditing(!editing) }}>
    {editing ? 'Cancel' : amount ? 'Edit allocation' : 'Set amount'}
  </button>
  const editor = editing && !selectMode && (
    <form className="space-y-2 text-sm" onSubmit={async e => {
      e.preventDefault()
      if (await save('voo:amount:' + date, round2(draft))) setEditing(false)
    }}>
      <label className="block">VOO amount (USD)
        <input className="input mt-1" type="number" required min="0" max={limit} step="0.01"
          value={draft} onChange={e => setDraft(e.target.value)} />
      </label>
      <p>Up to {usd(limit)} remains from this paycheck. Enter 0 to skip it.</p>
      <p>Budget only · {formatMoney(round2(Number(draft) * entry.fx_rate))}. Your Wise balance stays the same.</p>
      <button disabled={props.disabled || busy} className="btn-primary">Save allocation</button>
      {error && <p role="alert">{error}</p>}
    </form>
  )
  return desktop ? <>
    <tr className="bg-violet-500/5" title="This investment allocation reduces your monthly remainder. The dollars stay in Wise.">
      {selectMode && <td />}
      <td className="px-4 py-3 whitespace-nowrap">{label}</td>
      <td className="px-4 py-3">{badges}</td>
      <td className="px-4 py-3 text-right text-income">—</td>
      <td className="px-4 py-3 text-right">{value}</td>
      <td className="px-4 py-3 text-slate-500">{note}</td>
      <td className="px-4 py-3 text-right">{action}</td>
    </tr>
    {editor && <tr><td colSpan={6} className="p-4">{editor}</td></tr>}
  </> : (
    <li className="p-4 space-y-2 bg-violet-500/5">
      <div className="flex items-start justify-between gap-2">{badges}{value}</div>
      <p className="text-xs text-slate-500">{note}</p>
      <div className="flex justify-between items-center text-xs text-slate-500">{label}{action}</div>
      {editor}
    </li>
  )
}
