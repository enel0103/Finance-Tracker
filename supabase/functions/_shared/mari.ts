import { paycheckWallets } from './paycheck.ts'

type Row = Record<string, any>
const cents = (v: unknown) => Math.round(Number(v || 0) * 100)
const php = (v: number) => v / 100
const day = (r: Row) => String(r.date).slice(0,10)

// Legacy transaction timestamps have no offset but were recorded in UTC.
// Preserve microseconds when ordering same-day movements against transfers.
function stamp(r: Row) {
  const value = String(r.created_at || '')
  if (!value) return ''
  const utc = /(?:Z|[+-]\d\d:\d\d)$/.test(value) ? value : value + 'Z'
  return new Date(utc).toISOString().slice(0,19) + (value.match(/\.(\d+)/)?.[1] || '').padEnd(6,'0')
}

type Movement = {date:string, time:string, id:string, amount:number, correction:boolean, wise:boolean, salary:boolean}
function period(start:string, before:number) {
  return {start, before, added:0, taken:0, adjustments:0}
}
function summary(p:ReturnType<typeof period>) {
  const net = p.added - p.taken
  return {start:p.start, before:php(p.before), added:php(p.added), taken:php(p.taken),
    adjustments:php(p.adjustments), net:php(net), balance:php(p.before+net+p.adjustments)}
}

// Replay native wallet activity, never the budget-only VOO or plan rows.
export function mariSavings(wallets:Row[], entries:Row[], transfers:Row[], today:string, prefs:Row = {}) {
  const roles = paycheckWallets(wallets)
  if (!roles || roles.hub.opening_date > today) return null
  const {hub,usd,php:wise} = roles
  const movements:Movement[] = []
  function add(row:Row, amount:number, correction=false, fromWise=false, salary=false) {
    const date = day(row)
    if (date > today || date < hub.opening_date) return
    movements.push({date,time:stamp(row),id:row.id,amount,correction,wise:fromWise,salary})
  }
  for (const t of entries) {
    const income = Number(t.income)>0
    if (income && !t.from_account_id && t.category==='Salary' && t.account_id===usd.id && day(t)>=usd.opening_date) {
      add(t,0,false,false,true)
    }
    const amount = cents(t.original_amount)
    if (t.account_id===hub.id) add(t,income ? amount : -amount,t.category==='Reconciliation')
    if (income && t.from_account_id===hub.id) add(t,-amount)
  }
  for (const f of transfers) {
    if (f.from_account_id===hub.id) add(f,-cents(f.from_amount))
    if (f.to_account_id===hub.id) add(f,cents(f.to_amount),false,!!wise && f.from_account_id===wise.id)
  }
  // A salary can be dictated after its transfer. Match by posting date,
  // while ordering the actual MariBank debits and credits by creation time.
  movements.sort((a,b)=>a.date.localeCompare(b.date) || Number(b.salary)-Number(a.salary) ||
    a.time.localeCompare(b.time) || Number(b.wise)-Number(a.wise) || a.id.localeCompare(b.id))

  let balance = cents(hub.opening_balance)
  const total = period(hub.opening_date,balance)
  const months = new Map<string,ReturnType<typeof period>>()
  const cycles: Array<ReturnType<typeof period> & {id:string,deposit:number,target:number}> = []
  const deposits: Array<{id:string,date:string,amount:number,starts:boolean}> = []
  let salary = ''
  let lastSalary = ''
  let recurring = 450000
  const target = (key:string, fallback:number) => {
    const value = prefs[key]
    return value != null && value !== '' && Number.isFinite(Number(value)) && Number(value)>=0 ? cents(value) : fallback
  }
  for (const m of movements) {
    if (m.salary) {
      if (m.date !== lastSalary) salary = m.date
      continue
    }
    if (m.wise) {
      const mode = prefs['mari:cycle:'+m.id]
      const starts = mode === 'yes' || (mode !== 'no' && !!salary)
      deposits.push({id:m.id,date:m.date,amount:php(m.amount),starts})
      if (starts) {
        lastSalary = salary || m.date
        salary = ''
        recurring = target('mari:default:'+m.id,recurring)
        cycles.push({...period(m.date,balance),id:m.id,deposit:php(m.amount),
          target:php(target('mari:target:'+m.id,recurring))})
      }
    }
    const month = m.date.slice(0,7)
    if (!months.has(month)) months.set(month,period(month,balance))
    for (const p of [total,months.get(month),cycles.at(-1)]) {
      if (!p) continue
      if (m.correction) p.adjustments += m.amount
      else if (m.amount>0) p.added += m.amount
      else p.taken -= m.amount
    }
    balance += m.amount
  }
  if (balance !== cents(hub.balance)) return null
  const current = cycles.at(-1)
  // Corrections are neither spending nor paycheck deposits. Protect positive
  // adjustments, but never let an unexplained loss create extra spending room.
  const baseline = current ? Math.max(0,current.before + Math.max(0,current.adjustments)) : Math.max(0,balance)
  const main = Math.min(baseline,Math.max(0,balance))
  const saved = Math.min(cents(current?.target),Math.max(0,balance-main))
  const history = cycles.reverse().map(p=>({...summary(p),id:p.id,deposit:p.deposit,target:p.target}))
  const month = today.slice(0,7)
  if (!months.has(month)) months.set(month,period(month,balance))
  return {
    wallet_id:hub.id, balance:php(balance), main:php(main), saved:php(saved),
    available:php(Math.max(0,balance-main-saved)), main_used:php(baseline-main),
    target:current?.target ?? php(recurring), recurring:php(recurring),
    current:history[0] ?? null, cycles:history, months:[...months.values()].reverse().map(summary),
    all:summary(total), deposits:deposits.reverse()
  }
}
