import { createHash, randomUUID } from 'node:crypto'
import { handle } from './handler.ts'

const tables = { api_keys: [], settings: [], transactions: [], budget: [], bills: [], loans: [], accounts: [], transfers: [] }
function fake() {
  return { from(t) {
    const rows = tables[t]
    const st = { op: 'select', filters: [], payload: null, onConflict: null, single: null, order: null, limit: null }
    const run = () => {
      const match = (r) => st.filters.every((f) => f(r))
      let out
      if (st.op === 'select') {
        out = rows.filter(match).map((r) => ({ ...r }))
        if (st.order) out.sort((a, b) => (a[st.order.c] < b[st.order.c] ? -1 : 1) * (st.order.asc ? 1 : -1))
        if (st.limit) out = out.slice(0, st.limit)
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
      neq(c, v) { st.filters.push((r) => r[c] !== v); return b },
      in(c, v) { st.filters.push((r) => v.includes(r[c])); return b },
      is(c, v) { st.filters.push((r) => r[c] === v); return b },
      lt(c, v) { st.filters.push((r) => r[c] < v); return b },
      lte(c, v) { st.filters.push((r) => r[c] <= v); return b },
      gt(c, v) { st.filters.push((r) => r[c] > v); return b },
      gte(c, v) { st.filters.push((r) => r[c] >= v); return b },
      order(c, o) { st.order = { c, asc: o?.ascending !== false }; return b }, limit(n) { st.limit = n; return b },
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

let pass = 0, fail = 0
const ok = (c, m) => { c ? pass++ : (fail++, console.log('FAIL:', m)) }
const call = async (method, path, body, key = A) => {
  const r = await handle(new Request('http://x/functions/v1/api' + path, { method, headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }), db)
  return { s: r.status, j: await r.json() }
}

let r = await call('POST', '/transactions', { items: [{ category: 'Food', amount: 100, date: '2026-11-01', notes: 'lunch' }, { category: 'Pets', amount: 50, date: '2026-11-02' }] })
ok(r.s === 201, 'post tx'); const [t1, t2] = r.j.transactions
// {items:[...]} with no currency and no account: old fields stay, PHP amount is the expense column.
ok(Array.isArray(r.j.transactions) && t1.amount === 100 && t1.type === 'expense' && t1.category === 'Food' && t1.date === '2026-11-01' && t1.notes === 'lunch (via Bot)', 'batch old shape ' + JSON.stringify(t1))
ok(t2.amount === 50 && t2.type === 'expense' && t2.category === 'Pets' && t2.date === '2026-11-02', 'batch old amount')
ok(tables.transactions.find((x) => x.id === t1.id).income === 0 && tables.transactions.find((x) => x.id === t1.id).expense === 100, 'batch php columns')
ok(tables.transactions.find((x) => x.id === t2.id).income === 0 && tables.transactions.find((x) => x.id === t2.id).expense === 50, 'batch php columns 2')
r = await call('PATCH', '/transactions/' + t1.id, { amount: 250 })
ok(r.s === 200 && r.j.before.amount === 100 && r.j.after.amount === 250, 'amount edit ' + JSON.stringify(r.j))
ok(r.j.after.notes === 'lunch (via Bot) (edited via Bot)', 'tag ' + r.j.after.notes)
r = await call('PATCH', '/transactions/' + t1.id, { date: '2026-11-05', category: 'Salary' })
ok(r.s === 200 && r.j.after.type === 'income' && r.j.after.amount === 250 && r.j.after.date === '2026-11-05', 'cat/date edit ' + JSON.stringify(r.j))
ok((r.j.after.notes.match(/edited via/g) || []).length === 1, 'no stacked tag')
const row = tables.transactions.find((x) => x.id === t1.id); ok(row.expense === 0 && row.income === 250, 'columns flipped')
r = await call('PATCH', '/transactions/' + t1.id, { notes: 'new text (edited via Bot)' })
ok(r.j.after.notes === 'new text (edited via Bot)', 'notes edit ' + r.j.after.notes)
r = await call('PATCH', '/transactions/' + t1.id, { foo: 1 }); ok(r.s === 400, 'unknown field')
r = await call('PATCH', '/transactions/' + t1.id, {}); ok(r.s === 400, 'empty')
r = await call('PATCH', '/transactions/' + t1.id, { amount: -5 }); ok(r.s === 400, 'bad amount')
r = await call('PATCH', '/transactions/' + t1.id, { date: '2026-13-40' }); ok(r.s === 400, 'bad date')
r = await call('PATCH', '/transactions/' + t1.id, { category: 'Nope' }); ok(r.s === 400, 'bad cat')
r = await call('PATCH', '/transactions/' + t1.id, { amount: 1 }, B); ok(r.s === 404, 'other user 404 ' + r.s)
ok(tables.transactions.find((x) => x.id === t1.id).income === 250, 'other user did not change row')
r = await call('PATCH', '/transactions/' + randomUUID(), { amount: 1 }); ok(r.s === 404, 'missing 404')
tables.transactions.push({ id: randomUUID(), user_id: UA, category: 'Loan', expense: 5, income: 0, date: '2026-11-01' })
r = await call('PATCH', '/transactions/' + tables.transactions.at(-1).id, { amount: 9 }); ok(r.s === 409, 'loan tx 409')

await call('PUT', '/budget', { category: 'Pets', amount: 300 })
r = await call('PATCH', '/categories/Pets', { name: 'Pet Care' }); ok(r.s === 409, 'dup rename 409')
r = await call('PATCH', '/categories/pets', { name: 'food' }); ok(r.s === 409, 'dup default 409')
r = await call('PATCH', '/categories/Food', { name: 'X' }); ok(r.s === 400, 'built-in 400')
r = await call('PATCH', '/categories/Ghost', { name: 'X' }); ok(r.s === 404, 'unknown 404')
r = await call('PATCH', '/categories/Pets', { name: 'Pets', type: 'income' }); ok(r.s === 400, 'type change refused')
r = await call('PATCH', '/categories/Pets', { name: 'Animals' })
ok(r.s === 200 && r.j.after.name === 'Animals' && r.j.updated.transactions === 1 && r.j.updated.budget === 1, 'rename ' + JSON.stringify(r.j))
ok(tables.transactions.find((x) => x.id === t2.id).category === 'Animals', 'tx renamed')
ok(tables.budget[0].category === 'Animals', 'budget renamed')
ok(JSON.parse(tables.settings[0].value).some((c) => c.name === 'Animals'), 'settings renamed')
r = await call('GET', '/categories'); ok(r.j.expense.includes('Animals') && !r.j.expense.includes('Pets'), 'GET cats')
r = await call('PATCH', '/categories/Animals', { name: 'Zoo' }, B); ok(r.s === 404, 'cat other user 404')
r = await call('PATCH', '/categories/Pet%20Care', { name: 'Pet Care 2' }); ok(r.s === 200, 'encoded name')

r = await call('POST', '/bills', { name: 'Rent', due_day: 5, amount: '12,000' })
ok(r.s === 201 && r.j.bills[0].amount === 12000 && r.j.bills[0].remind_days_before === 3 && r.j.bills[0].notes === '(via Bot)', 'post bill ' + JSON.stringify(r.j))
const bid = r.j.bills[0].id
r = await call('POST', '/bills', { name: 'X', due_day: 32 }); ok(r.s === 400, 'due 32')
r = await call('POST', '/bills', { name: 'X', due_day: 0 }); ok(r.s === 400, 'due 0')
r = await call('POST', '/bills', { name: 'X' }); ok(r.s === 400, 'due missing')
r = await call('POST', '/bills', { name: '', due_day: 3 }); ok(r.s === 400, 'name missing')
r = await call('POST', '/bills', { name: 'X', due_day: 3, amount: -1 }); ok(r.s === 400, 'neg amount')
r = await call('POST', '/bills', { name: 'X', due_day: 3, bogus: 1 }); ok(r.s === 400, 'unknown field bill')
r = await call('POST', '/bills', { items: [{ name: 'Net', due_day: 10 }, { name: 'Bad', due_day: 99 }] }); ok(r.s === 400 && tables.bills.length === 1, 'batch atomic')
r = await call('PATCH', '/bills/' + bid, { due_day: 20, amount: null, is_active: false })
ok(r.s === 200 && r.j.before.due_day === 5 && r.j.after.due_day === 20 && r.j.after.amount === null && r.j.after.is_active === false, 'patch bill ' + JSON.stringify(r.j))
r = await call('PATCH', '/bills/' + bid, { due_day: 40 }); ok(r.s === 400, 'patch bad due')
r = await call('PATCH', '/bills/' + bid, { x: 1 }); ok(r.s === 400, 'patch unknown')
r = await call('PATCH', '/bills/' + bid, { due_day: 3 }, B); ok(r.s === 404, 'bill other user 404')
r = await call('GET', '/bills'); ok(r.j.bills.length === 1 && r.j.bills[0].remind_days_before === 3, 'get bills')

for (const p of ['/transactions/' + t1.id, '/bills/' + bid, '/categories/Pets', '/loans/' + randomUUID(), '/transactions']) {
  r = await call('DELETE', p); ok(r.s === 405 || r.s === 404, 'delete ' + p); ok(r.s !== 200, 'delete not 200')
}
ok(tables.transactions.some((x) => x.id === t1.id) && tables.bills.length === 1, 'rows survived DELETE')
r = await call('GET', '/'); ok(r.j.endpoints.some((e) => /PATCH \/transactions/.test(e)), 'endpoints list')
r = await call('GET', '/loans'); ok(r.s === 200, 'loans still works')

// Single object, no currency and no account (no wallet named Cash): same 201 array, PHP amount.
r = await call('POST', '/transactions', { category: 'Food', amount: 80, date: '2026-03-15', notes: 'solo' })
ok(r.s === 201 && Array.isArray(r.j.transactions) && r.j.transactions.length === 1, 'single array ' + r.s)
ok(r.j.transactions[0].amount === 80 && r.j.transactions[0].type === 'expense' && r.j.transactions[0].category === 'Food' && r.j.transactions[0].date === '2026-03-15' && r.j.transactions[0].notes === 'solo (via Bot)', 'single old fields ' + JSON.stringify(r.j.transactions[0]))
let stored = tables.transactions.find((x) => x.id === r.j.transactions[0].id)
ok(stored.income === 0 && stored.expense === 80, 'single php expense')
r = await call('POST', '/transactions', { category: 'Salary', amount: 90, date: '2026-03-18' })
ok(r.s === 201 && r.j.transactions.length === 1 && r.j.transactions[0].amount === 90 && r.j.transactions[0].type === 'income', 'single income shape')
stored = tables.transactions.find((x) => x.id === r.j.transactions[0].id)
ok(stored.income === 90 && stored.expense === 0, 'single php income')

r = await call('GET', '/accounts')
ok(r.s === 200 && Array.isArray(r.j.wallets) && r.j.wallets.length === 0 && r.j.totals.php_total === 0 && r.j.totals.savings_php_total === 0 && r.j.totals.is_estimate === false, 'accounts empty ' + JSON.stringify(r.j))
r = await call('POST', '/accounts', { name: 'GCash' })
ok(r.s === 201 && r.j.account.name === 'GCash' && r.j.account.currency === 'PHP' && r.j.account.kind === 'spending' && r.j.account.balance === 0 && r.j.account.php_estimate === 0, 'post account ' + JSON.stringify(r.j))
r = await call('GET', '/accounts')
ok(r.s === 200 && r.j.wallets.length === 1 && r.j.wallets[0].name === 'GCash' && r.j.totals.php_total === 0 && r.j.totals.savings_php_total === 0, 'accounts totals ' + JSON.stringify(r.j.totals))
r = await call('POST', '/accounts', { name: 'gcash' })
ok(r.s === 409, 'dup wallet ' + r.s + ' ' + JSON.stringify(r.j))
ok(tables.accounts.filter((a) => String(a.name).toLowerCase() === 'gcash').length === 1, 'dup wallet not stored')

r = await call('POST', '/transactions', { category: 'Food', amount: 10, currency: 'USD', date: '2026-03-16' })
ok(r.s === 400, 'usd needs fx ' + JSON.stringify(r.j))
ok(!tables.transactions.some((x) => x.date === '2026-03-16'), 'usd without fx not stored')

// round2(10 * 60) = 600. Food is an expense, so that PHP figure is stored in expense and income stays 0.
r = await call('POST', '/transactions', { category: 'Food', amount: 10, currency: 'USD', fx_rate: 60, date: '2026-03-17' })
ok(r.s === 201 && r.j.transactions[0].amount === 600 && r.j.transactions[0].amount_php === 600 && r.j.transactions[0].original_amount === 10 && r.j.transactions[0].currency === 'USD' && r.j.transactions[0].fx_rate === 60, 'usd response ' + JSON.stringify(r.j.transactions[0]))
stored = tables.transactions.find((x) => x.id === r.j.transactions[0].id)
ok(stored.income === 0 && stored.expense === 600 && stored.original_amount === 10 && stored.currency === 'USD' && stored.fx_rate === 60, 'usd stored ' + JSON.stringify(stored))

r = await call('POST', '/accounts', { name: 'Wise', currency: 'USD', opening_date: '2026-07-01' })
ok(r.s === 201 && r.j.account.currency === 'USD', 'wise wallet ' + JSON.stringify(r.j.account))
const wiseId = r.j.account.id
r = await call('POST', '/accounts', { name: 'BPI', currency: 'PHP', opening_date: '2026-07-01' })
ok(r.s === 201 && r.j.account.currency === 'PHP', 'bpi wallet')
const bpiId = r.j.account.id
r = await call('POST', '/transactions', { category: 'Salary', amount: 320, currency: 'USD', fx_rate: 63.97, account: 'Wise', date: '2026-07-02' })
ok(r.s === 201 && r.j.transactions[0].currency === 'USD' && r.j.transactions[0].original_amount === 320, 'wise income ' + JSON.stringify(r.j.transactions[0]))
r = await call('POST', '/transfers', { from: 'Wise', to: 'BPI', from_amount: 260, to_amount: 16500, date: '2026-07-03' })
ok(r.s === 201 && r.j.transfer.from === 'Wise' && r.j.transfer.to === 'BPI' && r.j.transfer.from_amount === 260 && r.j.transfer.to_amount === 16500, 'transfer ' + JSON.stringify(r.j.transfer))
ok(tables.transfers.some((t) => t.from_account_id === wiseId && t.to_account_id === bpiId && t.from_amount === 260 && t.to_amount === 16500), 'transfer row')
// gap = round2(260 * bookRate - 16500). bookRate is Wise avg_in_rate = (320 * 63.97) / 320 = 63.97, so 132.20.
ok(r.j.gap && r.j.gap.category === 'Transaction Fee' && r.j.gap.type === 'expense' && r.j.gap.amount === 132.2, 'gap ' + JSON.stringify(r.j.gap))
stored = r.j.gap ? tables.transactions.find((x) => x.id === r.j.gap.id) : null
ok(stored && stored.category === 'Transaction Fee' && stored.expense === 132.2 && stored.income === 0 && stored.account_id == null, 'gap row ' + JSON.stringify(stored))
ok(!!stored && tables.transfers.some((t) => t.fee_tx_id === stored.id), 'gap linked')

// 2026-04 only: Salary 1000 PHP, Food 200 PHP (spending), Savings 100 PHP (saved), Salary 10 USD at 60 (= 600 PHP).
// PHP totals: income 1600, expenses 300, left 1300. breakdown.left matches. by_currency sums original amounts.
r = await call('POST', '/transactions', { category: 'Salary', amount: 1000, date: '2026-04-01' })
ok(r.s === 201 && r.j.transactions[0].amount === 1000 && r.j.transactions[0].type === 'income', 'apr salary')
r = await call('POST', '/transactions', { category: 'Food', amount: 200, date: '2026-04-02' })
ok(r.s === 201 && r.j.transactions[0].amount === 200, 'apr food')
r = await call('POST', '/transactions', { category: 'Savings', amount: 100, date: '2026-04-03' })
ok(r.s === 201 && r.j.transactions[0].amount === 100, 'apr savings')
r = await call('POST', '/transactions', { category: 'Salary', amount: 10, currency: 'USD', fx_rate: 60, date: '2026-04-04' })
ok(r.s === 201 && r.j.transactions[0].amount === 600 && r.j.transactions[0].original_amount === 10 && r.j.transactions[0].currency === 'USD', 'apr usd')
r = await call('GET', '/summary?month=2026-04')
ok(r.s === 200 && r.j.income === 1600 && r.j.carried_over === 0 && r.j.available === 1600 && r.j.expenses === 300 && r.j.left === 1300, 'summary php ' + JSON.stringify({ income: r.j.income, expenses: r.j.expenses, left: r.j.left, available: r.j.available }))
ok(r.j.breakdown.income === 1600 && r.j.breakdown.spending === 200 && r.j.breakdown.saved === 100 && r.j.breakdown.adjustments === 0 && r.j.breakdown.left === 1300, 'summary breakdown ' + JSON.stringify(r.j.breakdown))
ok(r.j.by_currency.PHP.income === 1000 && r.j.by_currency.PHP.expense === 300 && r.j.by_currency.USD.income === 10 && r.j.by_currency.USD.expense === 0, 'summary by_currency ' + JSON.stringify(r.j.by_currency))
ok(Array.isArray(r.j.wallets) && r.j.wallets.length === 3, 'summary wallets ' + (r.j.wallets && r.j.wallets.length))
r = await call('GET', '/report?month=2026-04')
ok(r.s === 200 && r.j.total_income === 1600 && r.j.total_expenses === 300 && r.j.left === 1300, 'report php ' + JSON.stringify({ income: r.j.total_income, expenses: r.j.total_expenses, left: r.j.left }))
ok(r.j.breakdown.income === 1600 && r.j.breakdown.spending === 200 && r.j.breakdown.saved === 100 && r.j.breakdown.adjustments === 0 && r.j.breakdown.left === 1300, 'report breakdown ' + JSON.stringify(r.j.breakdown))
ok(r.j.by_currency.PHP.income === 1000 && r.j.by_currency.PHP.expense === 300 && r.j.by_currency.USD.income === 10 && r.j.by_currency.USD.expense === 0 && Array.isArray(r.j.wallets), 'report by_currency')

r = await call('GET', '/')
ok(r.j.endpoints.some((e) => /GET\s+\/accounts/.test(e)) && r.j.endpoints.some((e) => /POST \/transfers/.test(e)) && r.j.endpoints.some((e) => /GET\s+\/rates/.test(e)) && r.j.endpoints.some((e) => /NOTHING CAN BE DELETED/.test(e)), 'endpoints synced')

// Default wallet when account is omitted: active Maya, else active Cash, else none.
// Created after the wallet-count checks above (GCash, Wise, BPI).
r = await call('POST', '/accounts', { name: 'Maya', currency: 'PHP' })
ok(r.s === 201 && r.j.account.name === 'Maya' && r.j.account.currency === 'PHP' && r.j.account.is_active === true, 'maya wallet ' + JSON.stringify(r.j.account))
const mayaId = r.j.account.id
r = await call('POST', '/accounts', { name: 'Cash', currency: 'PHP' })
ok(r.s === 201 && r.j.account.name === 'Cash' && r.j.account.currency === 'PHP' && r.j.account.is_active === true, 'cash wallet ' + JSON.stringify(r.j.account))
const cashId = r.j.account.id
r = await call('POST', '/transactions', { category: 'Food', amount: 15, date: '2026-08-01' })
ok(r.s === 201 && r.j.transactions.length === 1 && r.j.transactions[0].account === 'Maya', 'default maya response ' + JSON.stringify(r.j.transactions && r.j.transactions[0]))
stored = tables.transactions.find((x) => x.id === r.j.transactions[0].id)
ok(stored && stored.account_id === mayaId, 'default maya account_id ' + JSON.stringify(stored && stored.account_id))
r = await call('PATCH', '/accounts/' + mayaId, { is_active: false })
ok(r.s === 200 && r.j.after.is_active === false, 'deactivate maya ' + JSON.stringify(r.j.after && { is_active: r.j.after.is_active }))
r = await call('POST', '/transactions', { category: 'Food', amount: 16, date: '2026-08-02' })
ok(r.s === 201 && r.j.transactions.length === 1 && r.j.transactions[0].account === 'Cash', 'default cash response ' + JSON.stringify(r.j.transactions && r.j.transactions[0]))
stored = tables.transactions.find((x) => x.id === r.j.transactions[0].id)
ok(stored && stored.account_id === cashId, 'default cash account_id ' + JSON.stringify(stored && stored.account_id))

// Source wallet on income: from_account (name) or from_account_id (id), same resolution as account.
// Maya is already inactive, so an omitted destination is the active Cash wallet.
r = await call('POST', '/transactions', { category: 'Food', amount: 8, date: '2026-09-01' })
ok(r.s === 201 && r.j.transactions[0].account === 'Cash' && r.j.transactions[0].from_account == null && r.j.transactions[0].from_account_id == null, 'old payload no source ' + JSON.stringify(r.j.transactions[0]))
stored = tables.transactions.find((x) => x.id === r.j.transactions[0].id)
ok(stored && stored.account_id === cashId && stored.from_account_id == null, 'old payload stored ' + JSON.stringify(stored && stored.from_account_id))

r = await call('POST', '/transactions', { category: 'Salary', amount: 500, date: '2026-09-02', account: 'cash', from_account: 'bpi' })
ok(r.s === 201 && r.j.transactions[0].type === 'income' && r.j.transactions[0].account === 'Cash' && r.j.transactions[0].from_account === 'BPI' && r.j.transactions[0].from_account_id === bpiId, 'source by name ' + JSON.stringify(r.j.transactions[0]))
const sourceId = r.j.transactions[0].id
stored = tables.transactions.find((x) => x.id === sourceId)
ok(stored && stored.account_id === cashId && stored.from_account_id === bpiId && stored.income === 500 && stored.expense === 0, 'source stored ' + JSON.stringify(stored && { account_id: stored.account_id, from_account_id: stored.from_account_id }))
r = await call('GET', '/transactions?from=2026-09-02&to=2026-09-02')
ok(r.s === 200 && r.j.transactions.some((t) => t.id === sourceId && t.from_account_id === bpiId && t.from_account === 'BPI' && t.account === 'Cash'), 'source listed ' + JSON.stringify(r.j.transactions))

r = await call('POST', '/transactions', { category: 'Salary', amount: 40, date: '2026-09-03', account: cashId, from_account_id: bpiId })
ok(r.s === 201 && r.j.transactions[0].account === 'Cash' && r.j.transactions[0].from_account === 'BPI' && r.j.transactions[0].from_account_id === bpiId, 'source by id ' + JSON.stringify(r.j.transactions[0]))
const sourceId2 = r.j.transactions[0].id

r = await call('POST', '/transactions', { category: 'Salary', amount: 15, date: '2026-09-04', from_account: 'BPI' })
ok(r.s === 201 && r.j.transactions[0].account === 'Cash' && r.j.transactions[0].from_account_id === bpiId && r.j.transactions[0].from_account === 'BPI', 'source uses default dest ' + JSON.stringify(r.j.transactions[0]))

r = await call('POST', '/transactions', { category: 'Salary', amount: 16, date: '2026-09-10', account: 'GCash', from_account: 'BPI', from_account_id: bpiId })
ok(r.s === 201 && r.j.transactions[0].account === 'GCash' && r.j.transactions[0].from_account_id === bpiId && r.j.transactions[0].from_account === 'BPI', 'source id and name ' + JSON.stringify(r.j.transactions[0]))

r = await call('POST', '/transactions', { category: 'Salary', amount: 5, date: '2026-09-11', account: 'GCash', from_account: 'BPI', from_account_id: cashId })
ok(r.s === 400 && /same wallet/i.test(r.j.error), 'source fields disagree ' + JSON.stringify(r.j))
ok(!tables.transactions.some((x) => x.date === '2026-09-11'), 'disagree not stored')

r = await call('POST', '/transactions', { category: 'Food', amount: 12, date: '2026-09-05', account: 'Cash', from_account: 'BPI' })
ok(r.s === 400 && /only allowed on income/i.test(r.j.error), 'expense source rejected ' + JSON.stringify(r.j))
ok(!tables.transactions.some((x) => x.date === '2026-09-05'), 'expense source not stored')

r = await call('POST', '/transactions', { category: 'Salary', amount: 20, currency: 'USD', fx_rate: 58, account: 'Wise', from_account: 'BPI', date: '2026-09-06' })
ok(r.s === 400 && /same currency/i.test(r.j.error), 'source currency mismatch ' + JSON.stringify(r.j))
ok(!tables.transactions.some((x) => x.date === '2026-09-06'), 'currency mismatch not stored')

r = await call('POST', '/transactions', { category: 'Salary', amount: 21, date: '2026-09-07', account: 'Cash', from_account: 'Cash' })
ok(r.s === 400 && /cannot be the same as the destination/i.test(r.j.error), 'source same wallet ' + JSON.stringify(r.j))
ok(!tables.transactions.some((x) => x.date === '2026-09-07'), 'same wallet not stored')

r = await call('POST', '/transactions', { category: 'Salary', amount: 22, date: '2026-09-08', account: 'Cash', from_account: 'Maya' })
ok(r.s === 400 && /not active/i.test(r.j.error), 'source inactive ' + JSON.stringify(r.j))
ok(!tables.transactions.some((x) => x.date === '2026-09-08'), 'inactive source not stored')

r = await call('PATCH', '/transactions/' + sourceId, { amount: 480 })
ok(r.s === 200 && r.j.after.amount === 480 && r.j.after.type === 'income' && r.j.after.from_account_id === bpiId && r.j.after.from_account === 'BPI' && r.j.after.account === 'Cash', 'patch amount keeps source ' + JSON.stringify(r.j.after))
r = await call('PATCH', '/transactions/' + sourceId, { category: 'Food' })
ok(r.s === 200 && r.j.before.from_account_id === bpiId && r.j.before.from_account === 'BPI' && r.j.after.type === 'expense' && r.j.after.amount === 480 && r.j.after.from_account_id == null && r.j.after.from_account == null && r.j.after.account === 'Cash', 'patch expense clears source ' + JSON.stringify(r.j))
stored = tables.transactions.find((x) => x.id === sourceId)
ok(stored && stored.from_account_id == null && stored.income === 0 && stored.expense === 480 && stored.account_id === cashId, 'patch expense stored ' + JSON.stringify(stored && { from: stored.from_account_id, income: stored.income, expense: stored.expense }))

r = await call('PATCH', '/transactions/' + sourceId2, { from_account: null })
ok(r.s === 200 && r.j.after.type === 'income' && r.j.after.from_account_id == null && r.j.after.from_account == null && r.j.after.account === 'Cash', 'patch null clears source ' + JSON.stringify(r.j.after))
stored = tables.transactions.find((x) => x.id === sourceId2)
ok(stored && stored.from_account_id == null && stored.account_id === cashId, 'patch null stored')

r = await call('PATCH', '/accounts/' + cashId, { is_active: false })
ok(r.s === 200 && r.j.after.is_active === false, 'deactivate cash')
r = await call('POST', '/transactions', { category: 'Salary', amount: 9, date: '2026-09-09', from_account: 'BPI' })
ok(r.s === 400 && /destination wallet is required/i.test(r.j.error), 'source needs dest ' + JSON.stringify(r.j))
ok(!tables.transactions.some((x) => x.date === '2026-09-09'), 'missing dest not stored')
r = await call('PATCH', '/accounts/' + cashId, { is_active: true })
ok(r.s === 200 && r.j.after.is_active === true, 'reactivate cash')

// Savings-wallet Reconciliation corrects interest/drift and must not move the
// summary buffer (available / left). The same entry on a spending wallet must.
r = await call('POST', '/accounts', { name: 'Maya Savings', kind: 'savings', opening_balance: 251, opening_date: '2026-12-01' })
ok(r.s === 201 && r.j.account.kind === 'savings' && r.j.account.balance === 251, 'maya savings ' + JSON.stringify(r.j.account && { kind: r.j.account.kind, balance: r.j.account.balance }))
const mayaSavingsId = r.j.account.id
r = await call('POST', '/accounts', { name: 'Spend Cash', kind: 'spending', opening_balance: 0, opening_date: '2026-12-01' })
ok(r.s === 201 && r.j.account.kind === 'spending', 'spend cash ' + JSON.stringify(r.j.account && { kind: r.j.account.kind }))
const spendCashId = r.j.account.id
r = await call('POST', '/transactions', { category: 'Salary', amount: 200, date: '2026-12-02', account: 'Cash' })
ok(r.s === 201, 'dec salary')
r = await call('GET', '/summary?month=2026-12')
ok(r.s === 200 && r.j.available === 200 && r.j.left === 200 && r.j.expenses === 0, 'dec baseline ' + JSON.stringify({ available: r.j.available, left: r.j.left, expenses: r.j.expenses }))
r = await call('POST', '/accounts/' + mayaSavingsId + '/reconcile', { actual: 0, date: '2026-12-10' })
ok(r.s === 200 && r.j.changed === true && r.j.transaction.category === 'Reconciliation' && r.j.transaction.type === 'expense' && r.j.transaction.amount === 251, 'savings reconcile ' + JSON.stringify(r.j.transaction && { category: r.j.transaction.category, type: r.j.transaction.type, amount: r.j.transaction.amount }))
r = await call('GET', '/summary?month=2026-12')
ok(r.s === 200 && r.j.available === 200 && r.j.left === 200 && r.j.expenses === 0, 'savings reconcile ignored ' + JSON.stringify({ available: r.j.available, left: r.j.left, expenses: r.j.expenses }))
r = await call('POST', '/accounts/' + spendCashId + '/reconcile', { actual: 40, date: '2026-12-11' })
ok(r.s === 200 && r.j.changed === true && r.j.transaction.category === 'Reconciliation' && r.j.transaction.type === 'income' && r.j.transaction.amount === 40, 'spending reconcile ' + JSON.stringify(r.j.transaction && { category: r.j.transaction.category, type: r.j.transaction.type, amount: r.j.transaction.amount }))
r = await call('GET', '/summary?month=2026-12')
ok(r.s === 200 && r.j.available === 240 && r.j.left === 240 && r.j.expenses === 0, 'spending reconcile counts ' + JSON.stringify({ available: r.j.available, left: r.j.left, expenses: r.j.expenses }))
console.log(`pass ${pass} fail ${fail}`)
