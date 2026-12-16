-- Money added (income) can say which of your own wallets it came from.
-- The entry still counts as income for the month (buffer top-ups keep working),
-- but the source wallet's balance goes down by the same amount.
alter table public.transactions
  add column if not exists from_account_id uuid references public.accounts(id) on delete set null;

create index if not exists transactions_from_account_id_idx on public.transactions(from_account_id);

create or replace view public.account_balances with (security_invoker = true) as
select
  a.id, a.user_id, a.name, a.currency, a.kind, a.is_active, a.sort_order,
  a.opening_balance, a.opening_rate, a.opening_date,
  round(
    a.opening_balance
    + coalesce((select sum(case when coalesce(t.income, 0) > 0 then t.original_amount else -t.original_amount end)
                from public.transactions t
                where t.account_id = a.id and t.date >= a.opening_date), 0)
    - coalesce((select sum(t.original_amount)
                from public.transactions t
                where t.from_account_id = a.id and coalesce(t.income, 0) > 0 and t.date >= a.opening_date), 0)
    - coalesce((select sum(f.from_amount) from public.transfers f
                where f.from_account_id = a.id and f.date >= a.opening_date), 0)
    + coalesce((select sum(f.to_amount) from public.transfers f
                where f.to_account_id = a.id and f.date >= a.opening_date), 0)
  , 2) as balance,
  (select (case when a.opening_rate is not null then a.opening_balance * a.opening_rate else 0 end
           + coalesce(sum(t.original_amount * t.fx_rate), 0))
          / nullif(case when a.opening_rate is not null then a.opening_balance else 0 end
           + coalesce(sum(t.original_amount), 0), 0)
     from public.transactions t
    where t.account_id = a.id and t.date >= a.opening_date and coalesce(t.income, 0) > 0) as avg_in_rate
from public.accounts a;
