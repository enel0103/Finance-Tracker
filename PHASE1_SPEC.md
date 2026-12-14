# Phase 1 spec: wallets, currencies, transfers, category kinds (shared by all helpers)

Temporary working spec; the lead deletes it after review. Repo: Yutori, a personal finance PWA
(React 18 + Vite + Tailwind, Supabase). Amounts are PHP unless stated. Data must stay backward compatible.

## Database (already written, do NOT edit): `supabase/migrations/20261203_accounts_currency_transfers.sql`
- `accounts` (= wallets): id, user_id, name, currency (ISO, e.g. PHP/USD), kind ('spending'|'savings'),
  opening_balance, opening_rate (PHP per unit, foreign only, nullable), opening_date, is_active, sort_order.
  Unique name per user (case-insensitive). Nothing is ever deleted: wallets are deactivated (is_active=false).
- `transactions` gains: account_id (nullable; null = old pre-wallet entry), currency (default 'PHP'),
  original_amount (amount in that currency), fx_rate (PHP per unit, 1 for PHP).
  **income / expense remain the PHP amounts** and every total keeps summing them:
  income or expense = round2(original_amount * fx_rate). currency must equal the wallet's currency.
- `transfers`: id, user_id, date, from_account_id, to_account_id, from_amount (from wallet's currency,
  total that left incl. fee), to_amount (to wallet's currency, what arrived), fee_amount (stated fee
  inside from_amount, info only), fee_tx_id (the gap entry, nullable), notes. Transfers are NEVER
  income or expense and never appear in income/expense totals.
- `loans` gains account_id (wallet lent from) and repay_account_id (wallet repaid into).
- View `account_balances` (security_invoker): every accounts column + `balance` (native currency) +
  `avg_in_rate` (average PHP rate the wallet's money came in at; null if none).
  balance = opening_balance + its entries (income +original_amount, expense -original_amount)
  - transfers out (from_amount) + transfers in (to_amount), only rows dated >= opening_date.

## Settings keys (table `settings`, value is text, unique (user_id,key), upsert onConflict 'user_id,key')
- `fx_rates`: JSON `{ "USD": { "rate": 63.97, "date": "2026-12-14" } }`: latest known rate per currency.
  Updated whenever an entry or transfer uses a rate, or set by hand. Shown as an estimate.
- `category_kinds`: JSON `{ "<category name>": "spending"|"savings"|"excluded" }`. Missing names fall back to
  DEFAULT_CATEGORY_KINDS (Savings, Investments, Emergency Fund, Future Wants = savings;
  Reconciliation = excluded), else 'spending'. Income categories ignore kind.
- existing: `custom_categories` JSON [{name,type}], `deleted_default_categories` JSON string[].

## Shared helper (already written, do NOT edit): `src/lib/ledger.js`
kindOf, summarize (monthly lines: income, spending, saved, adjustments, left; left = total income -
total expense, unchanged from before), formatMoney(n, currency), toPhp, transferGapPhp, fetchRates,
saveRate, fetchCategoryKinds, fetchWallets (from the view), walletPhp, walletTotals, rememberWallet,
lastWalletId, constants RECONCILIATION_CATEGORY ('Reconciliation'), FX_FEE_CATEGORY ('Transaction Fee'),
FX_GAIN_CATEGORY ('FX gain'). Read it before coding. Use it instead of re-implementing.

## Rules everyone follows
- Old entries (account_id null) keep working and keep counting in monthly totals; they show no wallet.
- A foreign-currency entry needs a rate typed in (never guess). Show it as e.g. "$320.00 @ 63.97 = ₱20,470.40".
- Conversion gap: when a transfer converts or loses money (from PHP value at the from wallet's avg_in_rate,
  else latest rate, minus the to PHP value), record one transaction for the gap: expense in
  'Transaction Fee' if positive, income in 'FX gain' if negative, account_id null, currency PHP,
  fx_rate 1, notes "FX gap: <from wallet> → <to wallet>". Skip if |gap| < 0.01. Link it via transfers.fee_tx_id.
  If 'Transaction Fee' / 'FX gain' is not an existing category, add it to `custom_categories`
  (type expense / income) first.
- Reconcile: user types the actual balance of a wallet; difference = actual - current balance;
  insert one transaction in 'Reconciliation' on that wallet (income if positive, expense if negative,
  original_amount = |difference| in the wallet's currency, fx_rate = latest rate for foreign wallets,
  required), notes "Reconciliation: balance set to <amount>". 'Reconciliation' is a system category
  (like 'Loan', 'Buffer Carryover'): never offered in normal category pickers, kind 'excluded'.
- Nothing is permanently deleted through new code paths: wallets deactivate; transfers can be edited.
- Match the existing code style (Tailwind classes, lucide-react icons, existing modal/confirm patterns).
- Do not touch files outside your assigned list. If you truly need a change elsewhere, describe it in
  your report instead.
