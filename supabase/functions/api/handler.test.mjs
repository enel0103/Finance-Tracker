import { createHash, randomUUID } from 'node:crypto'
import { handle } from './handler.ts'

const tables = { api_keys: [], settings: [], transactions: [], budget: [], bills: [], loans: [] }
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
      eq(c, v) { st.filters.push((r) => r[c] === v); return b }, in(c, v) { st.filters.push((r) => v.includes(r[c])); return b },
      gte(c, v) { st.filters.push((r) => r[c] >= v); return b }, lt(c, v) { st.filters.push((r) => r[c] < v); return b },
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
console.log(`pass ${pass} fail ${fail}`)
