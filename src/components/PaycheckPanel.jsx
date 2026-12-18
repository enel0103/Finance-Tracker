import { Link } from 'react-router-dom'
import MariSavings from './MariSavings'
import { formatMoney } from '../lib/ledger'

const usd = amount => formatMoney(amount, 'USD')

export default function PaycheckPanel({ plan, payday, ...props }) {
  return (
    <section aria-label="Current balances" className="card space-y-4 text-sm">
      <h2 className="font-semibold">Today · {plan.as_of}</h2>
      <div className="grid gap-4 md:grid-cols-3">
        <div className="rounded-xl bg-emerald-500/10 p-4 space-y-1">
          <h3 className="font-medium">Maya · Main spending wallet</h3>
          <p className="text-2xl font-bold tabular-nums">{formatMoney(plan.maya_php)} in wallet</p>
          {plan.payday ? <>
            <p>Spent since {plan.payday} · {formatMoney(plan.maya_spent)}</p>
            <p>{formatMoney(Math.abs(plan.maya_remaining))} {plan.maya_remaining < 0 ? 'over budget' : 'left in budget'}</p>
          </> : <p>No Wise salary logged in the past 14 days.</p>}
          <Link className="inline-block underline" to="/budget">Two-week budget · {formatMoney(plan.maya_fortnight_php)}</Link>
        </div>
        <div className="space-y-1">
          <h3 className="font-medium">MariBank · Buffer savings</h3>
          <p className="text-xl font-semibold tabular-nums">{formatMoney(plan.buffer_php)}</p>
          {props.mari?.current && <p className="text-emerald-700 dark:text-emerald-400">{formatMoney(props.mari.available)} available buffer</p>}
          {plan.gcash_php != null && <p>GCash · {formatMoney(plan.gcash_php)}</p>}
        </div>
        <div className="space-y-1">
          <h3 className="font-medium">Wise balances</h3>
          <p className="text-xl font-semibold">{usd(plan.wise_usd)}{plan.wise_php != null && ' · ' + formatMoney(plan.wise_php)}</p>
          <Link className="block underline" to="/transactions">
            {payday ? 'Latest VOO allocation · ' + usd(payday.original_amount) : 'Set VOO allocation'}
          </Link>
          <p>{plan.voo_shortfall_usd > 0
            ? usd(plan.voo_shortfall_usd) + ' to reach ' + usd(plan.voo_target_usd) + ' for GoTrade'
            : 'Check that at least $200 remains after conversion before funding GoTrade.'}</p>
        </div>
      </div>
      {props.mari ? <MariSavings {...props} /> : <p>Could not verify the MariBank split. <button onClick={props.reload} className="underline">Refresh balances</button></p>}
    </section>
  )
}
