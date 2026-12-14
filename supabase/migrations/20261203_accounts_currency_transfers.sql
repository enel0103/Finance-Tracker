-- Phase 1: wallets (accounts), currencies, transfers, wallet links on loans,
-- and a balances view. Additive only: nothing is dropped or deleted.
--
-- transactions.income / transactions.expense stay the PHP amounts every total uses.
-- New rows also record what really happened: original_amount in `currency`
-- (always the wallet's currency) at fx_rate (PHP per 1 unit; 1 for PHP).
-- Rows with account_id = null are the pre-wallet history: they still count in
-- monthly totals but in no wallet balance.
-- A wallet's balance = opening_balance + its entries and transfers dated on or
-- after opening_date.

create table if not exists public.accounts (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references auth.users(id) on delete cascade,
  name            text not null check (length(trim(name)) between 1 and 40),
  currency        text not null default 'PHP' check (currency ~ '^[A-Z]{3}$'),
  kind            text not null default 'spending' check (kind in ('spending', 'savings')),
  opening_balance numeric(14,2) not null default 0,
  opening_rate    numeric(14,6) check (opening_rate is null or opening_rate > 0), -- PHP per unit, foreign wallets only
  opening_date    date not null default current_date,
  is_active       boolean not null default true,
  sort_order      int not null default 0,
  created_at      timestamptz not null default now()
);
create unique index if not exists accounts_user_name_key on public.accounts (user_id, lower(name));
alter table public.accounts enable row level security;
drop policy if exists "own rows" on public.accounts;
create policy "own rows" on public.accounts for all
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

alter table public.transactions
  add column if not exists account_id      uuid references public.accounts(id) on delete restrict,
  add column if not exists currency        text not null default 'PHP' check (currency ~ '^[A-Z]{3}$'),
  add column if not exists original_amount numeric(14,2),
  add column if not exists fx_rate         numeric(14,6) not null default 1 check (fx_rate > 0);

update public.transactions
   set original_amount = case when coalesce(income, 0) > 0 then income else coalesce(expense, 0) end
 where original_amount is null;

create index if not exists transactions_account_idx on public.transactions (account_id) where account_id is not null;

create table if not exists public.transfers (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references auth.users(id) on delete cascade,
  date            date not null,
  from_account_id uuid not null references public.accounts(id) on delete restrict,
  to_account_id   uuid not null references public.accounts(id) on delete restrict,
  from_amount     numeric(14,2) not null check (from_amount > 0), -- total that left, in the from wallet's currency
  to_amount       numeric(14,2) not null check (to_amount > 0),   -- what arrived, in the to wallet's currency
  fee_amount      numeric(14,2) not null default 0 check (fee_amount >= 0), -- stated fee inside from_amount (info only)
  fee_tx_id       uuid references public.transactions(id) on delete set null, -- the FX/fee gap entry, if any
  notes           text,
  created_at      timestamptz not null default now(),
  check (from_account_id <> to_account_id)
);
create index if not exists transfers_user_date_idx on public.transfers (user_id, date);
alter table public.transfers enable row level security;
drop policy if exists "own rows" on public.transfers;
create policy "own rows" on public.transfers for all
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

alter table public.loans
  add column if not exists account_id       uuid references public.accounts(id) on delete restrict, -- wallet the money was lent from
  add column if not exists repay_account_id uuid references public.accounts(id) on delete restrict; -- wallet the repayment went into

-- Balances per wallet, in the wallet's own currency. security_invoker: RLS of the caller applies.
-- avg_in_rate: average PHP rate the wallet's money came in at (opening balance + income entries);
-- null for wallets with no rated inflow. Used to measure the FX gap when converting.
create or replace view public.account_balances with (security_invoker = true) as
select
  a.id, a.user_id, a.name, a.currency, a.kind, a.is_active, a.sort_order,
  a.opening_balance, a.opening_rate, a.opening_date,
  round(
      a.opening_balance
    + coalesce((select sum(case when coalesce(t.income, 0) > 0 then t.original_amount else -t.original_amount end)
                  from public.transactions t
                 where t.account_id = a.id and t.date >= a.opening_date), 0)
    - coalesce((select sum(f.from_amount) from public.transfers f
                 where f.from_account_id = a.id and f.date >= a.opening_date), 0)
    + coalesce((select sum(f.to_amount) from public.transfers f
                 where f.to_account_id = a.id and f.date >= a.opening_date), 0)
  , 2) as balance,
  (select (case when a.opening_rate is not null then a.opening_balance * a.opening_rate else 0 end
           + coalesce(sum(t.original_amount * t.fx_rate), 0))
        / nullif((case when a.opening_rate is not null then a.opening_balance else 0 end
           + coalesce(sum(t.original_amount), 0)), 0)
     from public.transactions t
    where t.account_id = a.id and t.date >= a.opening_date and coalesce(t.income, 0) > 0
  ) as avg_in_rate
from public.accounts a;
