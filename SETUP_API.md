# Yutori API Setup

The API lets an outside tool (for example a chat bot) read your data, add and
edit transactions, wallets, transfers and loans, set rates and category kinds,
and change budgets. It cannot delete entries. Wallets are deactivated
(`is_active: false`) instead of removed.

## 1. Create the keys table

In **Supabase Dashboard → SQL Editor**, paste and run the contents of
`supabase/migrations/20261115_api_keys.sql`.

## 2. Deploy the function

With the Supabase CLI installed, logged in and linked to the project
(see `SETUP_PUSH_NOTIFICATIONS.md`, step 3):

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

`GET /functions/v1/api` returns the list of endpoints.

## Endpoints

| Method | Path | What it does |
|---|---|---|
| GET | `/categories` | Income and expense category names, plus `kinds`. Income categories are `"income"` |
| POST | `/categories` | Add a category: `{name, type, kind?}`. `type` is `income` or `expense`. `kind` is expense only: `spending`, `savings` or `excluded` |
| GET | `/transactions` | `?month=YYYY-MM` or `?from=&to=`; optional `&category=` `&limit=` |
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
| POST | `/accounts/<id>/reconcile` | `{actual, fx_rate?, date?}`. Writes one Reconciliation entry for the difference. `fx_rate` is required on a foreign wallet. `{changed: false}` when actual already matches |
| GET | `/transfers` | `?month=YYYY-MM` (default this month): transfers and any FX gap entry |
| POST | `/transfers` | `{from, to, from_amount, to_amount?, rate?, fee?, date?, notes?}`. Same currency: `to_amount` defaults to `from_amount - fee`. Returns the transfer and the gap entry |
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
  of their notes (replaced, not stacked, on repeat edits). Loan and carryover
  entries cannot be edited here (`409`); use `PATCH /loans/<id>`.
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
  recording a second one (the amount must match).
- The same loan (borrower, amount, date) sent twice within a minute is
  refused with `409`.
- `account` on a transaction is a wallet name (any case) or id. Leave it out
  and the entry goes to the active wallet named Maya, else Cash, else none. Leave
  currency out and it uses the wallet's currency, or PHP when there is no
  wallet. A currency that does not match the wallet is `400`.
- Money moved from your own wallet (e.g. buffer top-up from MariBank): send `from_account` with the wallet it came from.
  `from_account` or `from_account_id` is a name or id, resolved like `account`.
  It is only allowed on income (`400` otherwise). The source must exist, belong to you, be active,
  use the same currency as the destination, and not be the destination. A destination
  wallet is required; omitting `account` still applies the Maya, else Cash, default first.
  `null` clears it. Changing the entry to an expense clears it. Payloads that omit it are unchanged.
- `amount` is what moved in that currency (`original_amount`). `income` and
  `expense` stay the PHP value: `round(amount × fx_rate, 2)`. PHP uses
  `fx_rate` 1. Any other currency requires `fx_rate` (PHP per 1 unit). The
  API never guesses a rate. Sending one also stores it as the latest rate.
- Each transaction response adds `account` (wallet name or null), `from_account_id`,
  `from_account` (source wallet name or null), `currency`,
  `original_amount`, `fx_rate` and `amount_php`. `amount` is still the PHP figure.
- `breakdown` is `{income, spending, saved, adjustments, left}`. Savings and
  investments count as saved, Reconciliation as an adjustment, and `left` is
  still total income minus total expense. `by_currency` sums original amounts
  in the period, for example `{USD: {income, expense}}`. `wallets` is the same
  list as `GET /accounts` (active only).
- A wallet balance is its opening balance plus entries and transfers dated on
  or after `opening_date`, in the wallet's own currency. `avg_in_rate` is the
  average PHP rate that money came in at. `php_estimate` is face value for PHP;
  for a foreign wallet it uses the latest rate, else `avg_in_rate`, else
  `opening_rate`.
- Transfers are not income or expense. The gap between the pesos that left
  (at the source wallet's average rate) and the pesos that arrived is one
  entry: expense `Transaction Fee` when positive, income `FX gain` when
  negative, skipped when the gap is under 0.01. That row has no wallet.
  Editing a transfer updates, creates, or removes that row.
- `rate` on a transfer is units of the destination currency per 1 unit of the
  source. It is only used to fill in `to_amount` when you don't send one.
- Reconcile compares `actual` with the current balance and writes a
  Reconciliation entry on that wallet. Reconciliation cannot be edited through
  `PATCH /transactions` (same as Loan and carryover).
- Loans accept only PHP wallets. The wallet is stored on the loan and on the
  Loan transactions the API creates. Omit `account` / `repay_account` and those
  links stay empty, as before.
- Category kinds live in settings under `category_kinds`. Income categories
  ignore kind. Built-in expense categories can change kind but not name.

## Bill reminder function

`send-bill-reminders` now rejects calls that do not carry the service role key
as their bearer token. The scheduled job in `SETUP_PUSH_NOTIFICATIONS.md`
already sends it. Redeploy for the check to take effect:

```bash
supabase functions deploy send-bill-reminders
```
