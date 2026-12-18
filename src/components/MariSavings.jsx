import { useState } from 'react'
import { supabase } from '../lib/supabase'
import { formatMoney as money } from '../lib/ledger'

const dateLabel = date => new Date(date.length===7 ? date+'-01T00:00:00' : date+'T00:00:00')
  .toLocaleDateString('en-PH',{month:'short',day:date.length===7 ? undefined : 'numeric',year:'numeric'})

export function BufferWarning({mari, wallet, amount, date, today}) {
  if (!mari?.current || wallet!==mari.wallet_id || date!==today || !(Number(amount)>0)) return null
  const excess = Math.round((Number(amount)-mari.available)*100)/100
  const main = Math.round((excess-mari.saved)*100)/100
  return <p role="status" className={'col-span-full text-sm rounded-lg p-3 '+(excess>0?'bg-amber-500/10 text-amber-800 dark:text-amber-300':'bg-emerald-500/10')}>
    {excess<=0 ? money(-excess)+' would remain in your MariBank buffer.' :
      <>This exceeds your available buffer by {money(excess)}. {main>0
        ? 'It would use '+money(Math.min(main,mari.main))+' of main savings.'
        : 'It would leave '+money(mari.saved-excess)+' in current savings.'}
        {Number(amount)>mari.balance && ' This exceeds your wallet balance.'}</>}
  </p>
}

function Movement({period:p}) {
  const fields = [
    ['Starting balance',p.before],['Money in',p.added],['Money out',p.taken],
    ['Net added',p.net],...(p.adjustments ? [['Corrections',p.adjustments]] : []),['Ending balance',p.balance]
  ]
  return <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6 py-3 tabular-nums">
    {fields.map(([label,value])=><div key={label}>
      <dt className="text-xs text-slate-500 dark:text-slate-400">{label}</dt>
      <dd className="font-medium">{money(value)}</dd>
    </div>)}
  </dl>
}

export default function MariSavings({mari:m, userId, reload, refreshing}) {
  const [view,setView] = useState('Paycheck')
  const [editing,setEditing] = useState(null)
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  const current = m.current
  const periods = view==='Paycheck' ? m.cycles : view==='Monthly' ? m.months : [m.all]
  const parts = [
    ['Main savings',m.main,'bg-indigo-500'],
    ['Current savings',m.saved,'bg-emerald-500'],
    ['Available buffer',m.available,'bg-sky-500']
  ]

  async function save(values) {
    setBusy(true)
    setError('')
    try {
      const rows = Object.entries(values).map(([key,value])=>({user_id:userId,key,value:String(value)}))
      const {error} = await supabase.from('settings').upsert(rows,{onConflict:'user_id,key'})
      if (error) throw error
      setEditing(null)
      reload()
    } catch {
      setError('Could not confirm the change. Refresh to check your target and cycle.')
    } finally { setBusy(false) }
  }

  return <section aria-label="MariBank savings" className="space-y-3 border-t border-slate-200 dark:border-slate-800 pt-4">
    <div className="flex flex-wrap gap-2 items-center justify-between">
      <div>
        <h3 className="font-semibold">MariBank savings</h3>
        {current && <p className="text-xs text-slate-500 dark:text-slate-400">
          {dateLabel(current.start)} · {money(current.deposit)} from Wise · {money(current.before)} before deposit
        </p>}
      </div>
      {current && !editing && <button className="btn-ghost text-xs" disabled={refreshing||busy}
        onClick={()=>setEditing(current.id)}>Edit savings target</button>}
    </div>
    {!current && <p>Waiting for a Wise PHP transfer after a Wise USD salary. You can also pick a transfer below.</p>}
    {current && <>
      {m.balance>0 && <div className="flex h-2 overflow-hidden rounded-full" aria-hidden="true">
        {parts.map(([label,value,color])=><div key={label} className={color} style={{width:value/m.balance*100+'%'}} />)}
      </div>}
      <dl className="grid gap-2 sm:grid-cols-3">
        {parts.map(([label,value,color])=><div key={label} className="flex items-center justify-between gap-1 sm:block">
          <dt className="flex items-center gap-2"><span className={'h-2 w-2 rounded-full '+color}/>{label}</dt>
          <dd className="font-semibold tabular-nums sm:text-lg">{money(value)}</dd>
        </div>)}
      </dl>
      <p className="text-xs text-slate-500 dark:text-slate-400">
        Target {money(m.target)} this paycheck · {money(m.recurring)} for future paychecks.
        {' '}Withdrawals use the buffer first. The remaining balance becomes main savings at the next paycheck.
      </p>
      {current.adjustments!==0 && <p className="text-xs">Balance corrections this cycle · {money(current.adjustments)}. Positive net corrections stay in main savings.</p>}
      {(m.saved<m.target || m.main_used>0 || m.balance<0) && <p role="status" className="rounded-lg bg-amber-500/10 p-3">
        {m.saved<m.target && <>Current savings are {money(m.target-m.saved)} below target. </>}
        {m.main_used>0 && <>{money(m.main_used)} of main savings used. </>}
        {m.balance<0 && <>Wallet shortfall {money(-m.balance)}.</>}
      </p>}
      {editing && <form className="rounded-xl bg-slate-500/5 p-3 space-y-3" onSubmit={e=>{
        e.preventDefault()
        if (editing!==current.id || busy || refreshing) return
        const form = new FormData(e.currentTarget)
        const amount = Number(form.get('amount'))
        const values = {['mari:target:'+editing]:amount}
        if (form.has('repeat')) values['mari:default:'+editing] = amount
        save(values)
      }}>
        <label className="block">Savings target for this paycheck (PHP)
          <input className="input mt-1" name="amount" type="number" min="0" max="999999999" step="0.01" required defaultValue={m.target}/>
        </label>
        <label className="flex gap-2"><input name="repeat" type="checkbox"/>Use this amount for future paychecks too</label>
        <p className="text-xs">This only changes the split. No money moves and no expense is added.</p>
        {editing!==current.id && <p role="alert">A new cycle started. Cancel and reopen to edit it.</p>}
        <div className="flex gap-2">
          <button className="btn-primary" disabled={busy||refreshing||editing!==current.id}>Save savings target</button>
          <button type="button" className="btn-ghost" disabled={busy} onClick={()=>setEditing(null)}>Cancel</button>
        </div>
      </form>}
    </>}
    {error && <p role="alert" className="text-expense">{error}</p>}
    <details>
      <summary className="cursor-pointer font-medium py-1">Savings history &amp; cycles</summary>
      <div className="flex flex-wrap gap-1 my-2">
        {['Paycheck','Monthly','All time'].map(v=><button key={v} aria-pressed={view===v}
          className={'px-3 py-1.5 rounded-lg '+(view===v?'bg-slate-800 text-white dark:bg-slate-200 dark:text-slate-900':'bg-slate-500/10')}
          onClick={()=>setView(v)}>{v}</button>)}
      </div>
      <p className="text-xs text-slate-500 dark:text-slate-400">Net added is money in less money out, including transfers. Corrections are separate. All time starts at wallet opening.</p>
      {periods.map((p,i)=><div className="pt-3 border-b border-slate-200 dark:border-slate-800" key={p.id||p.start}>
        <p className="font-medium">{dateLabel(p.start)}{view==='Paycheck' && (i===0?' · Current cycle':' · Until next deposit')}
          {view==='All time' && ' to today'}</p>
        {p.id && <p className="text-xs">Wise deposit {money(p.deposit)} · Target {money(p.target)}</p>}
        <Movement period={p}/>
      </div>)}
      {m.deposits.length>0 && <details className="pt-3">
        <summary className="cursor-pointer font-medium">Manage Wise transfers</summary>
        <p className="text-xs my-2">The first Wise PHP deposit after a Wise USD salary starts a cycle. Change a split deposit or missed payday here. This recalculates history without editing transfers.</p>
        {m.deposits.map(d=><div key={d.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
          <span>{dateLabel(d.date)} · {money(d.amount)}</span>
          <select aria-label={'Cycle for '+d.date+' '+money(d.amount)} className="input max-w-48" value={d.starts?'yes':'no'}
            disabled={busy||refreshing||!!editing} onChange={e=>save({['mari:cycle:'+d.id]:e.target.value})}>
            <option value="yes">Starts paycheck</option><option value="no">Regular deposit</option>
          </select>
        </div>)}
      </details>}
    </details>
  </section>
}
