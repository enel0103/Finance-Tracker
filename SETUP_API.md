# Yutori API Setup

The API lets an outside tool (for example a chat bot) read your data, add
transactions and categories, change budgets, and add, edit or settle loans.
It cannot delete entries.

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
| GET | `/categories` | Income and expense category names |
| POST | `/categories` | Add a category: `{name, type}`, type is `income` or `expense` |
| GET | `/transactions` | `?month=YYYY-MM` or `?from=&to=`; optional `&category=` `&limit=` |
| POST | `/transactions` | `{category, amount, date?, notes?}` or `{items: [...]}` (max 50) |
| GET | `/summary` | `?month=YYYY-MM`: income, carried over, available, expenses, left |
| GET | `/report` | `?month=YYYY-MM`: every category with its entries |
| GET | `/history` | Totals for every month on record |
| GET | `/budget` | `?month=YYYY-MM`: budgeted vs actual per category |
| PUT | `/budget` | `{category, amount}` or `{items: [...]}` |
| GET | `/bills` | Recurring bills and days until due |
| GET | `/loans` | Money lent out and whether it is settled |
| POST | `/loans` | `{borrower, amount, date_lent?, notes?, remind_every_days?, deduct?, link_transaction_id?}` or `{items: [...]}` (max 50) |
| PATCH | `/loans/<id>` | `{is_settled: true, settled_at?}` marks paid, `{is_settled: false}` undoes it; also `borrower`, `amount`, `date_lent`, `notes`, `remind_every_days` |
| PATCH | `/transactions/<id>` | Edit `{amount?, category?, date?, notes?}`; only the fields sent change. Returns `{before, after}` |
| PATCH | `/categories/<name>` | `{name}` renames a custom category; its transactions and budget row follow. Built-in categories cannot be renamed, an existing name gives `409` |
| POST | `/bills` | `{name, due_day, amount?, remind_days_before?, notes?, is_active?}` or `{items: [...]}` (max 50) |
| PATCH | `/bills/<id>` | `{name?, due_day?, amount?, remind_days_before?, notes?, is_active?}` (`amount: null` clears it). Returns `{before, after}` |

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

## Bill reminder function

`send-bill-reminders` now rejects calls that do not carry the service role key
as their bearer token. The scheduled job in `SETUP_PUSH_NOTIFICATIONS.md`
already sends it. Redeploy for the check to take effect:

```bash
supabase functions deploy send-bill-reminders
```
