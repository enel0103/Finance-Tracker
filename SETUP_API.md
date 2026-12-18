# Yutori API Setup

The API lets an outside tool (for example a chat bot) read your data, add and
edit transactions, wallets, transfers and loans, set rates and category kinds,
and change budgets. It cannot delete entries. Wallets are deactivated
(`is_active: false`) instead of removed.

## 1. Prepare the database

For a fresh Supabase project, apply the SQL files in [the migrations directory](supabase/migrations)
in filename order. For an existing wallet installation through `20261217_income_from_wallet.sql`,
verify a backup first, then apply all later migrations in filename order,
starting with `20261218_api_writes.sql`, before deploying this API and app.
Existing keys and the API address stay the same.
Test the migration and old bot requests in isolation before a live rollout.
The new migrations, in order, are `20261218_api_writes.sql`,
`20261219_reconciliation.sql`, `20261220_carryover.sql` and
`20261221_loan_writes.sql`. The earlier
`20260501_base.sql` creates the three base tables on empty projects.

**Local verification** uses Node 24 and the committed npm lockfile. Run
`npm ci`, `npx playwright install chromium --only-shell`, then `npm run check`.
On Windows, `npm.cmd` and `npx.cmd` work in PowerShell. The first run needs
network access to install tools and cache Deno imports. Database tests run
the migrations on disposable PGlite databases. Playwright builds into
`.test-dist` with dummy credentials and intercepts browser traffic. The
suite does not contact the live project, a bot or a push service.

## 2. Deploy the function

With the Supabase CLI installed, logged in and linked to the project
(see `SETUP_PUSH_NOTIFICATIONS.md`, step 3), deploy from the repository root.
Include the imports from `supabase/functions/_shared` in the function bundle.

```bash
supabase functions deploy api --no-verify-jwt
```

`--no-verify-jwt` is required: callers send their own API key, not a Supabase
login token. The function checks the key itself on every request.

## 3. Create a key

In the app: **Settings → API access → Create key**. The key is shown once.
"Copy setup message for bot" copies the address, the key and usage rules in
one message you can paste to the bot.

To cut a tool off, revoke its key in the same place.

## 4. Try it

```bash
curl -H "Authorization: Bearer <your key>" https://<project-ref>.supabase.co/functions/v1/api/summary
```

`GET /functions/v1/api` returns the list of endpoints. Check that the deployed
version advertises `Idempotency-Key` before relying on automatic retries.

## Retry a dictated purchase safely

For `POST /transactions` and `POST /transfers`, send a fresh `Idempotency-Key`
header for each confirmed action. A batch uses one key for the whole request.
Use a random UUID or another unique value of 1–128 printable ASCII characters
without spaces. Keep the ID and original JSON until the outcome is known.

1. For a timeout or lost reply, repeat the same request with the **same key**.
   A committed action returns its original `201` response and IDs. Concurrent
   retries share that receipt. If the database rolled back, retrying can save it.
2. A key reused with different content or a different endpoint returns `409`.
   Object field order does not matter. Keep the batch items in the original order.
3. For a correction, use `PATCH /transactions/<id>` with just the changed
   fields. If two entries fit the description, ask which one to edit.
4. A genuinely separate purchase gets a new key even when the amount matches.
   Receipts are private to the user across their API keys. They hold the
   original response, including notes, until removed with the account.

Existing clients can omit the header. An unkeyed retry can create another
entry. If the bot cannot preserve headers, check recent entries by date, amount
and wallet before repeating an uncertain save. Other endpoints do not provide
these receipts.

## Endpoints

| Method | Path | What it does |
|---|---|---|
| GET | `/categories` | Income and expense category names, plus `kinds`. Income categories are `"income"` |
| POST | `/categories` | Add a category: `{name, type, kind?}`. `type` is `income` or `expense`. `kind` is expense only: `spending`, `savings` or `excluded` |
| GET | `/transactions` | `?month=YYYY-MM` or `?from=&to=` with optional `&category=`, `&limit=` (200 by default, up to 1,000) and `&offset=` (zero by default). Entries are sorted by date and creation time descending, then ID. |
| POST | `/transactions` | `{category, amount, date?, notes?, account?, from_account?, currency?, fx_rate?}` or `{items: [...]}` (max 50). `amount` is in the entry's currency. `from_account` is an optional source wallet on income |
| GET | `/summary` | `?month=YYYY-MM`: the existing totals, plus `breakdown`, `wallets` and `by_currency` |
| GET | `/report` | `?month=YYYY-MM`: every category with its entries, plus `breakdown`, `wallets` and `by_currency` |
| GET | `/history` | Totals for every month on record, each with a `breakdown` |
| GET | `/budget` | `?month=YYYY-MM`: budgeted vs actual per category |
| PUT | `/budget` | `{category, amount}` or `{items: [...]}` |
| GET | `/bills` | Recurring bills and days until due |
| GET | `/loans` | Money lent out and whether it is settled |
| POST | `/loans` | `{borrower, amount, date_lent?, notes?, remind_every_days?, deduct?, link_transaction_id?, account?, repay_account?}` or `{items: [...]}` (max 50). `account` and `repay_account` are PHP wallets |
| PATCH | `/loans/<id>` | `{is_settled: true, settled_at?}` marks paid, `{is_settled: false}` undoes it; also `borrower`, `amount`, `date_lent`, `notes`, `remind_every_days`, `account`, `repay_account` |
| PATCH | `/transactions/<id>` | Edit `{amount?, category?, date?, notes?, account?, from_account?, fx_rate?}`. `amount` is the original amount. Returns `{before, after}` |
| PATCH | `/categories/<name>` | `{name?}` renames a custom category (built-ins cannot be renamed; a taken name is `409`). `{kind?}` sets the kind of any expense category, including built-ins |
| POST | `/bills` | `{name, due_day, amount?, remind_days_before?, notes?, is_active?}` or `{items: [...]}` (max 50) |
| PATCH | `/bills/<id>` | `{name?, due_day?, amount?, remind_days_before?, notes?, is_active?}` (`amount: null` clears it). Returns `{before, after}` |
| GET | `/accounts` | Wallets with balance, currency, kind, opening fields, `avg_in_rate`, `php_estimate`, and totals. `?all=1` includes inactive wallets |
| POST | `/accounts` | `{name, currency?, kind?, opening_balance?, opening_date?, opening_rate?}`. Defaults: PHP, spending, opening balance 0, opening date today. Duplicate name is `409` |
| PATCH | `/accounts/<id>` | `{name?, kind?, opening_balance?, opening_date?, opening_rate?, is_active?, sort_order?, currency?}`. Returns `{before, after}`. Currency cannot change (`409`) once the wallet has entries or transfers |
| POST | `/accounts/<id>/reconcile` | `{actual, fx_rate?, date?, expected?}`. Check the balance through the selected date. A foreign correction requires `fx_rate`. A match saves a checkpoint and returns `changed: false` |
| GET | `/transfers` | `?month=YYYY-MM` (default this month): transfers and any FX gap entry |
| POST | `/transfers` | `{from, to, from_amount, to_amount?, rate?, fee?, date?, notes?, plan_action?}`. Same currency uses `from_amount - fee` by default. Returns the transfer and the gap entry |
| PATCH | `/transfers/<id>` | Same fields as POST. Recomputes the gap entry (update, create, or remove it). Returns `{before, after}` |
| GET | `/rates` | Latest remembered PHP-per-unit rate per currency |
| PUT | `/rates/<currency>` | `{rate}` sets that rate by hand. PHP is refused |

**Nothing can be deleted through the API.** There is no DELETE endpoint (any
DELETE request gets `405`). Edits return the old values so they can be undone
by sending them back.

Notes:

- `month` defaults to the current month and `date` to today, both in
  Asia/Manila time.
- A transaction's type comes from its category: income categories are saved
  as income, the rest as expenses.
- Entries added through the API get `(via <key name>)` at the end of their
  notes so they are easy to spot in the app.
- Transactions edited through the API get `(edited via <key name>)` at the end
  of their notes (replaced on repeat edits). Loan, carryover, reconciliation
  and linked fee or gain entries return `409` for direct edits. Edit the parent
  loan or transfer through its own endpoint.
- Changing a transaction's category to one of the other kind (income vs
  expense) moves its amount to the right column.
- Categories are stored by name, so a rename also updates that name on the
  user's transactions and budget row. Only custom categories can be renamed
  (the name is looked up case-insensitively); type cannot be changed.
- Bills added through the API get `(via <key name>)` in their notes.
- A batch is all-or-nothing: if one item is invalid, none are saved.
- Loans work like the Loans page. With `deduct` on (the default), adding a
  loan records a Loan expense on the date lent, marking it paid adds the amount
  back as Loan income, and editing keeps that expense in step.
  `remind_every_days` defaults to 7.
- `link_transaction_id` turns an existing Loan expense into a loan instead of
  recording a second one. The PHP amount and lending date must match.
  The original wallet is retained unless you specify another one.
  Loan batches, edits and settlements commit together with their linked
  transactions. On a conflict, reload the loan before retrying.
- The same loan (borrower, amount, date) sent twice within a minute is
  refused with `409`.
- `account` on a transaction is a wallet name (any case) or id. Leave it out
  and external Salary uses Wise USD when paycheck_plan is present. Other entries go to the active wallet named Maya, else Cash, else none. Leave
  currency out and it uses the wallet's currency, or PHP when there is no
  wallet. A currency that does not match the wallet is `400`.
- Use POST /transfers for wallet moves, including MariBank top-ups. Only for an explicit income allocation, send `from_account`.
  `from_account` or `from_account_id` is a name or id, resolved like `account`.
  It is only allowed on income (`400` otherwise). The source must exist, belong to you, be active,
  use the same currency as the destination, and not be the destination. A destination
  wallet is required; omitting `account` still applies the Maya, else Cash, default first.
  `null` clears it. Changing the entry to an expense clears it. Payloads that omit it are unchanged.
- `amount` is what moved in that currency (`original_amount`). `income` and
  `expense` stay the PHP value: `round(amount × fx_rate, 2)`. PHP uses
  `fx_rate` 1. Any other currency requires `fx_rate` (PHP per 1 unit).
  The API rounds this rate to six decimals before conversion and rejects
  entries that round to zero. A backdated rate leaves a newer saved rate intact.
- Each transaction response adds `account` (wallet name or null), `from_account_id`,
  `from_account` (source wallet name or null), `currency`,
  `original_amount`, `fx_rate` and `amount_php`. `amount` is still the PHP figure.
- `breakdown` separates `earned`, `funding` (own-wallet releases and emergency
  fund withdrawals), `repaid` (loan repayments) and `carried` (past buffer).
  These add up to `breakdown.income`. Subtract `spending`, `saved` and signed
  `adjustments` to get `left`. Use `earned` for earnings. Monthly figures including
  `by_currency` exclude savings-wallet corrections even for inactive wallets.
  Spending-wallet corrections still affect the buffer. `wallets` contains
  active wallets.
- A wallet balance is its opening balance plus entries and transfers dated on
  or after `opening_date` through today in Manila, in the wallet's own currency. `avg_in_rate` is the
  average PHP rate that money came in at. `php_estimate` is face value for PHP;
  for a foreign wallet it uses the latest rate, else `avg_in_rate`, else
  `opening_rate`.
- Plain transfers move balances only. For PHP spending to PHP savings, set
  `plan_action` to `save` to allocate the amount received. In the reverse
  direction use `release` to fund the monthly plan. Omit it for a simple
  move, or pass `null` on an edit to clear an allocation. Record the movement
  once. The report derives the allocation from the transfer. Such entries have
  `id: null` and a `transfer_id`. Use the transfer ID to edit them through
  `PATCH /transfers/<id>`. Older transfers keep their original treatment.
- Wise USD to Wise PHP uses the executed rate. Other conversions use the source wallet's average rate first and the destination
  wallet's latest rate first. New transfers store both rates. A notes-only
  edit preserves the original gap, even on older transfers. `fee` is the
  stated charge in source currency. The effective rate uses the amount sent
  after the stated fee. The PHP valuation gap includes any fee
  and rate difference, with a linked `Transaction Fee` expense for a loss
  or `FX gain` income for a gain of at least ₱0.01.
- `rate` on a transfer is units of the destination currency per 1 unit of the
  source. It is only used to fill in `to_amount` when you don't send one.
- Reconcile compares `actual` with the recorded balance through the selected
  statement date, from wallet opening through today in Manila. Preview with
  `GET /accounts?date=YYYY-MM-DD` and check the returned `as_of`. The PHP
  estimate uses the latest available rate. Send `expected` with the reviewed
  `balance` in wallet currency to reject
  stale comparisons with `409`. Every successful check records a checkpoint.
  Only a difference creates a Reconciliation entry. Currency stays fixed
  after the first entry, transfer or check. Reclassifying a wallet preserves
  the spending or savings treatment of earlier checks.
- Loans accept only PHP wallets. The wallet is stored on the loan and on the
  Loan transactions the API creates. Omit `account` / `repay_account` and those
  links stay empty, as before.
- Category kinds live in settings under `category_kinds`. Income categories
  ignore kind. Built-in expense categories can change kind but not name.

## Bill reminder function

The app and API calculate due dates in Manila. The bill response includes
`next_due_date` and `days_until_due`. A bill due today has zero days left.
In short months it falls on the last available day. See
[notification setup](SETUP_PUSH_NOTIFICATIONS.md) before enabling push.
The sender requires server authentication and a separate daily schedule.

## Paycheck routing

When paycheck_plan is present, Maya is the main spending wallet (paycheck_plan.maya_php). MariBank is buffer savings (paycheck_plan.buffer_php). Monthly left is across wallets. Log salary and bonus in Wise USD with the supplied rate. Use paycheck_plan.allocations for VOO and left for the monthly remainder. Respect manual amounts. Never log a second expense for dollars retained in Wise. For a VOO purchase use Investments in Wise USD with VOO in the notes. Never create a VOO wallet. Record Investments only on purchase. Use plain transfers for Wise USD to Wise PHP, Wise PHP to MariBank and free MariBank top-ups to Maya or GCash. Count each fee once.

The summary and report include the current plan when active MariBank and Maya PHP wallets and Wise USD are present. Specify the wallet explicitly. Maya spending uses a 14-day period starting on the latest Wise USD Salary date in Manila. The two-week target is editable on Budget. Check the Wise USD balance after conversion against the $200 GoTrade threshold. A new Wise USD to Wise PHP conversion uses the executed rate. For separately booked fees, send the net conversion amounts and omit the transfer fee.

### MariBank savings

In summary and report, `paycheck_plan.buffer_php` remains the full MariBank balance.
Use `paycheck_plan.mari_savings.available` for the current available buffer.
The split includes `main`, `saved`, `target`, `main_used`, the current paycheck
and the requested month. A missing split means the balance could not be verified.
The first Wise PHP deposit following a Wise USD salary starts a cycle.
Use Dashboard to correct the cycle or set a custom target. Later withdrawals
use available money first, then current savings, then main savings.
The split is a view of one wallet. Never post an additional expense or transfer.

### Monthly allocations

After deploying this API, read `left` for the dashboard remainder and `breakdown.spending` for ordinary purchases. `expenses` includes savings and adjustments. `paycheck_plan.allocations` gives per-date USD amounts and PHP values for the requested month. The wallet figures and `voo_mode` reflect today in Manila. A manual amount overrides that date's mode, including zero.

`GET /report` marks calculated VOO entries with `budget_only: true`, `allocation: "VOO"` and a null ID. A partly covered purchase reports the excess and `voo_covered_usd`. Fully covered purchases remain in `GET /transactions` with their full amount. Use the transaction feed for edits and receipts. Never post the derived amount as another expense. The historical `by_currency` totals exclude VOO planning changes.
