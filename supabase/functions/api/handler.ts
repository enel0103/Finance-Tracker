// Yutori personal API — request handling.
//
// Kept free of Deno/URL imports so it can be exercised under Node with a fake
// client. `db` is a Supabase client created with the SERVICE ROLE key, which
// bypasses row level security: every query below MUST filter by user_id.

import {
  dealRate, kindOf, planRows, reportCategory, round2, storedRate, summarize, transferGapPhp,
  CARRYOVER as CARRYOVER_INCOME_CATEGORIES
} from '../_shared/ledger.ts'
import { paycheckFlow, paycheckWallets, isHubTransfer, wiseRate } from '../_shared/paycheck.ts'
import { budgetEntries, vooMode } from '../_shared/allocations.ts'
import { fetchAll } from '../_shared/fetchAll.ts'

// Keep in sync with src/lib/constants.js.
const INCOME_CATEGORIES = ['Salary', 'Freelance']
const EXPENSE_CATEGORIES = [
  'Food', 'Bills', 'Subscriptions', 'Gym', 'Investments', 'Savings',
  'Emergency Fund', 'Future Wants', 'Misc'
]

// Reconciliation is written only by POST /accounts/:id/reconcile, like Loan and carryover.
const RECONCILIATION_CATEGORY = 'Reconciliation'
const SYSTEM_CATEGORIES = [...CARRYOVER_INCOME_CATEGORIES, 'Loan', RECONCILIATION_CATEGORY]
const FX_FEE_CATEGORY = 'Transaction Fee' // expense: conversion fee + rate gap
const FX_GAIN_CATEGORY = 'FX gain'        // income: conversion came out better than book
const CATEGORY_KINDS = ['spending', 'savings', 'excluded']

const FX_RATES_SETTING = 'fx_rates'
const CATEGORY_KINDS_SETTING = 'category_kinds'
const MAX_FX_RATE = 1e6
const MAX_ACCOUNT_NAME = 40

// Written by the Loans page (src/pages/Loans.jsx); keep the two in step.
const LOAN_CATEGORY = 'Loan'
const MAX_BORROWER = 60
const MAX_LOAN_NOTES = 120
const DUPLICATE_WINDOW_MS = 60_000
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const TIME_ZONE = 'Asia/Manila'
const MAX_BATCH = 50
const MAX_NOTES = 200

const ENDPOINTS = [
  'POST /transactions and POST /transfers accept an optional Idempotency-Key header. Use a unique ID per confirmed action, including batches. Retry with the same ID and JSON to retrieve the saved result. Reusing an ID for a different action returns 409.',
  'GET  /categories                      -> income and expense category names, plus kinds (income categories are "income")',
  'POST /categories   {name, type, kind?} -> add a category; type is "income" or "expense". kind (expense only) is "spending", "savings" or "excluded"',
  'GET  /transactions ?month=YYYY-MM | ?from=YYYY-MM-DD&to=YYYY-MM-DD, optional &category= &limit= (default 200, max 1000) &offset= (default 0)',
  'POST /transactions {category, amount, date?, notes?, account?, from_account?, currency?, fx_rate?}  or  {items: [ ...same fields ]} (max 50). amount is in the entry currency. account is a wallet name or id (omitted: Wise USD for external Salary with paycheck_plan, otherwise active wallet named Maya, else Cash, else none). Use POST /transfers for wallet moves, including MariBank top-ups. Only for an explicit income allocation, send `from_account` (name or id; `from_account_id` is the same). Income only; the source must be an active wallet of yours, in the same currency as the destination, and not the destination itself. currency defaults to the wallet currency, or PHP if there is no wallet, and must match the wallet. Non-PHP requires fx_rate (PHP per 1 unit); the API never guesses a rate.',
  'PATCH /transactions/<id>  {amount?, category?, date?, notes?, account?, from_account?, fx_rate?} -> {before, after}; amount is the original amount in the entry currency; only the fields you send change. from_account or from_account_id null clears the source; switching the entry to an expense clears it.',
  'When paycheck_plan is present, Maya is the main spending wallet (paycheck_plan.maya_php). MariBank is buffer savings (paycheck_plan.buffer_php). Monthly left is across wallets. Log salary and bonus in Wise USD with the supplied rate. Use paycheck_plan.allocations for VOO and left for the monthly remainder. Respect manual amounts. Never log a second expense for dollars retained in Wise. For a VOO purchase use Investments in Wise USD with VOO in the notes. Never create a VOO wallet. Record Investments only on purchase. Use plain transfers for Wise USD to Wise PHP, Wise PHP to MariBank and free MariBank top-ups to Maya or GCash. Count each fee once.',
  'GET  /summary      ?month=YYYY-MM     -> income, carried over, available, expenses, left, per category, plus breakdown, wallets and by_currency',
  'GET  /report       ?month=YYYY-MM     -> every category with its individual entries, plus breakdown, wallets and by_currency',
  'GET  /history                         -> totals for every month on record, each with a breakdown',
  'GET  /budget       ?month=YYYY-MM     -> budgeted vs actual per category',
  'PUT  /budget       {category, amount}  or  {items: [ ... ]}',
  'GET  /bills                           -> recurring bills and days until due',
  'GET  /loans                           -> money lent out and whether it is settled',
  'POST /loans        {borrower, amount, date_lent?, notes?, remind_every_days?, deduct?, link_transaction_id?, account?, repay_account?}  or  {items: [ ... ]} (max 50). account and repay_account are PHP wallet names or ids.',
  'PATCH /loans/<id>  {is_settled: true, settled_at?} to mark paid, {is_settled: false} to undo; also borrower, amount, date_lent, notes, remind_every_days, account, repay_account',
  'PATCH /categories/<name>  {name?, kind?} -> rename a custom category (transactions and budget follow; built-ins cannot be renamed) and/or set kind on any expense category, including built-ins',
  'POST /bills        {name, due_day, amount?, remind_days_before?, notes?, is_active?}  or  {items: [ ... ]} (max 50)',
  'PATCH /bills/<id>  {name?, due_day?, amount? (null clears), remind_days_before?, notes?, is_active?} -> {before, after}',
  'GET  /accounts     ?all=1 includes inactive wallets. Optional date=YYYY-MM-DD previews balances through a Manila statement date. Use balance as expected for a reconciliation, in the wallet currency.',
  'POST /accounts     {name, currency?, kind?, opening_balance?, opening_date?, opening_rate?} -> create a wallet (currency defaults to PHP, kind to spending, opening_balance to 0, opening_date to today)',
  'PATCH /accounts/<id> {name?, kind?, opening_balance?, opening_date?, opening_rate?, is_active?, sort_order?, currency?} -> {before, after}. currency cannot change once the wallet has entries or transfers. is_active: false deactivates it; wallets are never deleted.',
  'POST /accounts/<id>/reconcile {actual, fx_rate?, date?, expected?} -> check the balance through the statement date (Manila). Send expected to refuse a stale balance (409). A foreign correction needs fx_rate. A match saves a checkpoint with changed: false.',
  'GET  /transfers    ?month=YYYY-MM     -> transfers that month (default: this month) and their gap entries',
  'POST /transfers    {from, to, from_amount, to_amount?, rate?, fee?, date?, notes?, plan_action?} -> move between wallets. Same currency: to_amount defaults to from_amount minus fee. Optional plan_action: save (PHP spending to savings) or release (PHP savings to spending). Returns the transfer and any FX gap entry.',
  'PATCH /transfers/<id> {from?, to?, from_amount?, to_amount?, rate?, fee?, date?, notes?, plan_action?} -> {before, after}; plan_action null clears the allocation',
  'GET  /rates                            -> latest remembered PHP-per-unit rate per currency',
  'PUT  /rates/<currency> {rate}          -> set that rate by hand',
  'NOTHING CAN BE DELETED through this API: there is no DELETE endpoint. Edits return before and after so they can be undone by sending the old values back.'
]

class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' }
  })

const pad = (n: number) => String(n).padStart(2, '0')

function todayISO(): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE }).format(new Date())
}

function isValidDate(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const d = new Date(`${s}T00:00:00Z`)
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}

// "YYYY-MM" -> { start: first day, end: first day of the next month }
function monthBounds(month: string | null) {
  const m = month || todayISO().slice(0, 7)
  const match = /^(\d{4})-(\d{2})$/.exec(m)
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 12) {
    throw new ApiError(400, 'month must look like YYYY-MM, e.g. 2026-11')
  }
  const y = Number(match[1])
  const mo = Number(match[2])
  const next = mo === 12 ? `${y + 1}-01` : `${y}-${pad(mo + 1)}`
  return { month: m, start: `${m}-01`, end: `${next}-01` }
}

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function unwrap(res: { data: any; error: any }) {
  if (/^PT4\d\d$/.test(res.error?.code)) throw new ApiError(Number(res.error.code.slice(2)), res.error.message)
  if (res.error) throw new ApiError(500, 'Database error: ' + res.error.message)
  return res.data
}

async function authenticate(req: Request, db: any) {
  const bearer = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim()
  const key = req.headers.get('x-api-key')?.trim() || bearer
  if (!key || !key.startsWith('ytr_')) {
    throw new ApiError(401, 'Missing API key. Send it as "Authorization: Bearer <key>" or "x-api-key: <key>".')
  }
  const row = unwrap(
    await db.from('api_keys').select('id, user_id, name').eq('key_hash', await sha256Hex(key)).maybeSingle()
  )
  if (!row) throw new ApiError(401, 'Invalid or revoked API key.')
  await db.from('api_keys').update({ last_used_at: new Date().toISOString() }).eq('id', row.id)
  return { userId: row.user_id as string, keyName: row.name as string }
}

async function loadCategories(db: any, userId: string) {
  const rows = unwrap(
    await db.from('settings').select('key, value').eq('user_id', userId)
      .in('key', ['custom_categories', 'deleted_default_categories'])
  ) as { key: string; value: string }[]
  let custom: { name: string; type: string }[] = []
  let deleted: string[] = []
  for (const r of rows || []) {
    try {
      const parsed = JSON.parse(r.value)
      if (!Array.isArray(parsed)) continue
      if (r.key === 'custom_categories') custom = parsed
      else deleted = parsed
    } catch { /* ignore malformed setting */ }
  }
  const income = [
    ...INCOME_CATEGORIES.filter((c) => !deleted.includes(c)),
    ...custom.filter((c) => c.type === 'income').map((c) => c.name)
  ]
  const expense = [
    ...EXPENSE_CATEGORIES.filter((c) => !deleted.includes(c)),
    ...custom.filter((c) => c.type === 'expense').map((c) => c.name)
  ]
  return { income, expense, custom }
}

type Cats = { income: string[]; expense: string[] }

// Case-insensitive lookup that returns the category's real spelling.
function resolveCategory(cats: Cats, name: unknown) {
  const wanted = String(name ?? '').trim().toLowerCase()
  const inc = cats.income.find((c) => c.toLowerCase() === wanted)
  if (inc) return { name: inc, isIncome: true }
  const exp = cats.expense.find((c) => c.toLowerCase() === wanted)
  if (exp) return { name: exp, isIncome: false }
  throw new ApiError(
    400,
    `Unknown category "${name}". Income: ${cats.income.join(', ')}. Expense: ${cats.expense.join(', ')}. ` +
      'Add a new one with POST /categories first.'
  )
}

function parseAmount(v: unknown, allowZero = false): number {
  const n = typeof v === 'string' ? Number(v.replace(/,/g, '')) : v
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || (!allowZero && round2(n) === 0) || n > 1e11) {
    throw new ApiError(400, `amount must be a ${allowZero ? 'non-negative' : 'positive'} number, got "${v}"`)
  }
  return round2(n)
}

async function readBody(req: Request): Promise<any> {
  try {
    const body = await req.json()
    if (body && typeof body === 'object') return body
  } catch { /* fall through */ }
  throw new ApiError(400, 'Request body must be JSON.')
}

function itemsOf(body: any): any[] {
  const items = Array.isArray(body) ? body : Array.isArray(body.items) ? body.items : [body]
  if (items.length === 0) throw new ApiError(400, 'Nothing to save.')
  if (items.length > MAX_BATCH) throw new ApiError(400, `At most ${MAX_BATCH} items per request.`)
  return items
}

// --- wallets, rates, kinds ---

const dayOf = (v: unknown) => String(v ?? '').slice(0, 10)

function isValidFx(v: unknown): boolean {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 && n <= MAX_FX_RATE
}

function parseFxRate(v: unknown, currency: string): number {
  if (currency === 'PHP') {
    if (v != null && v !== '' && Number(v) !== 1) throw new ApiError(400, 'PHP entries use an fx_rate of 1.')
    return 1
  }
  if (v == null || v === '') {
    throw new ApiError(400, `fx_rate is required for ${currency} entries (PHP per 1 ${currency}); the API never guesses a rate`)
  }
  const n = typeof v === 'string' ? Number(v.replace(/,/g, '')) : v
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0 || n > MAX_FX_RATE) {
    throw new ApiError(400, `fx_rate must be a finite number greater than 0 and at most ${MAX_FX_RATE}, got "${v}"`)
  }
  // Use the same precision for the ledger, saved rate and replay receipt.
  const rate = storedRate(n)
  if (!rate) throw new ApiError(400, 'fx_rate must be positive at six decimal places.')
  return rate
}

function phpAmount(amount: number, rate: number): number {
  const php = round2(amount * rate)
  if (php < 0.01 || php >= 1e12) throw new ApiError(400, 'The converted amount must fit between ₱0.01 and ₱999,999,999,999.99.')
  return php
}

function parseKind(v: unknown): string {
  const k = String(v ?? '').trim().toLowerCase()
  if (!CATEGORY_KINDS.includes(k)) throw new ApiError(400, 'kind must be "spending", "savings" or "excluded".')
  return k
}

function parseCurrencyCode(v: unknown, field = 'currency'): string {
  const c = String(v ?? '').trim().toUpperCase()
  if (!/^[A-Z]{3}$/.test(c)) throw new ApiError(400, `${field} must be a 3-letter code, got "${v}"`)
  return c
}

function parseSignedAmount(v: unknown, field: string): number {
  const n = typeof v === 'string' ? Number(v.replace(/,/g, '')) : Number(v)
  if (!Number.isFinite(n) || Math.abs(n) > 1e11) throw new ApiError(400, `${field} must be a number, got "${v}"`)
  return round2(n)
}

function parseSortOrder(v: unknown): number {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
  if (typeof n !== 'number' || !Number.isInteger(n) || n < -100000 || n > 100000) {
    throw new ApiError(400, `sort_order must be a whole number, got "${v}"`)
  }
  return n
}

async function readSettingJson(db: any, userId: string, key: string): Promise<any> {
  const data = unwrap(
    await db.from('settings').select('value').eq('user_id', userId).eq('key', key).maybeSingle()
  )
  try { return data?.value ? JSON.parse(data.value) : null } catch { return null }
}

async function writeSettingJson(db: any, userId: string, key: string, value: unknown) {
  unwrap(await db.from('settings').upsert(
    { user_id: userId, key, value: JSON.stringify(value) },
    { onConflict: 'user_id,key' }
  ))
}

async function fetchRates(db: any, userId: string): Promise<Record<string, { rate: number; date: string }>> {
  const parsed = await readSettingJson(db, userId, FX_RATES_SETTING)
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
}

async function saveRate(db: any, userId: string, currency: string, rate: number, date: string) {
  if (currency === 'PHP' || !(Number(rate) > 0)) return
  unwrap(await db.rpc('merge_fx_rates', {
    p_user_id: userId, p_rates: { [currency]: { rate: Number(rate), date } }
  }))
}

async function fetchCategoryKinds(db: any, userId: string): Promise<Record<string, string>> {
  const parsed = await readSettingJson(db, userId, CATEGORY_KINDS_SETTING)
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
}

async function setCategoryKind(db: any, userId: string, name: string, kind: string, previousName?: string) {
  const kinds = await fetchCategoryKinds(db, userId)
  if (previousName && previousName !== name && kinds[previousName] != null && kinds[name] == null) {
    kinds[name] = kinds[previousName]
  }
  if (previousName && previousName !== name) delete kinds[previousName]
  kinds[name] = kind
  await writeSettingJson(db, userId, CATEGORY_KINDS_SETTING, kinds)
}

async function moveCategoryKind(db: any, userId: string, from: string, to: string) {
  if (from === to) return
  const kinds = await fetchCategoryKinds(db, userId)
  if (kinds[from] == null) return
  kinds[to] = kinds[from]
  delete kinds[from]
  await writeSettingJson(db, userId, CATEGORY_KINDS_SETTING, kinds)
}

async function loadUserAccounts(db: any, userId: string) {
  return fetchAll(() => db.from('accounts').select('*', {count: 'exact'}).eq('user_id', userId))
}

function accountNameMap(accounts: any[]) {
  const names: Record<string, string> = {}
  for (const a of accounts) names[a.id] = a.name
  return names
}

async function accountNames(db: any, userId: string) {
  return accountNameMap(await loadUserAccounts(db, userId))
}

function findWallet(accounts: any[], ref: unknown) {
  const s = String(ref ?? '').trim()
  if (!s) return null
  if (UUID_RE.test(s)) return accounts.find((a) => a.id === s) || null
  const lower = s.toLowerCase()
  return accounts.find((a) => String(a.name).toLowerCase() === lower) || null
}

function requireActiveWallet(accounts: any[], ref: unknown) {
  const w = findWallet(accounts, ref)
  if (!w) throw new ApiError(400, `Unknown wallet "${ref}".`)
  if (!w.is_active) throw new ApiError(400, `Wallet "${w.name}" is not active.`)
  return w
}

function requirePhpWallet(accounts: any[], ref: unknown) {
  const w = requireActiveWallet(accounts, ref)
  if (w.currency !== 'PHP') throw new ApiError(400, `Loans only use PHP wallets; "${w.name}" is ${w.currency}.`)
  return w
}

function blankWalletRef(v: unknown) {
  return v == null || v === ''
}

// omit: field not sent (PATCH keeps the stored source). clear: null or ''.
// set: from_account and/or from_account_id, each a name or id, like `account`.
function sourceFieldState(body: any): 'omit' | 'clear' | 'set' {
  const hasId = body.from_account_id !== undefined
  const hasName = body.from_account !== undefined
  if (!hasId && !hasName) return 'omit'
  const idBlank = !hasId || blankWalletRef(body.from_account_id)
  const nameBlank = !hasName || blankWalletRef(body.from_account)
  return idBlank && nameBlank ? 'clear' : 'set'
}

function resolveSourceWallet(accounts: any[], body: any) {
  const idBlank = body.from_account_id === undefined || blankWalletRef(body.from_account_id)
  const nameBlank = body.from_account === undefined || blankWalletRef(body.from_account)
  let wallet: any = null
  if (!idBlank) wallet = requireActiveWallet(accounts, body.from_account_id)
  if (!nameBlank) {
    const byName = requireActiveWallet(accounts, body.from_account)
    if (wallet && wallet.id !== byName.id) {
      throw new ApiError(400, 'from_account and from_account_id must refer to the same wallet.')
    }
    wallet = byName
  }
  return wallet
}

function assertSourceMatchesDest(source: any, dest: any | null) {
  if (!dest) throw new ApiError(400, 'A destination wallet is required when a source wallet is set.')
  if (source.currency !== dest.currency) {
    throw new ApiError(400, `Source wallet "${source.name}" (${source.currency}) must use the same currency as destination "${dest.name}" (${dest.currency}).`)
  }
  if (source.id === dest.id) {
    throw new ApiError(400, `Source wallet "${source.name}" cannot be the same as the destination wallet.`)
  }
}

// Source wallet for an income row (money moved out of one of your own wallets).
// previousId is kept when the payload omits the field. An expense always clears it.
function nextFromAccountId(accounts: any[], body: any, destId: string | null, isIncome: boolean, previousId: string | null): string | null {
  const state = sourceFieldState(body)
  if (!isIncome) {
    if (state === 'set') throw new ApiError(400, 'A source wallet is only allowed on income.')
    return null
  }
  if (state === 'clear') return null
  const dest = destId ? accounts.find((a) => a.id === destId) || null : null
  if (state === 'set') {
    const source = resolveSourceWallet(accounts, body)
    assertSourceMatchesDest(source, dest)
    return source.id
  }
  if (body.account !== undefined && previousId) {
    const source = accounts.find((a) => a.id === previousId) || null
    if (source) assertSourceMatchesDest(source, dest)
    else if (!dest) throw new ApiError(400, 'A destination wallet is required when a source wallet is set.')
  }
  return previousId
}

// Balance and avg_in_rate from plain tables (do not query account_balances).
// Only rows dated on or after opening_date count. avg_in_rate is null when the denominator is 0.
function walletFigures(account: any, txs: any[], transfers: any[], today: string) {
  const start = dayOf(account.opening_date)
  if (start > today) return { balance: 0, avg_in_rate: null }
  const opening = Number(account.opening_balance) || 0
  let balance = opening
  for (const t of txs) {
    if (dayOf(t.date) < start) continue
    const orig = Number(t.original_amount)
    if (!Number.isFinite(orig)) continue
    const income = (Number(t.income) || 0) > 0
    if (t.account_id === account.id) {
      if (income) balance += orig
      else balance -= orig
    }
    // Income funded from this wallet (the account_balances view does the same).
    if (income && t.from_account_id === account.id) balance -= orig
  }
  for (const f of transfers) {
    if (dayOf(f.date) < start) continue
    if (f.from_account_id === account.id) balance -= Number(f.from_amount) || 0
    if (f.to_account_id === account.id) balance += Number(f.to_amount) || 0
  }
  const openRate = Number(account.opening_rate)
  const useOpen = account.opening_rate != null && account.opening_rate !== '' && Number.isFinite(openRate) && openRate !== 0
  let num = useOpen ? opening * openRate : 0
  let den = useOpen ? opening : 0
  for (const t of txs) {
    if (t.account_id !== account.id || dayOf(t.date) < start) continue
    if (!((Number(t.income) || 0) > 0)) continue
    const orig = Number(t.original_amount) || 0
    num += orig * (Number(t.fx_rate) || 0)
    den += orig
  }
  return { balance: round2(balance), avg_in_rate: den ? num / den : null }
}

function phpEstimateOf(account: any, avg: number | null, rates: Record<string, { rate?: number }>) {
  if (account.currency === 'PHP') return { php: account.balance, estimate: false }
  const latest = rates[account.currency]?.rate
  const opening = account.opening_rate == null || account.opening_rate === '' ? null : Number(account.opening_rate)
  const rate = latest ?? avg ?? opening
  if (rate == null || !Number.isFinite(Number(rate))) return { php: null, estimate: true }
  return { php: round2(account.balance * Number(rate)), estimate: true }
}

function publicAccount(account: any, figs: { balance: number; avg_in_rate: number | null }, php: number | null) {
  return {
    id: account.id,
    name: account.name,
    currency: account.currency,
    kind: account.kind,
    is_active: !!account.is_active,
    sort_order: account.sort_order ?? 0,
    opening_balance: round2(Number(account.opening_balance) || 0),
    opening_rate: account.opening_rate == null || account.opening_rate === '' ? null : Number(account.opening_rate),
    opening_date: dayOf(account.opening_date),
    balance: figs.balance,
    last_checked_date: account.last_checked_date ?? null,
    avg_in_rate: figs.avg_in_rate == null ? null : figs.avg_in_rate,
    php_estimate: php
  }
}

async function ledgerRows(db: any, userId: string, table: 'transactions' | 'transfers', start?: string, end?: string) {
  return fetchAll(() => {
    let q = db.from(table).select('*', { count: 'exact' }).eq('user_id', userId)
    if (start) q = q.gte('date', start)
    if (end) q = q.lt('date', end)
    return q.order('date', { ascending: false })
  })
}

async function walletSnapshot(db: any, userId: string, includeInactive: boolean, cutoff = todayISO()) {
  const [accounts, txs, transfers, rates, checks] = await Promise.all([
    loadUserAccounts(db, userId),
    ledgerRows(db, userId, 'transactions'),
    ledgerRows(db, userId, 'transfers'),
    fetchRates(db, userId),
    fetchAll(() => db.from('wallet_checks').select('id,account_id,statement_date', { count: 'exact' }).eq('user_id', userId))
  ])
  const txRows = txs.filter(row => dayOf(row.date) <= cutoff)
  const trRows = transfers.filter(row => dayOf(row.date) <= cutoff)
  const latest = new Map<string, string>()
  for (const c of checks) {
    if (c.statement_date <= cutoff && (latest.get(c.account_id) || '') < c.statement_date) latest.set(c.account_id, c.statement_date)
  }
  let estimate = false
  const wallets = accounts
    .filter((a) => includeInactive || a.is_active)
    .sort((a, b) => (Number(a.sort_order) - Number(b.sort_order)) || String(a.name).localeCompare(String(b.name)))
    .map((a) => {
      const figs = walletFigures(a, txRows, trRows, cutoff)
      const est = phpEstimateOf({ ...a, balance: figs.balance }, figs.avg_in_rate, rates)
      if (est.estimate && est.php != null) estimate = true
      return publicAccount({ ...a, last_checked_date: latest.get(a.id) }, figs, est.php)
    })
  let total = 0
  let savings = 0
  for (const w of wallets) {
    if (w.php_estimate == null) continue
    total += w.php_estimate
    if (w.kind === 'savings') savings += w.php_estimate
  }
  return {
    wallets,
    totals: { php_total: round2(total), savings_php_total: round2(savings), is_estimate: estimate },
    accounts,
    txs,
    transfers,
    rates
  }
}

function originalOf(t: any) {
  if (t.original_amount != null && t.original_amount !== '') return round2(Number(t.original_amount))
  return round2((Number(t.income) || 0) > 0 ? t.income : t.expense)
}

function byCurrency(txs: any[]) {
  const out: Record<string, { income: number; expense: number }> = {}
  for (const t of txs) {
    const cur = t.currency || 'PHP'
    out[cur] ??= { income: 0, expense: 0 }
    const orig = originalOf(t)
    if ((Number(t.income) || 0) > 0) out[cur].income += orig
    else out[cur].expense += orig
  }
  for (const cur of Object.keys(out)) {
    out[cur].income = round2(out[cur].income)
    out[cur].expense = round2(out[cur].expense)
  }
  return out
}

// `amount` stays the PHP figure (income or expense), as every older client reads it.
// original_amount is the figure in `currency`; amount_php repeats the PHP figure.
const publicTx = (t: any, names: Record<string, string> = {}) => {
  const php = round2((Number(t.income) || 0) > 0 ? t.income : t.expense)
  const currency = t.currency || 'PHP'
  return {
    id: t.id ?? null,
    ...(t.voo ? { allocation: 'VOO', plan_action: 'save', budget_only: true } : {}),
    ...(t.voo_covered_usd ? { voo_covered_usd: t.voo_covered_usd, budget_only: true } : {}),
    ...(t.transfer_id ? {transfer_id: t.transfer_id, plan_action: t.plan_action} : {}),
    date: t.date,
    category: t.category,
    type: (Number(t.income) || 0) > 0 ? 'income' : 'expense',
    amount: php,
    notes: t.notes || null,
    account: t.account_id ? (names[t.account_id] ?? null) : null,
    from_account_id: t.from_account_id ?? null,
    from_account: t.from_account_id ? (names[t.from_account_id] ?? null) : null,
    currency,
    original_amount: originalOf(t),
    fx_rate: t.fx_rate == null || t.fx_rate === '' ? 1 : Number(t.fx_rate),
    amount_php: php
  }
}

// Same math as the Dashboard's summary cards.
function totalsOf(txs: any[]) {
  let income = 0
  let expense = 0
  let carried = 0
  const byCat: Record<string, { income: number; expense: number; entries: any[] }> = Object.create(null)
  for (const t of txs) {
    const inc = Number(t.income) || 0
    const exp = Number(t.expense) || 0
    income += inc
    expense += exp
    if (inc > 0 && CARRYOVER_INCOME_CATEGORIES.includes(t.category)) carried += inc
    const cat = reportCategory(t)
    byCat[cat] ??= { income: 0, expense: 0, entries: [] }
    byCat[cat].income += inc
    byCat[cat].expense += exp
    byCat[cat].entries.push(t)
  }
  return { income, expense, carried, byCat }
}

function categoryRows(
  byCat: ReturnType<typeof totalsOf>['byCat'],
  kind: 'income' | 'expense',
  withEntries: boolean,
  names: Record<string, string> = {}
) {
  const total = Object.values(byCat).reduce((s, c) => s + c[kind], 0)
  return Object.entries(byCat)
    .filter(([, c]) => c[kind] > 0)
    .sort((a, b) => b[1][kind] - a[1][kind])
    .map(([category, c]) => ({
      category,
      amount: round2(c[kind]),
      percent: total > 0 ? Math.round((c[kind] / total) * 1000) / 10 : 0,
      ...(withEntries
        ? { entries: c.entries.filter((e) => Number(e[kind]) > 0).map((e) => publicTx(e, names)) }
        : {})
    }))
}

// ── Routes ─────────────────────────────────────────────────────────────────

async function getCategories(db: any, userId: string) {
  const cats = await loadCategories(db, userId)
  const stored = await fetchCategoryKinds(db, userId)
  const kinds: Record<string, string> = {}
  for (const n of cats.income) kinds[n] = 'income'
  for (const n of cats.expense) kinds[n] = kindOf(n, stored)
  return { income: cats.income, expense: cats.expense, kinds }
}

async function postCategory(db: any, userId: string, body: any) {
  const name = String(body.name ?? '').trim()
  const type = String(body.type ?? '').trim().toLowerCase()
  if (!name || name.length > 32) throw new ApiError(400, 'name is required (max 32 characters).')
  if (type !== 'income' && type !== 'expense') throw new ApiError(400, 'type must be "income" or "expense".')
  let kind = type === 'income' ? 'income' : 'spending'
  if (body.kind !== undefined) {
    if (type !== 'expense') throw new ApiError(400, 'kind is only for expense categories.')
    kind = parseKind(body.kind)
  }
  const cats = await loadCategories(db, userId)
  const taken = [
    ...INCOME_CATEGORIES, ...EXPENSE_CATEGORIES, ...SYSTEM_CATEGORIES,
    ...cats.custom.map((c) => c.name)
  ]
  if (taken.some((c) => c.toLowerCase() === name.toLowerCase())) {
    throw new ApiError(409, `A category named "${name}" already exists.`)
  }
  const next = [...cats.custom, { name, type }]
  unwrap(
    await db.from('settings').upsert(
      { key: 'custom_categories', value: JSON.stringify(next), user_id: userId },
      { onConflict: 'user_id,key' }
    )
  )
  if (type === 'expense' && body.kind !== undefined) await setCategoryKind(db, userId, name, kind)
  return { added: { name, type, kind } }
}

async function getTransactions(db: any, userId: string, q: URLSearchParams) {
  let start: string
  let end: string | null = null
  if (q.get('from') || q.get('to')) {
    const from = q.get('from') || '0001-01-01'
    const to = q.get('to') || todayISO()
    if (!isValidDate(from) || !isValidDate(to)) throw new ApiError(400, 'from and to must look like YYYY-MM-DD.')
    start = from
    // `to` is inclusive: query up to (but not including) the next day.
    const next = new Date(`${to}T00:00:00Z`)
    next.setUTCDate(next.getUTCDate() + 1)
    end = next.toISOString().slice(0, 10)
  } else {
    ({ start, end } = monthBounds(q.get('month')))
  }
  const limit = Math.min(1000, Math.max(1, Math.trunc(Number(q.get('limit')) || 200)))
  const offset = Number(q.get('offset') || 0)
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(offset + limit)) {
    throw new ApiError(400, 'offset must be a non-negative integer.')
  }
  let query = db.from('transactions').select('*').eq('user_id', userId).gte('date', start).lt('date', end)
  const category = q.get('category')
  if (category) {
    const cats = await loadCategories(db, userId)
    const all = [...cats.income, ...cats.expense, ...SYSTEM_CATEGORIES]
    const real = all.find((c) => c.toLowerCase() === category.trim().toLowerCase()) || category
    query = query.eq('category', real)
  }
  const rows = unwrap(await query.order('date', { ascending: false })
    .order('created_at', { ascending: false }).order('id').range(offset, offset + limit - 1)) as any[]
  const names = await accountNames(db, userId)
  return { count: rows.length, transactions: rows.map((t) => publicTx(t, names)) }
}

type RequestId = { key: string; hash: string } | null
type RateUpdates = Record<string, { rate: number; date: string }>

// Hash the original request before resolving today's date, rates, categories
// or default wallet. Those may have changed by the time a bot retries.
async function postMoney(req: Request, db: any, userId: string, keyName: string, route: string) {
  const body = await readBody(req)
  const key = req.headers.get('Idempotency-Key')
  let requestId: RequestId = null
  if (key != null) {
    if (!/^[!-~]{1,128}$/.test(key)) throw new ApiError(400, 'Idempotency-Key must be 1 to 128 printable non-space ASCII characters.')
    const canonical = JSON.stringify(body, (_, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]))
        : value)
    const hash = await sha256Hex(route + '\n' + canonical)
    const prior = unwrap(await db.from('api_write_receipts').select('request_hash,result')
      .eq('user_id', userId).eq('request_id', key).maybeSingle())
    if (prior) {
      if (prior.request_hash !== hash) throw new ApiError(409, 'Idempotency-Key was already used for a different request.')
      return prior.result
    }
    requestId = { key, hash }
  }
  return route === '/transactions'
    ? postTransactions(db, userId, keyName, body, requestId)
    : saveTransfer(db, userId, keyName, body, requestId)
}

async function commitEntries(db: any, userId: string, requestId: RequestId,
  entries: any[], rates: RateUpdates, result: unknown, transfer: any = null, previous: any = null) {
  // The database repeats the receipt check under the unique key to serialize
  // concurrent retries. A failed FX or gap write rolls back the entire action.
  return unwrap(await db.rpc('api_post_entries', {
    p_user_id: userId, p_key: requestId?.key ?? null, p_hash: requestId?.hash ?? null,
    p_entries: entries, p_transfer: transfer, p_rates: rates, p_result: result, p_previous: previous
  }))
}

async function postTransactions(db: any, userId: string, keyName: string, body: any, requestId: RequestId) {
  const items = itemsOf(body)
  const cats = await loadCategories(db, userId)
  const accounts = await loadUserAccounts(db, userId)
  const roles = paycheckWallets(accounts)
  // Case-insensitive. Active Maya wins, then active Cash, then no wallet (legacy).
  const defaultWallet = accounts.find((a) => a.is_active && String(a.name).toLowerCase() === 'maya')
    || accounts.find((a) => a.is_active && String(a.name).toLowerCase() === 'cash')
    || null
  const today = todayISO()
  // Validate everything first so a bad item never leaves a half-saved batch.
  const rows = items.map((item, i) => {
    try {
      if (!item || typeof item !== 'object') throw new ApiError(400, 'each item must be an object.')
      const cat = resolveCategory(cats, item.category)
      const amount = parseAmount(item.amount)
      const date = item.date ?? today
      if (!isValidDate(date)) throw new ApiError(400, `date must look like YYYY-MM-DD, got "${item.date}"`)
      const salary = roles && cat.name === 'Salary' && !item.from_account && !item.from_account_id
      const wallet = item.account == null || item.account === ''
        ? (salary ? roles.usd : defaultWallet)
        : requireActiveWallet(accounts, item.account)
      let currency: string
      if (item.currency != null && item.currency !== '') {
        currency = parseCurrencyCode(item.currency)
        if (wallet && currency !== wallet.currency) {
          throw new ApiError(400, `currency ${currency} does not match wallet ${wallet.name} (${wallet.currency}).`)
        }
      } else {
        currency = wallet ? wallet.currency : 'PHP'
      }
      const fromAccountId = nextFromAccountId(accounts, item, wallet?.id ?? null, cat.isIncome, null)
      assertOnOrAfterOpening(date, accounts.filter(a => a.id === wallet?.id || a.id === fromAccountId))
      const fx = parseFxRate(item.fx_rate, currency)
      const php = phpAmount(amount, fx)
      const notes = String(item.notes ?? '').trim().slice(0, MAX_NOTES)
      const tag = `(via ${keyName})`
      return {
        id: crypto.randomUUID(),
        date,
        category: cat.name,
        income: cat.isIncome ? php : 0,
        expense: cat.isIncome ? 0 : php,
        notes: notes ? `${notes} ${tag}` : tag,
        user_id: userId,
        account_id: wallet ? wallet.id : null,
        from_account_id: fromAccountId,
        currency,
        original_amount: amount,
        fx_rate: fx
      }
    } catch (e) {
      if (e instanceof ApiError && items.length > 1) throw new ApiError(e.status, `Item ${i + 1}: ${e.message}`)
      throw e
    }
  })
  const rates: RateUpdates = {}
  for (const row of rows) {
    if (row.currency !== 'PHP' && (rates[row.currency]?.date ?? '') <= row.date) {
      rates[row.currency] = { rate: row.fx_rate, date: row.date }
    }
  }
  const names = accountNameMap(accounts)
  return commitEntries(db, userId, requestId, rows, rates,
    { saved: rows.length, transactions: rows.map((t) => publicTx(t, names)) })
}

const TX_EDIT_FIELDS = ['amount', 'category', 'date', 'notes', 'account', 'from_account', 'from_account_id', 'fx_rate']
const EDITED_TAG_RE = /\s*\(edited via [^)]*\)\s*$/

// Edit one transaction, as the Transactions page's edit form does (date,
// category, amount, notes). Only the fields sent change. Switching to a
// category of the other kind moves the amount between income and expense.
// A source wallet is income-only; becoming an expense clears it. null clears it too.
// Rows tied to loans or carryovers are left to their own screens.
async function patchTransaction(db: any, userId: string, keyName: string, id: string, body: any) {
  const unknown = Object.keys(body).filter((k) => !TX_EDIT_FIELDS.includes(k))
  if (unknown.length) throw new ApiError(400, `Cannot change ${unknown.join(', ')}. Allowed: ${TX_EDIT_FIELDS.join(', ')}.`)
  if (!TX_EDIT_FIELDS.some((k) => body[k] !== undefined)) {
    throw new ApiError(400, `Nothing to change. Send at least one of: ${TX_EDIT_FIELDS.join(', ')}.`)
  }
  const before = unwrap(await db.from('transactions').select('*').eq('id', id).eq('user_id', userId).maybeSingle())
  if (!before) throw new ApiError(404, `No transaction with id ${id}.`)
  if (SYSTEM_CATEGORIES.some(c => c.toLowerCase() === before.category.trim().toLowerCase())) {
    throw new ApiError(409, `This is a "${before.category}" entry, managed by the app (loans / carryover), so it cannot be edited here.` +
      (before.category === LOAN_CATEGORY ? ' Use PATCH /loans/<id> instead.' : ''))
  }
  const [transfers, lent, repaid] = await Promise.all([
    db.from('transfers').select('id').eq('user_id', userId).eq('fee_tx_id', id).limit(1).then(unwrap),
    db.from('loans').select('id').eq('user_id', userId).eq('lend_tx_id', id).limit(1).then(unwrap),
    db.from('loans').select('id').eq('user_id', userId).eq('repay_tx_id', id).limit(1).then(unwrap)
  ])
  if (lent.length || repaid.length) throw new ApiError(409, 'Edit this entry through its linked loan.')
  if (transfers.length) throw new ApiError(409, 'Edit this fee or gain through its linked transfer.')

  const cats = await loadCategories(db, userId)
  const accounts = await loadUserAccounts(db, userId)
  const names = accountNameMap(accounts)
  const category = body.category !== undefined && String(body.category).trim().toLowerCase() !== before.category.toLowerCase()
    ? resolveCategory(cats, body.category) : null
  const isIncome = category ? category.isIncome : Number(before.income) > 0
  if (body.date !== undefined && !isValidDate(body.date)) {
    throw new ApiError(400, `date must look like YYYY-MM-DD, got "${body.date}"`)
  }

  // amount is the original amount in the entry's currency. The PHP column is recomputed.
  let accountId = before.account_id ?? null
  let currency = before.currency || 'PHP'
  if (body.account !== undefined) {
    if (body.account == null || body.account === '') {
      accountId = null
    } else {
      const w = requireActiveWallet(accounts, body.account)
      accountId = w.id
      currency = w.currency
    }
  }
  const fromAccountId = nextFromAccountId(accounts, body, accountId, isIncome, before.from_account_id ?? null)
  if (body.date !== undefined || accountId !== before.account_id || fromAccountId !== (before.from_account_id ?? null)) {
    assertOnOrAfterOpening(body.date ?? before.date, accounts.filter(a => a.id === accountId || a.id === fromAccountId))
  }
  const sameCurrency = (before.currency || 'PHP') === currency
  let fx: number
  if (currency === 'PHP') {
    fx = parseFxRate(body.fx_rate, 'PHP')
  } else if (body.fx_rate !== undefined) {
    fx = parseFxRate(body.fx_rate, currency)
  } else if (sameCurrency && isValidFx(before.fx_rate)) {
    fx = Number(before.fx_rate)
  } else {
    throw new ApiError(400, `fx_rate is required for ${currency} entries (PHP per 1 ${currency}); the API never guesses a rate`)
  }
  const original = body.amount !== undefined
    ? parseAmount(body.amount)
    : originalOf(before)
  const reprice = body.amount !== undefined || body.fx_rate !== undefined || !sameCurrency
  const php = reprice ? phpAmount(original, fx) : round2(Number(before.income) || Number(before.expense))

  // Mark the row as edited by this key, once: an earlier edit tag is replaced.
  const base = body.notes !== undefined ? String(body.notes ?? '') : String(before.notes ?? '')
  const text = base.replace(EDITED_TAG_RE, '').trim().slice(0, MAX_NOTES)
  const tag = `(edited via ${keyName})`

  const update = {
    date: body.date ?? before.date,
    category: category ? category.name : before.category,
    income: isIncome ? php : 0,
    expense: isIncome ? 0 : php,
    notes: text ? `${text} ${tag}` : tag,
    account_id: accountId,
    from_account_id: fromAccountId,
    currency,
    original_amount: original,
    fx_rate: fx
  }
  const after = { ...before, ...update }
  const rates = reprice && currency !== 'PHP' ? { [currency]: { rate: fx, date: dayOf(update.date) } } : {}
  return commitEntries(db, userId, null, [after], rates,
    { before: publicTx(before, names), after: publicTx(after, names) }, null, before)
}

// Rename a custom category and/or set its kind. Transactions and budget rows
// store the category NAME as text, so a rename updates both or they would be
// orphaned. Built-in categories cannot be renamed. kind can be set on any
// expense category, including built-ins. Income categories stay kind "income".
async function patchCategory(db: any, userId: string, oldName: string, body: any) {
  const unknown = Object.keys(body).filter((k) => k !== 'name' && k !== 'kind')
  if (unknown.length) throw new ApiError(400, `Cannot change ${unknown.join(', ')}. Only name and kind can be changed; a category's type is fixed.`)
  const wantsName = body.name !== undefined
  const wantsKind = body.kind !== undefined
  if (!wantsName && !wantsKind) throw new ApiError(400, 'Nothing to change. Send name, kind, or both.')

  const cats = await loadCategories(db, userId)
  const stored = await fetchCategoryKinds(db, userId)
  const wanted = oldName.trim().toLowerCase()
  const current = cats.custom.find((c) => String(c.name).toLowerCase() === wanted)
  const builtin = [...INCOME_CATEGORIES, ...EXPENSE_CATEGORIES, ...SYSTEM_CATEGORIES].find((c) => c.toLowerCase() === wanted)
  const expenseName = cats.expense.find((c) => c.toLowerCase() === wanted)
  const canonical = current?.name || builtin || expenseName
  if (!canonical) throw new ApiError(404, `No custom category named "${oldName}".`)
  const isIncome = (current?.type === 'income')
    || INCOME_CATEGORIES.some((c) => c.toLowerCase() === wanted)
    || CARRYOVER_INCOME_CATEGORIES.some((c) => c.toLowerCase() === wanted)
  const type = isIncome ? 'income' : (current?.type || 'expense')
  const beforeKind = isIncome ? 'income' : kindOf(canonical, stored)
  const nextKind = wantsKind ? parseKind(body.kind) : null
  if (nextKind && isIncome) throw new ApiError(400, 'Income categories are kind "income" and that cannot be changed.')

  let newName = canonical
  let updated = { transactions: 0, budget: 0 }

  if (wantsName) {
    const name = String(body.name ?? '').trim()
    if (!name || name.length > 32) throw new ApiError(400, 'name is required (max 32 characters).')
    if (!current) throw new ApiError(400, `"${oldName}" is a built-in category and cannot be renamed.`)
    if (name !== current.name) {
      const taken = [
        ...INCOME_CATEGORIES, ...EXPENSE_CATEGORIES, ...SYSTEM_CATEGORIES,
        ...cats.custom.filter((c) => c !== current).map((c) => c.name)
      ]
      if (taken.some((c) => c.toLowerCase() === name.toLowerCase())) {
        throw new ApiError(409, `A category named "${name}" already exists.`)
      }
      // budget has one row per (user, category): refuse if one already sits on the new name.
      const clash = unwrap(await db.from('budget').select('category').eq('user_id', userId).eq('category', name))
      if ((clash as any[]).length) throw new ApiError(409, `A budget row for "${name}" already exists.`)

      const oldReal = current.name
      const saveList = async (list: any[]) =>
        unwrap(await db.from('settings').upsert(
          { key: 'custom_categories', value: JSON.stringify(list), user_id: userId },
          { onConflict: 'user_id,key' }
        ))
      const rename = async (table: string, from: string, to: string) =>
        unwrap(await db.from(table).update({ category: to }).eq('user_id', userId).eq('category', from).select('category')) as any[]

      await saveList(cats.custom.map((c) => (c === current ? { ...c, name } : c)))
      try {
        const tx = await rename('transactions', oldReal, name)
        const bud = await rename('budget', oldReal, name)
        if (nextKind) await setCategoryKind(db, userId, name, nextKind, oldReal)
        else await moveCategoryKind(db, userId, oldReal, name)
        newName = name
        updated = { transactions: tx.length, budget: bud.length }
      } catch (e) {
        // Best effort to put everything back so nothing is left half renamed.
        // (Nothing else can legitimately hold the new name: it was checked free.)
        for (const t of ['transactions', 'budget']) {
          await db.from(t).update({ category: oldReal }).eq('user_id', userId).eq('category', name)
        }
        await saveList(cats.custom)
        throw e
      }
    }
  }

  if (nextKind && newName === canonical) await setCategoryKind(db, userId, canonical, nextKind)
  const afterKind = nextKind || (isIncome ? 'income' : kindOf(newName, await fetchCategoryKinds(db, userId)))
  return {
    before: { name: canonical, type, kind: beforeKind },
    after: { name: newName, type, kind: afterKind },
    updated
  }
}

// Calculate across the full ledger before slicing by month. A later conversion
// can change the amount retained, and a purchase may use a prior month's reserve.
async function reportingPlan(db: any, userId: string, accounts: any[], txs: any[], transfers: any[], today: string) {
  const prefs: Record<string,string> = Object.create(null)
  if (paycheckWallets(accounts)) {
    const settings = await fetchAll(() => db.from('settings').select('id,key,value', { count: 'exact' })
      .eq('user_id', userId).like('key', 'voo:%'))
    for (const {key, value} of settings) prefs[key] = value
  }
  const paydays: Record<string, any>[] = []
  const entries = budgetEntries(txs, transfers, accounts, today, prefs, paydays)
  return { rows: planRows(entries, accounts, transfers), paydays, mode: vooMode(prefs, today) }
}

async function period(db: any, userId: string, q: URLSearchParams, report = false) {
  const { month, start, end } = monthBounds(q.get('month'))
  const today = todayISO()
  const [kinds, snap, prefs] = await Promise.all([
    fetchCategoryKinds(db, userId), walletSnapshot(db, userId, false, today), readSettingJson(db, userId, 'paycheck_plan')
  ])
  const plan = paycheckFlow(snap.wallets, snap.txs, today, prefs)
  const within = (t: any) => dayOf(t.date) >= start && dayOf(t.date) < end
  const {rows: allRows, paydays, mode} = await reportingPlan(db, userId, snap.accounts, snap.txs, snap.transfers, today)
  const rows = allRows.filter(within)
  const t = totalsOf(rows)
  const names = accountNameMap(snap.accounts)
  const common = {
    month,
    ...(plan ? { paycheck_plan: {
      ...plan, voo_mode: mode, voo_per_paycheck_usd: mode === 'manual' ? null : plan.voo_per_paycheck_usd,
      allocations: paydays.filter(within).map(p => ({
        date: p.date, automatic: p.automatic, usd: p.original_amount, php: p.expense, fx_rate: p.fx_rate
      }))
    } } : {}),
    left: round2(t.income - t.expense),
    breakdown: summarize(rows, kinds),
    wallets: snap.wallets,
    by_currency: byCurrency(planRows(snap.txs.filter(within), snap.accounts, snap.transfers.filter(within)))
  }
  if (report) return {
    ...common,
    total_income: round2(t.income),
    total_expenses: round2(t.expense),
    income: categoryRows(t.byCat, 'income', true, names),
    expenses: categoryRows(t.byCat, 'expense', true, names)
  }
  return {
    ...common,
    income: round2(t.income - t.carried),
    carried_over: round2(t.carried),
    available: round2(t.income),
    expenses: round2(t.expense),
    income_by_category: categoryRows(t.byCat, 'income', false, names),
    expenses_by_category: categoryRows(t.byCat, 'expense', false, names)
  }
}

async function getHistory(db: any, userId: string) {
  const [txs, transfers, accounts, kinds] = await Promise.all([
    ledgerRows(db, userId, 'transactions'), ledgerRows(db, userId, 'transfers'),
    loadUserAccounts(db, userId), fetchCategoryKinds(db, userId)
  ])
  const grouped = new Map<string, any[]>()
  // Wallet activity also appears in History in months with a zero plan total.
  for (const list of [txs, transfers]) {
    for (const row of list) {
      const month = dayOf(row.date).slice(0, 7)
      if (!grouped.has(month)) grouped.set(month, [])
    }
  }
  const { rows } = await reportingPlan(db, userId, accounts, txs, transfers, todayISO())
  for (const row of rows) {
    const key = dayOf(row.date).slice(0, 7)
    grouped.get(key)!.push(row)
  }
  return {
    months: [...grouped.entries()].sort(([a],[b]) => b.localeCompare(a)).map(([month, rows]) => {
      const t = totalsOf(rows)
      return {
        month,
        income: round2(t.income - t.carried),
        carried_over: round2(t.carried),
        available: round2(t.income),
        expenses: round2(t.expense),
        left: round2(t.income - t.expense),
        breakdown: summarize(rows, kinds)
      }
    })
  }
}

async function getBudget(db: any, userId: string, q: URLSearchParams) {
  const { month, start, end } = monthBounds(q.get('month'))
  const [cats, budgets, txs, transfers, accounts] = await Promise.all([
    loadCategories(db, userId),
    fetchAll(() => db.from('budget').select('id,category,amount', { count: 'exact' }).eq('user_id', userId)),
    ledgerRows(db, userId, 'transactions'),
    ledgerRows(db, userId, 'transfers'),
    loadUserAccounts(db, userId)
  ])
  const { rows } = await reportingPlan(db, userId, accounts, txs, transfers, todayISO())
  const t = totalsOf(rows.filter(row => row.date >= start && row.date < end && !row.from_account_id && row.plan_action !== 'release'))
  const row = (category: string, kind: 'income' | 'expense') => {
    const budgeted = round2(Number((budgets as any[]).find((b) => b.category === category)?.amount) || 0)
    const actual = round2(t.byCat[category]?.[kind] || 0)
    return { category, budgeted, actual, remaining: round2(budgeted - actual) }
  }
  return {
    month,
    income: cats.income.map((c) => row(c, 'income')),
    expenses: cats.expense.map((c) => row(c, 'expense'))
  }
}

async function putBudget(db: any, userId: string, body: any) {
  const items = itemsOf(body)
  const cats = await loadCategories(db, userId)
  const rows = items.map((item) => ({
    category: resolveCategory(cats, item?.category).name,
    amount: parseAmount(item?.amount, true),
    user_id: userId
  }))
  unwrap(await db.from('budget').upsert(rows, { onConflict: 'user_id,category' }))
  return { updated: rows.map((r) => ({ category: r.category, amount: r.amount })) }
}

function publicBill(b: any) {
  const [y, m, d] = todayISO().split('-').map(Number)
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate()
  // A due day past the end of a short month falls on its last day.
  const due = Math.min(b.due_day, daysInMonth)
  return {
    id: b.id,
    name: b.name,
    amount: b.amount == null ? null : round2(b.amount),
    due_day: b.due_day,
    remind_days_before: b.remind_days_before,
    days_until_due: due >= d ? due - d : daysInMonth - d + b.due_day,
    is_active: b.is_active,
    notes: b.notes || null
  }
}

async function getBills(db: any, userId: string) {
  const rows = await fetchAll(() => db.from('bills').select('*', { count:'exact' }).eq('user_id', userId).order('due_day'))
  return { bills: rows.map(publicBill) }
}

const MAX_BILL_NAME = 60
const MAX_BILL_NOTES = 200
const BILL_FIELDS = ['name', 'amount', 'due_day', 'remind_days_before', 'notes', 'is_active']

function parseBillName(v: unknown): string {
  const s = String(v ?? '').trim()
  if (!s || s.length > MAX_BILL_NAME) throw new ApiError(400, `name is required (max ${MAX_BILL_NAME} characters).`)
  return s
}

function parseDueDay(v: unknown): number {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 31) {
    throw new ApiError(400, `due_day must be a whole number from 1 to 31, got "${v}"`)
  }
  return n
}

function parseRemindBefore(v: unknown): number {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 30) {
    throw new ApiError(400, `remind_days_before must be a whole number from 1 to 30, got "${v}"`)
  }
  return n
}

// A bill's amount may be left empty (varies month to month); null clears it.
function parseBillAmount(v: unknown): number | null {
  return v == null || v === '' ? null : parseAmount(v, true)
}

function parseBool(v: unknown, field: string): boolean {
  if (typeof v !== 'boolean') throw new ApiError(400, `${field} must be true or false.`)
  return v
}

async function postBills(db: any, userId: string, keyName: string, body: any) {
  const items = itemsOf(body)
  const rows = items.map((item, i) => {
    try {
      if (!item || typeof item !== 'object') throw new ApiError(400, 'each item must be an object.')
      const unknown = Object.keys(item).filter((k) => !BILL_FIELDS.includes(k))
      if (unknown.length) throw new ApiError(400, `Unknown field ${unknown.join(', ')}. Allowed: ${BILL_FIELDS.join(', ')}.`)
      if (item.due_day === undefined) throw new ApiError(400, 'due_day is required (1 to 31).')
      const notes = String(item.notes ?? '').trim().slice(0, MAX_BILL_NOTES)
      return {
        user_id: userId,
        name: parseBillName(item.name),
        amount: parseBillAmount(item.amount),
        due_day: parseDueDay(item.due_day),
        remind_days_before: item.remind_days_before === undefined ? 3 : parseRemindBefore(item.remind_days_before),
        notes: tagged(notes, keyName),
        is_active: item.is_active === undefined ? true : parseBool(item.is_active, 'is_active')
      }
    } catch (e) {
      if (e instanceof ApiError && items.length > 1) throw new ApiError(e.status, `Item ${i + 1}: ${e.message}`)
      throw e
    }
  })
  const saved = unwrap(await db.from('bills').insert(rows).select()) as any[]
  return { saved: saved.length, bills: saved.map(publicBill) }
}

async function patchBill(db: any, userId: string, keyName: string, id: string, body: any) {
  const unknown = Object.keys(body).filter((k) => !BILL_FIELDS.includes(k))
  if (unknown.length) throw new ApiError(400, `Cannot change ${unknown.join(', ')}. Allowed: ${BILL_FIELDS.join(', ')}.`)
  const update: Record<string, unknown> = {}
  if (body.name !== undefined) update.name = parseBillName(body.name)
  if (body.amount !== undefined) update.amount = parseBillAmount(body.amount)
  if (body.due_day !== undefined) update.due_day = parseDueDay(body.due_day)
  if (body.remind_days_before !== undefined) update.remind_days_before = parseRemindBefore(body.remind_days_before)
  if (body.is_active !== undefined) update.is_active = parseBool(body.is_active, 'is_active')
  if (body.notes !== undefined) {
    update.notes = tagged(String(body.notes ?? '').trim().slice(0, MAX_BILL_NOTES), keyName)
  }
  if (!Object.keys(update).length) throw new ApiError(400, `Nothing to change. Send at least one of: ${BILL_FIELDS.join(', ')}.`)

  const before = unwrap(await db.from('bills').select('*').eq('id', id).eq('user_id', userId).maybeSingle())
  if (!before) throw new ApiError(404, `No bill with id ${id}.`)
  unwrap(await db.from('bills').update(update).eq('id', id).eq('user_id', userId))
  const after = unwrap(await db.from('bills').select('*').eq('id', id).eq('user_id', userId).maybeSingle())
  return { before: publicBill(before), after: publicBill(after) }
}

const publicLoan = (l: any, names: Record<string, string> = {}) => ({
  id: l.id,
  borrower: l.borrower,
  amount: round2(l.amount),
  date_lent: l.date_lent,
  remind_every_days: l.remind_every_days,
  deduct: !!l.deduct,
  is_settled: !!l.is_settled,
  settled_at: l.settled_at || null,
  notes: l.notes || null,
  lend_transaction_id: l.lend_tx_id || null,
  repay_transaction_id: l.repay_tx_id || null,
  account_id: l.account_id || null,
  repay_account_id: l.repay_account_id || null,
  account: l.account_id ? (names[l.account_id] ?? null) : null,
  repay_account: l.repay_account_id ? (names[l.repay_account_id] ?? null) : null
})

async function getLoans(db: any, userId: string) {
  const rows = await fetchAll(() => db.from('loans').select('*', { count:'exact' }).eq('user_id', userId).order('date_lent', { ascending:false }))
  const names = await accountNames(db, userId)
  const loans = rows.map((l) => publicLoan(l, names))
  return {
    total_outstanding: round2(loans.filter((l) => !l.is_settled).reduce((s, l) => s + l.amount, 0)),
    loans
  }
}

// Same wording the Loans page writes on the linked Loan expense.
const lendNote = (borrower: string, notes: string | null) =>
  `Lent to ${borrower}${notes ? ` — ${notes}` : ''}`

const tagged = (text: string, keyName: string) => {
  const tag = `(via ${keyName})`
  return text ? `${text} ${tag}` : tag
}

function parseBorrower(v: unknown): string {
  const s = String(v ?? '').trim()
  if (!s || s.length > MAX_BORROWER) throw new ApiError(400, `borrower is required (max ${MAX_BORROWER} characters).`)
  return s
}

function parseRemindDays(v: unknown): number {
  const n = Number(v)
  if (!Number.isInteger(n) || n < 1 || n > 365) {
    throw new ApiError(400, `remind_every_days must be a whole number from 1 to 365, got "${v}"`)
  }
  return n
}

function parseLoanNotes(v: unknown): string {
  return String(v ?? '').trim().slice(0, MAX_LOAN_NOTES)
}

// Adds loans the way the Loans page does: with `deduct` on (the default), a
// Loan expense is recorded on the date lent so it lowers available money.
// `link_transaction_id` adopts a Loan expense that already exists instead of
// creating a second one, for money that was logged as an expense by mistake.
async function postLoans(db: any, userId: string, keyName: string, body: any) {
  const items = itemsOf(body)
  const today = todayISO()
  const accounts = await loadUserAccounts(db, userId)

  const linkIds: string[] = items.map((it) => it?.link_transaction_id).filter((v) => v != null).map(String)
  for (const id of linkIds) {
    if (!UUID_RE.test(id)) throw new ApiError(400, `link_transaction_id must be a full transaction id, got "${id}"`)
  }
  if (new Set(linkIds).size !== linkIds.length) throw new ApiError(400, 'The same link_transaction_id appears twice.')
  const linkable = new Map<string, any>()
  const alreadyLinked = new Set<string>()
  if (linkIds.length) {
    const txs = unwrap(await db.from('transactions').select('*').eq('user_id', userId).in('id', linkIds)) as any[]
    for (const t of txs) linkable.set(t.id, t)
    const taken = unwrap(await db.from('loans').select('lend_tx_id').eq('user_id', userId).in('lend_tx_id', linkIds)) as any[]
    for (const l of taken) alreadyLinked.add(l.lend_tx_id)
  }

  const since = new Date(Date.now() - DUPLICATE_WINDOW_MS).toISOString()
  const recent = unwrap(await db.from('loans').select('borrower, amount, date_lent').eq('user_id', userId).gte('created_at', since)) as any[]

  // Validate everything first so a bad item never leaves a half-saved batch.
  const plans = items.map((item, i) => {
    try {
      if (!item || typeof item !== 'object') throw new ApiError(400, 'each item must be an object.')
      const borrower = parseBorrower(item.borrower)
      const amount = parseAmount(item.amount)
      const linkId = item.link_transaction_id == null ? null : String(item.link_transaction_id)
      const linked = linkId ? linkable.get(linkId) : null
      if (linkId) {
        if (!linked) throw new ApiError(404, `No transaction with id ${linkId}.`)
        if (linked.category !== LOAN_CATEGORY || !(Number(linked.expense) > 0)) {
          throw new ApiError(400, `Transaction ${linkId} is not a Loan expense, so it cannot be linked.`)
        }
        if (alreadyLinked.has(linkId)) throw new ApiError(409, `Transaction ${linkId} already belongs to a loan.`)
        if (round2(linked.expense) !== amount) {
          throw new ApiError(400, `amount ${amount} does not match the linked transaction's ${round2(linked.expense)}.`)
        }
      }
      const date = item.date_lent ?? linked?.date ?? today
      if (!isValidDate(date)) throw new ApiError(400, `date_lent must look like YYYY-MM-DD, got "${item.date_lent}"`)
      const remind = item.remind_every_days == null ? 7 : parseRemindDays(item.remind_every_days)
      const deduct = item.deduct ?? item.affect_balance ?? true
      if (typeof deduct !== 'boolean') throw new ApiError(400, 'deduct must be true or false.')
      if (linked && !deduct) throw new ApiError(400, 'A linked loan always deducts; leave deduct out or set it to true.')
      const notes = parseLoanNotes(item.notes)
      const wallet = item.account == null || item.account === '' ? null : requirePhpWallet(accounts, item.account)
      const repay = item.repay_account == null || item.repay_account === '' ? null : requirePhpWallet(accounts, item.repay_account)
      const dupe = recent.some((l) =>
        String(l.borrower).toLowerCase() === borrower.toLowerCase() &&
        round2(l.amount) === amount && l.date_lent === date)
      if (dupe) throw new ApiError(409, `A loan to ${borrower} for ${amount} on ${date} was just saved. Not saving it twice.`)
      return { borrower, amount, date, remind, deduct, notes, linkId, accountId: wallet?.id ?? null, repayAccountId: repay?.id ?? null }
    } catch (e) {
      if (e instanceof ApiError && items.length > 1) throw new ApiError(e.status, `Item ${i + 1}: ${e.message}`)
      throw e
    }
  })

  const created: string[] = []
  const rollback = async () => {
    if (created.length) await db.from('transactions').delete().in('id', created).eq('user_id', userId)
  }
  const rows = []
  try {
    for (const p of plans) {
      let lendTxId = p.linkId
      if (p.deduct && !lendTxId) {
        const tx = unwrap(
          await db.from('transactions').insert({
            date: p.date,
            category: LOAN_CATEGORY,
            income: 0,
            expense: p.amount,
            notes: tagged(lendNote(p.borrower, p.notes || null), keyName),
            user_id: userId,
            account_id: p.accountId,
            currency: 'PHP',
            original_amount: p.amount,
            fx_rate: 1
          }).select('id').single()
        )
        created.push(tx.id)
        lendTxId = tx.id
      } else if (lendTxId && p.accountId) {
        unwrap(await db.from('transactions').update({
          account_id: p.accountId,
          currency: 'PHP',
          original_amount: p.amount,
          fx_rate: 1
        }).eq('id', lendTxId).eq('user_id', userId))
      }
      rows.push({
        user_id: userId,
        borrower: p.borrower,
        amount: p.amount,
        date_lent: p.date,
        remind_every_days: p.remind,
        notes: tagged(p.notes, keyName),
        deduct: p.deduct,
        is_settled: false,
        lend_tx_id: lendTxId,
        account_id: p.accountId,
        repay_account_id: p.repayAccountId
      })
    }
    const saved = unwrap(await db.from('loans').insert(rows).select()) as any[]
    const names = accountNameMap(accounts)
    return { saved: saved.length, loans: saved.map((l) => publicLoan(l, names)) }
  } catch (e) {
    await rollback()
    throw e
  }
}

const LOAN_EDIT_FIELDS = ['borrower', 'amount', 'date_lent', 'notes', 'remind_every_days']

// Settle, un-settle or edit one loan, with the same side effects as the
// Loans page: settling a deducted loan adds the amount back as Loan income,
// un-settling removes that income again, and editing keeps the linked Loan
// expense's amount, date and note in step.
async function patchLoan(db: any, userId: string, keyName: string, id: string, body: any) {
  const allowed = [...LOAN_EDIT_FIELDS, 'is_settled', 'settled_at', 'account', 'repay_account']
  const unknown = Object.keys(body).filter((k) => !allowed.includes(k))
  if (unknown.length) throw new ApiError(400, `Cannot change ${unknown.join(', ')}. Allowed: ${allowed.join(', ')}.`)
  if (body.is_settled != null && typeof body.is_settled !== 'boolean') throw new ApiError(400, 'is_settled must be true or false.')
  if (body.settled_at != null && body.is_settled !== true) throw new ApiError(400, 'settled_at only goes with is_settled: true.')
  const settledAt = body.settled_at ?? todayISO()
  if (!isValidDate(settledAt)) throw new ApiError(400, `settled_at must look like YYYY-MM-DD, got "${body.settled_at}"`)

  const accounts = await loadUserAccounts(db, userId)
  const load = async () => {
    const row = unwrap(await db.from('loans').select('*').eq('id', id).eq('user_id', userId).maybeSingle())
    if (!row) throw new ApiError(404, `No loan with id ${id}.`)
    return row
  }
  let loan = await load()

  const edits = LOAN_EDIT_FIELDS.filter((k) => body[k] !== undefined)
  // Validate edits before changing anything. account / repay_account are PHP wallets only.
  const accountId = body.account === undefined
    ? (loan.account_id ?? null)
    : (body.account == null || body.account === '' ? null : requirePhpWallet(accounts, body.account).id)
  const repayId = body.repay_account === undefined
    ? (loan.repay_account_id ?? null)
    : (body.repay_account == null || body.repay_account === '' ? null : requirePhpWallet(accounts, body.repay_account).id)
  const next = {
    borrower: body.borrower !== undefined ? parseBorrower(body.borrower) : loan.borrower,
    amount: body.amount !== undefined ? parseAmount(body.amount) : round2(loan.amount),
    date_lent: body.date_lent !== undefined ? body.date_lent : loan.date_lent,
    notes: body.notes !== undefined ? (parseLoanNotes(body.notes) ? tagged(parseLoanNotes(body.notes), keyName) : null) : loan.notes,
    remind_every_days: body.remind_every_days !== undefined ? parseRemindDays(body.remind_every_days) : loan.remind_every_days
  }
  if (!isValidDate(next.date_lent)) throw new ApiError(400, `date_lent must look like YYYY-MM-DD, got "${body.date_lent}"`)
  const willBeSettled = body.is_settled === false ? false : !!loan.is_settled
  if (edits.length && willBeSettled) {
    throw new ApiError(409, 'This loan is already settled. Send is_settled: false first (or in the same request) to change it.')
  }

  // Lock and re-read the loan in Postgres before creating or removing money.
  const transition = async (paid: boolean) => unwrap(await db.rpc('set_loan_settlement', {
    p_user_id: userId, p_loan_id: id, p_settled: paid, p_date: paid ? settledAt : null,
    p_account_id: repayId, p_key_name: keyName
  }))
  if (body.is_settled === false) loan = await transition(false)

  // A repeated settlement must not move the original repayment between wallets.
  const editRepayment = body.repay_account !== undefined && body.is_settled !== true
  const walletTouched = body.account !== undefined || editRepayment
  if (edits.length || walletTouched) {
    if (loan.deduct && loan.lend_tx_id && (edits.length || body.account !== undefined)) {
      const txUpdate: Record<string, unknown> = {
        account_id: accountId,
        currency: 'PHP',
        original_amount: edits.length ? next.amount : round2(loan.amount),
        fx_rate: 1
      }
      if (edits.length) {
        txUpdate.date = next.date_lent
        txUpdate.expense = next.amount
        txUpdate.notes = lendNote(next.borrower, next.notes)
      }
      unwrap(await db.from('transactions').update(txUpdate).eq('id', loan.lend_tx_id).eq('user_id', userId))
    }
    const loanUpdate: Record<string, unknown> = {}
    if (edits.length) Object.assign(loanUpdate, next)
    if (body.account !== undefined) loanUpdate.account_id = accountId
    if (editRepayment) loanUpdate.repay_account_id = repayId
    unwrap(await db.from('loans').update(loanUpdate).eq('id', id).eq('user_id', userId))
    loan = await load()
    if (editRepayment && loan.repay_tx_id) {
      unwrap(await db.from('transactions').update({
        account_id: repayId,
        currency: 'PHP',
        original_amount: round2(loan.amount),
        fx_rate: 1
      }).eq('id', loan.repay_tx_id).eq('user_id', userId))
    }
  }

  if (body.is_settled === true) loan = await transition(true)

  return { loan: publicLoan(loan, accountNameMap(accounts)) }
}

// ── Wallets, transfers, rates ──────────────────────────────────────────────

const ACCOUNT_FIELDS = ['name', 'currency', 'kind', 'opening_balance', 'opening_date', 'opening_rate']
const ACCOUNT_PATCH_FIELDS = [...ACCOUNT_FIELDS, 'is_active', 'sort_order']
const TRANSFER_FIELDS = ['from', 'to', 'from_amount', 'to_amount', 'rate', 'fee', 'date', 'notes', 'plan_action']

function planAction(action: unknown, from: any, to: any) {
  if (action == null) return null
  if (from.currency === 'PHP' && to.currency === 'PHP') {
    if (action === 'save' && from.kind === 'spending' && to.kind === 'savings') return action
    if (action === 'release' && from.kind === 'savings' && to.kind === 'spending') return action
  }
  throw new ApiError(400, 'Use save from spending to savings, release from savings to spending (both PHP), or null to clear plan_action.')
}

function parseAccountName(v: unknown): string {
  const s = String(v ?? '').trim()
  if (!s || s.length > MAX_ACCOUNT_NAME) throw new ApiError(400, `name is required (max ${MAX_ACCOUNT_NAME} characters).`)
  return s
}

function parseAccountKind(v: unknown): string {
  const k = String(v ?? '').trim().toLowerCase()
  if (k !== 'spending' && k !== 'savings') throw new ApiError(400, 'kind must be "spending" or "savings".')
  return k
}

function knownFields(body: any, allowed: string[]) {
  const unknown = Object.keys(body).filter((k) => !allowed.includes(k))
  if (unknown.length) throw new ApiError(400, `Unknown field ${unknown.join(', ')}. Allowed: ${allowed.join(', ')}.`)
}

// PHP is always valued at 1. A foreign wallet uses its average in-rate, then the
// latest remembered rate, then its opening rate. Otherwise the caller must supply one.
function foreignBookRate(wallet: any, avg: number | null, rates: Record<string, { rate?: number }>): number | null {
  if (avg != null && Number.isFinite(avg) && avg > 0) return avg
  const latest = rates[wallet.currency]?.rate
  if (latest != null && Number(latest) > 0) return Number(latest)
  if (wallet.opening_rate != null && wallet.opening_rate !== '' && Number(wallet.opening_rate) > 0) return Number(wallet.opening_rate)
  return null
}

function bookRateFor(wallet: any, avg: number | null, rates: Record<string, { rate?: number }>) {
  if (wallet.currency === 'PHP') return 1
  const rate = foreignBookRate(wallet, avg, rates)
  if (rate == null) {
    throw new ApiError(400, `A PHP rate is required to value ${wallet.currency} in "${wallet.name}". Set one with PUT /rates/${wallet.currency}, or add income with fx_rate. The API never guesses a rate.`)
  }
  return rate
}

function toRateFor(toW: any, fromW: any, bookRate: number, toAvg: number | null, rates: Record<string, { rate?: number }>, fromAmount: number, toAmount: number, fee: number) {
  if (toW.currency === 'PHP') return 1
  if (toW.currency === fromW.currency) return bookRate
  // Money arriving in a foreign wallet uses the latest rate first, like Wallets.
  const latest = Number(rates[toW.currency]?.rate)
  const known = latest > 0 ? latest : foreignBookRate(toW, toAvg, rates)
  if (known != null) return known
  const deal = dealRate(fromW.currency, toW.currency, fromAmount, toAmount, fee)
  if (deal) return deal.rate
  throw new ApiError(400, `A PHP rate is required to value ${toW.currency} in "${toW.name}". Set one with PUT /rates/${toW.currency}. The API never guesses a rate.`)
}

function assertOnOrAfterOpening(date: string, wallets: any[]) {
  for (const w of wallets) {
    if (dayOf(date) < dayOf(w.opening_date)) {
      throw new ApiError(400, `date must be on or after ${w.name}'s opening date (${dayOf(w.opening_date)}).`)
    }
  }
}

function parseOptionalRate(v: unknown): number | null {
  if (v == null || v === '') return null
  const n = typeof v === 'string' ? Number(v.replace(/,/g, '')) : Number(v)
  if (!Number.isFinite(n) || n <= 0 || n > MAX_FX_RATE) {
    throw new ApiError(400, `rate must be a finite number greater than 0 and at most ${MAX_FX_RATE}, got "${v}"`)
  }
  return n
}

function computeLegs(fromW: any, toW: any, fromAmount: number, fee: number, toAmount: number | null, rate: number | null) {
  if (!(fee >= 0) || fee >= fromAmount) throw new ApiError(400, 'fee must be zero or more and less than from_amount.')
  let toAmt = toAmount
  if (toAmt == null) {
    if (fromW.currency === toW.currency) toAmt = round2(fromAmount - fee)
    else if (rate != null) toAmt = round2((fromAmount - fee) * rate)
    else throw new ApiError(400, 'to_amount is required when the wallets use different currencies, unless rate is given.')
  }
  if (!(toAmt > 0)) throw new ApiError(400, 'to_amount must be a positive number.')
  return { fromAmount: round2(fromAmount), toAmount: round2(toAmt), fee: round2(fee) }
}

function conversionRates(fromW: any, toW: any, fromAmount: number, toAmount: number, fee: number, date: string): RateUpdates {
  const deal = dealRate(fromW.currency, toW.currency, fromAmount, toAmount, fee)
  return deal ? { [deal.currency]: { rate: deal.rate, date } } : {}
}

function gapEntry(userId: string, keyName: string, existingId: string | null, gap: number, fromName: string, toName: string, date: string) {
  if (round2(Math.abs(gap)) < 0.01) return null
  const abs = round2(Math.abs(gap))
  const loss = gap > 0
  const category = loss ? FX_FEE_CATEGORY : FX_GAIN_CATEGORY
  return {
    id: existingId || crypto.randomUUID(),
    date,
    category,
    income: loss ? 0 : abs,
    expense: loss ? abs : 0,
    notes: tagged(`FX gap: ${fromName} → ${toName}`, keyName),
    account_id: null,
    currency: 'PHP',
    original_amount: abs,
    fx_rate: 1,
    user_id: userId
  }
}

function publicTransfer(tr: any, accounts: any[], gap: any, names: Record<string, string>) {
  const from = accounts.find((a) => a.id === tr.from_account_id)
  const to = accounts.find((a) => a.id === tr.to_account_id)
  return {
    id: tr.id,
    date: dayOf(tr.date),
    from: from?.name ?? null,
    to: to?.name ?? null,
    from_account_id: tr.from_account_id,
    to_account_id: tr.to_account_id,
    from_amount: round2(Number(tr.from_amount)),
    to_amount: round2(Number(tr.to_amount)),
    fee: round2(Number(tr.fee_amount) || 0),
    ...(tr.plan_action ? { plan_action: tr.plan_action } : {}),
    notes: tr.notes || null,
    fee_tx_id: tr.fee_tx_id || null,
    gap: gap ? publicTx(gap, names) : null
  }
}

function splitTransfer(view: any) {
  const { gap, ...transfer } = view
  return { transfer, gap }
}

async function walletHasActivity(db: any, userId: string, id: string) {
  const refs = [['transactions','account_id'], ['transactions','from_account_id'],
    ['transfers','from_account_id'], ['transfers','to_account_id'], ['wallet_checks','account_id']]
  const matches = await Promise.all(refs.map(([table, key]) =>
    db.from(table).select('id').eq('user_id', userId).eq(key, id).limit(1).then(unwrap)))
  return matches.some(rows => rows.length > 0)
}

async function getAccounts(db: any, userId: string, q: URLSearchParams) {
  const all = q.get('all') === '1' || q.get('all') === 'true'
  const today = todayISO()
  const date = q.get('date') ?? today
  if (!isValidDate(date) || date > today) throw new ApiError(400, 'Use a Manila date through today (YYYY-MM-DD).')
  const snap = await walletSnapshot(db, userId, all, date)
  return { ...(q.has('date') ? { as_of: date } : {}), wallets: snap.wallets, totals: snap.totals }
}

async function postAccount(db: any, userId: string, body: any) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'Request body must be a wallet object.')
  knownFields(body, ACCOUNT_FIELDS)
  const name = parseAccountName(body.name)
  const currency = body.currency == null || body.currency === '' ? 'PHP' : parseCurrencyCode(body.currency)
  const kind = body.kind == null || body.kind === '' ? 'spending' : parseAccountKind(body.kind)
  const opening_balance = body.opening_balance == null || body.opening_balance === '' ? 0 : parseSignedAmount(body.opening_balance, 'opening_balance')
  const opening_date = body.opening_date == null || body.opening_date === '' ? todayISO() : body.opening_date
  if (!isValidDate(opening_date)) throw new ApiError(400, `opening_date must look like YYYY-MM-DD, got "${body.opening_date}"`)
  let opening_rate: number | null = null
  if (body.opening_rate != null && body.opening_rate !== '') {
    if (currency === 'PHP') throw new ApiError(400, 'opening_rate is only for foreign wallets.')
    opening_rate = parseFxRate(body.opening_rate, currency)
  }
  const existing = await loadUserAccounts(db, userId)
  if (existing.some((a) => String(a.name).toLowerCase() === name.toLowerCase())) {
    throw new ApiError(409, `A wallet named "${name}" already exists.`)
  }
  const saved = unwrap(await db.from('accounts').insert({
    user_id: userId,
    name,
    currency,
    kind,
    opening_balance,
    opening_rate,
    opening_date,
    is_active: true,
    sort_order: 0
  }).select().single())
  const snap = await walletSnapshot(db, userId, true)
  return { account: snap.wallets.find((w) => w.id === saved.id) }
}

async function patchAccount(db: any, userId: string, id: string, body: any) {
  knownFields(body, ACCOUNT_PATCH_FIELDS)
  if (!ACCOUNT_PATCH_FIELDS.some((k) => body[k] !== undefined)) {
    throw new ApiError(400, `Nothing to change. Send at least one of: ${ACCOUNT_PATCH_FIELDS.join(', ')}.`)
  }
  const beforeSnap = await walletSnapshot(db, userId, true)
  const account = beforeSnap.accounts.find((a) => a.id === id)
  if (!account) throw new ApiError(404, `No wallet with id ${id}.`)
  const before = beforeSnap.wallets.find((w) => w.id === id)
  const update: Record<string, unknown> = {}
  if (body.name !== undefined) {
    const name = parseAccountName(body.name)
    if (beforeSnap.accounts.some((a) => a.id !== id && String(a.name).toLowerCase() === name.toLowerCase())) {
      throw new ApiError(409, `A wallet named "${name}" already exists.`)
    }
    update.name = name
  }
  if (body.kind !== undefined) update.kind = parseAccountKind(body.kind)
  if (body.opening_balance !== undefined) update.opening_balance = parseSignedAmount(body.opening_balance, 'opening_balance')
  if (body.opening_date !== undefined) {
    if (!isValidDate(body.opening_date)) throw new ApiError(400, `opening_date must look like YYYY-MM-DD, got "${body.opening_date}"`)
    update.opening_date = body.opening_date
  }
  if (body.is_active !== undefined) update.is_active = parseBool(body.is_active, 'is_active')
  if (body.sort_order !== undefined) update.sort_order = parseSortOrder(body.sort_order)
  let nextCurrency = account.currency
  if (body.currency !== undefined) {
    const currency = parseCurrencyCode(body.currency)
    if (currency !== account.currency) {
      if (await walletHasActivity(db, userId, id)) {
        throw new ApiError(409, 'Currency cannot change once a wallet has entries, transfers or balance checks.')
      }
      update.currency = currency
      nextCurrency = currency
      if (currency === 'PHP' && body.opening_rate === undefined) update.opening_rate = null
    }
  }
  if (body.opening_rate !== undefined) {
    if (body.opening_rate == null || body.opening_rate === '') update.opening_rate = null
    else {
      if (nextCurrency === 'PHP') throw new ApiError(400, 'opening_rate is only for foreign wallets.')
      update.opening_rate = parseFxRate(body.opening_rate, nextCurrency)
    }
  }
  unwrap(await db.from('accounts').update(update).eq('id', id).eq('user_id', userId))
  const afterSnap = await walletSnapshot(db, userId, true)
  return { before, after: afterSnap.wallets.find((w) => w.id === id) }
}

async function reconcileAccount(db: any, userId: string, keyName: string, id: string, body: any) {
  knownFields(body, ['actual', 'fx_rate', 'date', 'expected'])
  for (const field of ['actual', 'expected']) {
    const v = body[field]
    if (field === 'expected' && v === undefined) continue
    if (typeof v !== 'number' && !(typeof v === 'string' && v.replace(/,/g, '').trim())) {
      throw new ApiError(400, field + ' must be a balance in the wallet currency.')
    }
  }
  const actual = parseSignedAmount(body.actual, 'actual')
  const expected = body.expected === undefined ? null : parseSignedAmount(body.expected, 'expected')
  const date = body.date == null || body.date === '' ? todayISO() : body.date
  if (!isValidDate(date)) throw new ApiError(400, `date must look like YYYY-MM-DD, got "${body.date}"`)
  if (date > todayISO()) throw new ApiError(400, 'The statement date cannot be in the future.')
  const accounts = await loadUserAccounts(db, userId)
  const account = accounts.find((a) => a.id === id)
  if (!account) throw new ApiError(404, `No wallet with id ${id}.`)
  assertOnOrAfterOpening(date, [account])
  // A matching statement has no FX amount to convert. The RPC requires a
  // rate for any foreign difference and saves it alongside the adjustment.
  const fx = account.currency !== 'PHP' && (body.fx_rate == null || body.fx_rate === '')
    ? null
    : parseFxRate(body.fx_rate, account.currency)
  const result = await db.rpc('reconcile_wallet', {
    p_user_id: userId, p_account_id: id, p_date: date, p_actual: actual, p_expected: expected,
    p_currency: account.currency, p_kind: account.kind,
    p_fx_rate: fx, p_notes: tagged(`Reconciliation: balance set to ${actual.toFixed(2)}`, keyName)
  })
  const saved = unwrap(result)
  if (!saved.changed) return { changed: false, balance: saved.balance }
  return {
    changed: true,
    difference: saved.difference,
    balance: saved.balance,
    transaction: publicTx(saved.transaction, accountNameMap(accounts))
  }
}

async function getTransfers(db: any, userId: string, q: URLSearchParams) {
  const { month, start, end } = monthBounds(q.get('month'))
  const rows = await ledgerRows(db, userId, 'transfers', start, end)
  const ids = rows.map(r => r.fee_tx_id).filter(Boolean)
  const gaps = []
  for (let i = 0; i < ids.length; i += 80) {
    gaps.push(...unwrap(await db.from('transactions').select('*').eq('user_id', userId).in('id', ids.slice(i, i+80))))
  }
  const gapById: Record<string, any> = {}
  for (const g of gaps || []) gapById[g.id] = g
  const accounts = await loadUserAccounts(db, userId)
  const names = accountNameMap(accounts)
  const transfers = (rows || [])
    .slice()
    .sort((a, b) => (dayOf(a.date) < dayOf(b.date) ? 1 : dayOf(a.date) > dayOf(b.date) ? -1 : 0))
    .map((tr) => publicTransfer(tr, accounts, tr.fee_tx_id ? gapById[tr.fee_tx_id] || null : null, names))
  return { month, count: transfers.length, transfers }
}

async function saveTransfer(db: any, userId: string, keyName: string, body: any, requestId: RequestId, id?: string) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'Request body must be a transfer object.')
  knownFields(body, TRANSFER_FIELDS)
  if (id && !TRANSFER_FIELDS.some((k) => body[k] !== undefined)) {
    throw new ApiError(400, `Nothing to change. Send at least one of: ${TRANSFER_FIELDS.join(', ')}.`)
  }
  if (!id && (!body.from || !body.to)) throw new ApiError(400, 'from and to are required (wallet name or id).')
  if (!id && body.from_amount === undefined) throw new ApiError(400, 'from_amount is required.')
  const existing = id
    ? unwrap(await db.from('transfers').select('*').eq('id', id).eq('user_id', userId).maybeSingle())
    : null
  if (id && !existing) throw new ApiError(404, `No transfer with id ${id}.`)
  const snap = await walletSnapshot(db, userId, true)
  const names = accountNameMap(snap.accounts)
  const beforeGap = existing?.fee_tx_id
    ? unwrap(await db.from('transactions').select('*').eq('id', existing.fee_tx_id).eq('user_id', userId).maybeSingle())
    : null
  const fromW = body.from !== undefined
    ? requireActiveWallet(snap.accounts, body.from)
    : snap.accounts.find((a) => a.id === existing.from_account_id)
  const toW = body.to !== undefined
    ? requireActiveWallet(snap.accounts, body.to)
    : snap.accounts.find((a) => a.id === existing.to_account_id)
  if (!fromW || !toW) throw new ApiError(400, 'That transfer points at a wallet that no longer exists.')
  if (fromW.id === toW.id) throw new ApiError(400, 'from and to must be different wallets.')
  const fromAmount = parseAmount(body.from_amount === undefined ? existing.from_amount : body.from_amount)
  const fee = body.fee !== undefined
    ? (body.fee == null || body.fee === '' ? 0 : parseAmount(body.fee, true))
    : round2(Number(existing?.fee_amount) || 0)
  const rate = parseOptionalRate(body.rate)
  // Keep the original destination amount unless a new rate or same-currency
  // amount/fee should recalculate it. An explicit to_amount always wins.
  let toGiven: number | null = body.to_amount == null || body.to_amount === '' ? null : parseAmount(body.to_amount)
  const sameCurrency = fromW.currency === toW.currency
  const recalc = sameCurrency
    ? ['from', 'to', 'from_amount', 'fee'].some(k => body[k] !== undefined)
    : body.rate !== undefined
  if (existing && body.to_amount === undefined && !recalc) toGiven = round2(Number(existing.to_amount))
  const date = !existing && (body.date == null || body.date === '')
    ? todayISO() : body.date === undefined ? dayOf(existing.date) : body.date
  if (!isValidDate(date)) throw new ApiError(400, `date must look like YYYY-MM-DD, got "${body.date}"`)
  assertOnOrAfterOpening(date, [fromW, toW])
  const legs = computeLegs(fromW, toW, fromAmount, fee, toGiven, rate)
  const sameWallets = existing?.from_account_id === fromW.id && existing?.to_account_id === toW.id
  const sameMoney = sameWallets && legs.fromAmount === Number(existing.from_amount)
    && legs.toAmount === Number(existing.to_amount) && legs.fee === Number(existing.fee_amount)
  const requestedAction = body.plan_action === undefined ? existing?.plan_action : body.plan_action
  const action = sameMoney && date === existing.date && requestedAction === existing.plan_action
    ? requestedAction ?? null : planAction(requestedAction, fromW, toW)
  if (action && (!sameWallets || action !== existing.plan_action) && paycheckWallets(snap.wallets) && isHubTransfer(fromW, toW)) {
    throw new ApiError(400, 'Use a plain transfer for this route. Omit plan_action to avoid counting the same funds twice.')
  }
  let book = sameWallets ? existing.book_rate : null
  let toRate = sameWallets ? existing.to_rate : null
  let gapTx = beforeGap && { ...beforeGap, date }
  if (!sameMoney) {
    const fromPub = snap.wallets.find((w) => w.id === fromW.id)
    const toPub = snap.wallets.find((w) => w.id === toW.id)
    book = wiseRate(fromW, toW, legs.fromAmount, legs.toAmount, legs.fee) ?? book
    book ??= bookRateFor(fromW, fromPub?.avg_in_rate ?? null, snap.rates)
    toRate ??= toRateFor(toW, fromW, book, toPub?.avg_in_rate ?? null, snap.rates, legs.fromAmount, legs.toAmount, legs.fee)
    const gap = transferGapPhp({
      fromAmount: legs.fromAmount, toAmount: legs.toAmount, fromCur: fromW.currency, toCur: toW.currency, bookRate: book, toRate
    })
    gapTx = gapEntry(userId, keyName, existing?.fee_tx_id, gap, fromW.name, toW.name, date)
  }
  const transfer = {
    id: id ?? crypto.randomUUID(), user_id: userId, date,
    from_account_id: fromW.id, to_account_id: toW.id,
    from_currency: fromW.currency, to_currency: toW.currency,
    from_amount: legs.fromAmount, to_amount: legs.toAmount,
    fee_amount: legs.fee, fee_tx_id: gapTx?.id ?? null,
    book_rate: book, to_rate: toRate, plan_action: action,
    notes: existing && body.notes === undefined ? existing.notes : tagged(String(body.notes ?? '').trim().slice(0, MAX_NOTES), keyName)
  }
  const after = splitTransfer(publicTransfer(transfer, snap.accounts, gapTx, names))
  const result = existing
    ? { before: splitTransfer(publicTransfer(existing, snap.accounts, beforeGap, names)), after }
    : after
  const rates = sameMoney ? {} : conversionRates(fromW, toW, legs.fromAmount, legs.toAmount, legs.fee, date)
  return commitEntries(db, userId, requestId, gapTx ? [gapTx] : [], rates, result, transfer, existing)
}

async function getRates(db: any, userId: string) {
  return await fetchRates(db, userId)
}

async function putRate(db: any, userId: string, currencyRaw: string, body: any) {
  let decoded = currencyRaw
  try { decoded = decodeURIComponent(currencyRaw) } catch { throw new ApiError(400, 'Currency in the path is not valid.') }
  const currency = parseCurrencyCode(decoded)
  if (currency === 'PHP') throw new ApiError(400, 'PHP has no exchange rate.')
  if (!body || typeof body !== 'object') throw new ApiError(400, 'Request body must be JSON.')
  knownFields(body, ['rate', 'date'])
  if (body.rate === undefined) throw new ApiError(400, 'rate is required.')
  const rate = parseFxRate(body.rate, currency)
  const date = body.date == null || body.date === '' ? todayISO() : body.date
  if (!isValidDate(date)) throw new ApiError(400, `date must look like YYYY-MM-DD, got "${body.date}"`)
  await saveRate(db, userId, currency, rate, date)
  return { currency, rate, date }
}

// ── Entry point ────────────────────────────────────────────────────────────

export async function handle(req: Request, db: any): Promise<Response> {
  try {
    const url = new URL(req.url)
    // Deployed, the path is /api/<route>; locally it is /functions/v1/api/<route>.
    const route = url.pathname.replace(/^.*?\/api(?=\/|$)/, '').replace(/\/+$/, '') || '/'
    const method = req.method.toUpperCase()

    const { userId, keyName } = await authenticate(req, db)
    const q = url.searchParams

    // Nothing can be deleted through the API.
    if (method === 'DELETE') {
      throw new ApiError(405, 'DELETE is not supported: nothing can be deleted through this API.')
    }

    const txId = /^\/transactions\/([^/]+)$/.exec(route)?.[1]
    if (txId && method === 'PATCH') {
      if (!UUID_RE.test(txId)) throw new ApiError(404, `No transaction with id ${txId}.`)
      return json(await patchTransaction(db, userId, keyName, txId, await readBody(req)))
    }
    const billId = /^\/bills\/([^/]+)$/.exec(route)?.[1]
    if (billId && method === 'PATCH') {
      if (!UUID_RE.test(billId)) throw new ApiError(404, `No bill with id ${billId}.`)
      return json(await patchBill(db, userId, keyName, billId, await readBody(req)))
    }
    const catName = /^\/categories\/([^/]+)$/.exec(route)?.[1]
    if (catName && method === 'PATCH') {
      let decoded: string
      try { decoded = decodeURIComponent(catName) } catch { throw new ApiError(400, 'Category name in the path is not valid.') }
      return json(await patchCategory(db, userId, decoded, await readBody(req)))
    }

    const loanId = /^\/loans\/([^/]+)$/.exec(route)?.[1]
    if (loanId && method === 'PATCH') {
      if (!UUID_RE.test(loanId)) throw new ApiError(404, `No loan with id ${loanId}.`)
      return json(await patchLoan(db, userId, keyName, loanId, await readBody(req)))
    }

    const reconcile = /^\/accounts\/([^/]+)\/reconcile$/.exec(route)
    if (reconcile && method === 'POST') {
      const id = reconcile[1]
      if (!UUID_RE.test(id)) throw new ApiError(404, `No wallet with id ${id}.`)
      return json(await reconcileAccount(db, userId, keyName, id, await readBody(req)))
    }
    const accountId = /^\/accounts\/([^/]+)$/.exec(route)?.[1]
    if (accountId && method === 'PATCH') {
      if (!UUID_RE.test(accountId)) throw new ApiError(404, `No wallet with id ${accountId}.`)
      return json(await patchAccount(db, userId, accountId, await readBody(req)))
    }
    const transferId = /^\/transfers\/([^/]+)$/.exec(route)?.[1]
    if (transferId && method === 'PATCH') {
      if (!UUID_RE.test(transferId)) throw new ApiError(404, `No transfer with id ${transferId}.`)
      return json(await saveTransfer(db, userId, keyName, await readBody(req), null, transferId))
    }
    const rateCur = /^\/rates\/([^/]+)$/.exec(route)?.[1]
    if (rateCur && method === 'PUT') {
      return json(await putRate(db, userId, rateCur, await readBody(req)))
    }

    const key = `${method} ${route}`
    switch (key) {
      case 'GET /': return json({ name: 'Yutori API', today: todayISO(), endpoints: ENDPOINTS })
      case 'GET /categories': return json(await getCategories(db, userId))
      case 'POST /categories': return json(await postCategory(db, userId, await readBody(req)), 201)
      case 'GET /transactions': return json(await getTransactions(db, userId, q))
      case 'POST /transactions': return json(await postMoney(req, db, userId, keyName, route), 201)
      case 'GET /summary': return json(await period(db, userId, q))
      case 'GET /report': return json(await period(db, userId, q, true))
      case 'GET /history': return json(await getHistory(db, userId))
      case 'GET /budget': return json(await getBudget(db, userId, q))
      case 'PUT /budget': return json(await putBudget(db, userId, await readBody(req)))
      case 'GET /bills': return json(await getBills(db, userId))
      case 'POST /bills': return json(await postBills(db, userId, keyName, await readBody(req)), 201)
      case 'GET /loans': return json(await getLoans(db, userId))
      case 'POST /loans': return json(await postLoans(db, userId, keyName, await readBody(req)), 201)
      case 'GET /accounts': return json(await getAccounts(db, userId, q))
      case 'POST /accounts': return json(await postAccount(db, userId, await readBody(req)), 201)
      case 'GET /transfers': return json(await getTransfers(db, userId, q))
      case 'POST /transfers': return json(await postMoney(req, db, userId, keyName, route), 201)
      case 'GET /rates': return json(await getRates(db, userId))
    }
    throw new ApiError(404, `No such endpoint: ${key}. Call GET / for the list.`)
  } catch (e) {
    if (e instanceof ApiError) return json({ error: e.message }, e.status)
    console.error(e)
    return json({ error: 'Unexpected server error.' }, 500)
  }
}
