import { createHash, randomUUID } from 'node:crypto'
import { handle } from './handler.ts'

const tables = { wallet_checks: [], api_keys: [], settings: [], transactions: [], budget: [], bills: [], loans: [], accounts: [], transfers: [], api_write_receipts: [] }
function fake() {
  return { rpc, from(t) {
    const rows = tables[t]
    const st = { op: 'select', filters: [], payload: null, onConflict: null, single: null, order: [], limit: null, start: 0 }
    const run = () => {
      const match = (r) => st.filters.every((f) => f(r))
      let out
      if (st.op === 'select') {
        out = rows.filter(match).map((r) => ({ ...r }))
        for (const { c, asc } of st.order.slice().reverse()) {
          out.sort((a, b) => a[c] === b[c] ? 0 : (a[c] < b[c] ? -1 : 1) * (asc ? 1 : -1))
        }
        out = out.slice(st.start, st.limit == null ? undefined : st.start + st.limit)
      } else if (st.op === 'insert') {
        const arr = Array.isArray(st.payload) ? st.payload : [st.payload]
        out = arr.map((p) => { const r = { id: randomUUID(), created_at: new Date().toISOString(), ...p }; rows.push(r); return { ...r } })
      } else if (st.op === 'update') {
        out = rows.filter(match).map((r) => { Object.assign(r, st.payload); return { ...r } })
      } else if (st.op === 'upsert') {
        const keys = st.onConflict.split(',')
        const arr = Array.isArray(st.payload) ? st.payload : [st.payload]
        out = arr.map((p) => {
          let r = rows.find((x) => keys.every((k) => x[k] === p[k]))
          if (r) Object.assign(r, p); else { r = { id: randomUUID(), ...p }; rows.push(r) }
          return { ...r }
        })
      } else if (st.op === 'delete') {
        out = rows.filter(match)
        for (const r of out) rows.splice(rows.indexOf(r), 1)
      }
      if (st.single === 'maybe') return { data: out[0] ?? null, error: null }
      if (st.single === 'one') return out[0] ? { data: out[0], error: null } : { data: null, error: { message: 'no row' } }
      return { data: out, error: null }
    }
    const b = {
      select() { return b }, insert(p) { st.op = 'insert'; st.payload = p; return b },
      update(p) { st.op = 'update'; st.payload = p; return b }, delete() { st.op = 'delete'; return b },
      upsert(p, o) { st.op = 'upsert'; st.payload = p; st.onConflict = o.onConflict; return b },
      eq(c, v) { st.filters.push((r) => r[c] === v); return b },
      like(c, v) { st.filters.push(r => String(r[c]).startsWith(v.slice(0, -1))); return b },
      neq(c, v) { st.filters.push((r) => r[c] !== v); return b },
      in(c, v) { st.filters.push((r) => v.includes(r[c])); return b },
      is(c, v) { st.filters.push((r) => r[c] === v); return b },
      lt(c, v) { st.filters.push((r) => r[c] < v); return b },
      lte(c, v) { st.filters.push((r) => r[c] <= v); return b },
      gt(c, v) { st.filters.push((r) => r[c] > v); return b },
      gte(c, v) { st.filters.push((r) => r[c] >= v); return b },
      order(c, o) { st.order.push({ c, asc: o?.ascending !== false }); return b },
      range(start, end) { st.start = start; st.limit = end - start + 1; return b },
      limit(n) { st.limit = n; return b },
      maybeSingle() { st.single = 'maybe'; return b }, single() { st.single = 'one'; return b },
      then(res, rej) { return Promise.resolve(run()).then(res, rej) }
    }
    return b
  } }
}
const db = fake()
const sha = (k) => createHash('sha256').update(k).digest('hex')
const A = 'ytr_aaaa', B = 'ytr_bbbb', UA = randomUUID(), UB = randomUUID()
tables.api_keys.push({ id: randomUUID(), user_id: UA, name: 'Bot', key_hash: sha(A) }, { id: randomUUID(), user_id: UB, name: 'Other', key_hash: sha(B) })
tables.settings.push({ user_id: UA, key: 'custom_categories', value: JSON.stringify([{ name: 'Pets', type: 'expense' }, { name: 'Pet Care', type: 'expense' }]) })

const call = async (method, path, body, key = A, headers = {}) => {
  const r = await handle(new Request('http://x/functions/v1/api' + path, { method, headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined }), db)
  return { s: r.status, j: await r.json() }
}

// Minimal client for the API contract tests. The real functions are tested
// against PostgreSQL in test/api-writes.test.mjs.
async function rpc(name, args) {
  if (name === 'reconcile_wallet') {
    const { p_user_id: user_id, p_account_id: account_id, p_date: date, p_actual: actual,
      p_expected, p_fx_rate: fx_rate, p_notes: notes } = args
    const account = tables.accounts.find(w => w.id === account_id && w.user_id === user_id)
    const throughDate = t => t.user_id === user_id && t.date >= account.opening_date && t.date <= date
    let balance = Number(account.opening_balance)
    for (const t of tables.transactions.filter(throughDate)) {
      if (t.account_id === account_id) balance += t.income > 0 ? t.original_amount : -t.original_amount
      if (t.from_account_id === account_id && t.income > 0) balance -= t.original_amount
    }
    for (const t of tables.transfers.filter(throughDate)) {
      if (t.from_account_id === account_id) balance -= t.from_amount
      if (t.to_account_id === account_id) balance += t.to_amount
    }
    if (p_expected != null && p_expected !== Number(balance.toFixed(2))) {
      return { error: { code: 'PT409', message: 'The recorded balance changed.' } }
    }
    const difference = Number((actual - balance).toFixed(2))
    if (difference && !fx_rate) return { error: { code: 'PT400', message: 'Provide an exchange rate.' } }
    await db.from('wallet_checks').insert({ user_id, account_id, statement_date: date, actual, difference })
    if (!difference) return { data: { changed: false, balance: actual } }
    const php = Number((Math.abs(difference) * fx_rate).toFixed(2))
    const { data: transaction } = await db.from('transactions').insert({
      user_id, account_id, date, notes, category: 'Reconciliation', currency: account.currency,
      original_amount: Math.abs(difference), fx_rate,
      income: difference > 0 ? php : 0, expense: difference < 0 ? php : 0
    }).single()
    return { data: { changed: true, balance: actual, difference, transaction } }
  }
  if (name === 'merge_fx_rates') {
    const { p_user_id: user_id, p_rates } = args
    if (!Object.keys(p_rates).length) return { data: null }
    const old = tables.settings.find(r => r.key === 'fx_rates' && r.user_id === user_id)
    const rates = JSON.parse(old?.value || '{}')
    for (const [currency, rate] of Object.entries(p_rates)) {
      if ((rates[currency]?.date || '') <= rate.date) rates[currency] = rate
    }
    return db.from('settings').upsert({ user_id, key: 'fx_rates', value: JSON.stringify(rates) }, { onConflict: 'user_id,key' })
  }
  if (name === 'api_post_entries') {
    const { p_user_id: user_id, p_entries, p_transfer, p_result, p_key, p_hash, p_previous } = args
    if (p_key) {
      const prior = tables.api_write_receipts.find(r => r.user_id === user_id && r.request_id === p_key)
      if (prior) return prior.request_hash === p_hash
        ? { data: prior.result, error: null }
        : { data: null, error: { code: 'PT409', message: 'Request ID was already used.' } }
      tables.api_write_receipts.push({ user_id, request_id: p_key, request_hash: p_hash, result: p_result })
    }
    if (p_previous?.fee_tx_id) {
      await db.from('transactions').delete().eq('id', p_previous.fee_tx_id)
    }
    if (p_previous && !p_transfer) await db.from('transactions').update(p_entries[0]).eq('id', p_previous.id)
    else await db.from('transactions').insert(p_entries)
    if (p_transfer) await db.from('transfers').upsert(p_transfer, { onConflict: 'id' })
    await rpc('merge_fx_rates', args)
    return { data: p_result, error: null }
  }
  throw new Error('Missing mock for RPC ' + name)
}

export { call, tables, A, B, UA, UB, db }
