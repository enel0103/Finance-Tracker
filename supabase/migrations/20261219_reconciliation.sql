-- Use the same inclusive Manila statement cutoff for the live view, the
-- preview and the write. Keep amounts in the wallet's original currency.
create or replace function public.wallet_balance_at(
  p_user_id uuid, p_account_id uuid, p_date date
) returns numeric
language sql stable security invoker set search_path = ''
as $$
  select case when p_date < a.opening_date then 0 else
    round(
      a.opening_balance
      + coalesce((select sum(case when t.income > 0 then t.original_amount else -t.original_amount end)
                  from public.transactions t
                  where t.user_id = a.user_id and t.account_id = a.id
                    and t.date between a.opening_date and p_date), 0)
      - coalesce((select sum(t.original_amount) from public.transactions t
                  where t.user_id = a.user_id and t.from_account_id = a.id and t.income > 0
                    and t.date between a.opening_date and p_date), 0)
      - coalesce((select sum(f.from_amount) from public.transfers f
                  where f.user_id = a.user_id and f.from_account_id = a.id
                    and f.date between a.opening_date and p_date), 0)
      + coalesce((select sum(f.to_amount) from public.transfers f
                  where f.user_id = a.user_id and f.to_account_id = a.id
                    and f.date between a.opening_date and p_date), 0)
    , 2) end
  from public.accounts a
  where a.id = p_account_id and a.user_id = p_user_id and p_date is not null
$$;

-- New corrections retain the classification at the time of the check.
alter table public.transactions add column if not exists reconciliation_kind text
  check (reconciliation_kind in ('savings', 'spending'));

-- A matching statement still deserves a checkpoint, without a zero transaction.
create table if not exists public.wallet_checks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  account_id uuid not null references public.accounts(id) on delete cascade,
  statement_date date not null,
  actual numeric(14,2) not null,
  difference numeric(14,2) not null,
  checked_at timestamptz not null default now()
);
create index if not exists wallet_checks_account_date_idx
  on public.wallet_checks(account_id, statement_date desc);
alter table public.wallet_checks enable row level security;
drop policy if exists "read own wallet checks" on public.wallet_checks;
create policy "read own wallet checks" on public.wallet_checks for select using (user_id = auth.uid());
drop policy if exists "save own wallet checks" on public.wallet_checks;
create policy "save own wallet checks" on public.wallet_checks for insert with check (
  user_id = auth.uid() and exists (
    select 1 from public.accounts a where a.id = account_id and a.user_id = auth.uid()
  )
);
grant select, insert on public.wallet_checks to authenticated, service_role;

create or replace view public.account_balances with (security_invoker = true) as
select
  a.id, a.user_id, a.name, a.currency, a.kind, a.is_active, a.sort_order,
  a.opening_balance, a.opening_rate, a.opening_date,
  public.wallet_balance_at(a.user_id, a.id, cutoff.today) as balance,
  case when a.opening_date <= cutoff.today then
    (select (case when a.opening_rate is not null then a.opening_balance * a.opening_rate else 0 end
             + coalesce(sum(t.original_amount * t.fx_rate), 0))
            / nullif(case when a.opening_rate is not null then a.opening_balance else 0 end
             + coalesce(sum(t.original_amount), 0), 0)
       from public.transactions t
      where t.user_id = a.user_id and t.account_id = a.id and t.income > 0
        and t.date between a.opening_date and cutoff.today)
  end as avg_in_rate,
  (select max(c.statement_date) from public.wallet_checks c
    where c.user_id = a.user_id and c.account_id = a.id) as last_checked_date
from public.accounts a
cross join (select (now() at time zone 'Asia/Manila')::date as today) cutoff;

-- A reconciliation takes an exclusive row lock on the wallet. Shared locks let
-- ordinary ledger writers run together, but order them before/after that check,
-- including amount edits and deletes where a foreign key lock is insufficient.
create or replace function public.lock_ledger_wallets() returns trigger
language plpgsql security invoker set search_path = ''
as $$
declare
  old_ids uuid[];
  new_ids uuid[];
  wallet record;
  entry_currency text;
  savings_id uuid;
  found_ids uuid[] := '{}';
begin
  if tg_table_name = 'transactions' then
    old_ids := array_remove(array[old.account_id, old.from_account_id], null);
    new_ids := array_remove(array[new.account_id, new.from_account_id], null);
    -- A draft can outlive a change to an unused wallet. Check both sides of
    -- new money movements, leaving historical note-only edits and deletes alone.
    if tg_op = 'INSERT' or (tg_op = 'UPDATE' and
        (new.account_id, new.from_account_id, new.currency, new.original_amount, new.fx_rate, new.income, new.expense)
        is distinct from
        (old.account_id, old.from_account_id, old.currency, old.original_amount, old.fx_rate, old.income, old.expense)) then
      entry_currency := new.currency;
    end if;
  else
    old_ids := array_remove(array[old.from_account_id, old.to_account_id], null);
    new_ids := array_remove(array[new.from_account_id, new.to_account_id], null);
    -- An unchanged allocation keeps its original direction on a notes edit.
    if tg_op = 'INSERT' or (tg_op = 'UPDATE' and
      (new_ids, new.plan_action, new.from_amount, new.to_amount, new.fee_amount, new.date) is distinct from
      (old_ids, old.plan_action, old.from_amount, old.to_amount, old.fee_amount, old.date)) then
      savings_id := case new.plan_action when 'save' then new.to_account_id
        when 'release' then new.from_account_id end;
    end if;
  end if;
  for wallet in
    select id, user_id, opening_date, name, kind, currency from public.accounts
    where id = any(old_ids || new_ids) order by id for share
  loop
    if wallet.id = any(new_ids) and wallet.user_id = new.user_id then
      found_ids := array_append(found_ids, wallet.id);
      if tg_table_name = 'transactions' then
        if wallet.id = new.account_id and lower(trim(new.category)) = 'reconciliation'
          and (tg_op = 'INSERT' or old.account_id is distinct from new.account_id
            or old.category is distinct from new.category) then
          new.reconciliation_kind := wallet.kind;
        end if;
      end if;
      if entry_currency <> wallet.currency then
        raise exception 'Wallet % uses %, but this entry is in %. Refresh and check the amount.',
          wallet.name, wallet.currency, entry_currency using errcode = 'PT409';
      end if;
      if (tg_op = 'INSERT' or new_ids <> old_ids or new.date <> old.date)
          and new.date < wallet.opening_date then
        raise exception 'Date must be on or after the opening of % (%).', wallet.name, wallet.opening_date
          using errcode = 'PT400';
      end if;
      if savings_id is not null and (wallet.currency <> 'PHP' or
          wallet.kind <> case when wallet.id = savings_id then 'savings' else 'spending' end) then
        raise exception 'Invalid monthly plan for this transfer.' using errcode = 'PT400';
      end if;
    end if;
  end loop;
  if tg_op = 'DELETE' then return old; end if;
  if not (new_ids <@ found_ids) then
    raise exception 'Wallet not found.' using errcode = 'PT404';
  end if;
  return new;
end $$;

drop trigger if exists ledger_wallet_lock on public.transactions;
create trigger ledger_wallet_lock before insert or update or delete on public.transactions
  for each row execute function public.lock_ledger_wallets();
drop trigger if exists ledger_wallet_lock on public.transfers;
create trigger ledger_wallet_lock before insert or update or delete on public.transfers
  for each row execute function public.lock_ledger_wallets();

-- For pre-upgrade checks with no recorded kind, today's wallet kind is the
-- fallback. Preserve it only if the user later reclassifies that wallet.
-- No historical balances, amounts or dates are changed.
create or replace function public.preserve_reconciliation_kind() returns trigger
language plpgsql security invoker set search_path = ''
as $$
begin
  update public.transactions set reconciliation_kind = old.kind
   where user_id = old.user_id and account_id = old.id and reconciliation_kind is null
     and lower(trim(category)) = 'reconciliation';
  return new;
end $$;
drop trigger if exists preserve_reconciliation_kind on public.accounts;
create trigger preserve_reconciliation_kind before update of kind on public.accounts
  for each row when (new.kind is distinct from old.kind)
  execute function public.preserve_reconciliation_kind();

-- The form's activity count can go stale while the bot posts an entry.
-- Recheck under the account update lock, including both transfer legs and
-- both wallets on income. Statement checks also use the original units.
create or replace function public.guard_wallet_currency() returns trigger
language plpgsql security invoker set search_path = ''
as $$
begin
  if exists (
    select from public.transactions t
      where t.user_id = old.user_id and (t.account_id = old.id or t.from_account_id = old.id)
  ) or exists (
    select from public.transfers f
      where f.user_id = old.user_id and (f.from_account_id = old.id or f.to_account_id = old.id)
  ) or exists (
    select from public.wallet_checks c where c.user_id = old.user_id and c.account_id = old.id
  ) then
    raise exception 'This wallet has activity recorded in %. Create another wallet for %.',
      old.currency, new.currency using errcode = 'PT409';
  end if;
  return new;
end $$;
drop trigger if exists guard_wallet_currency on public.accounts;
create trigger guard_wallet_currency before update of currency on public.accounts
  for each row when (new.currency is distinct from old.currency)
  execute function public.guard_wallet_currency();

-- Moving an opening date past a linked posting could hide only one side of a
-- transfer. Check only dates that would be newly excluded by this change.
create or replace function public.guard_wallet_opening_date() returns trigger
language plpgsql security invoker set search_path = ''
as $$
begin
  if exists (
    select from public.transactions t
      where t.user_id = old.user_id and (t.account_id = old.id or t.from_account_id = old.id)
        and t.date >= old.opening_date and t.date < new.opening_date
  ) or exists (
    select from public.transfers f
      where f.user_id = old.user_id and (f.from_account_id = old.id or f.to_account_id = old.id)
        and f.date >= old.opening_date and f.date < new.opening_date
  ) then
    raise exception 'This opening date would exclude existing wallet activity. Choose an earlier date.'
      using errcode = 'PT409';
  end if;
  return new;
end $$;
drop trigger if exists guard_wallet_opening_date on public.accounts;
create trigger guard_wallet_opening_date before update of opening_date on public.accounts
  for each row when (new.opening_date > old.opening_date)
  execute function public.guard_wallet_opening_date();

create or replace function public.reconcile_wallet(
  p_user_id uuid, p_account_id uuid, p_date date, p_actual numeric,
  p_expected numeric, p_fx_rate numeric, p_notes text,
  p_currency text default null, p_kind text default null
) returns jsonb
language plpgsql security invoker set search_path = ''
as $$
declare
  wallet public.accounts%rowtype;
  entry public.transactions%rowtype;
  recorded numeric;
  delta numeric;
  rate numeric;
  php numeric;
begin
  select * into wallet from public.accounts
   where user_id = p_user_id and id = p_account_id for update;
  if not found then raise exception 'Wallet not found.' using errcode = 'PT404'; end if;
  if p_currency <> wallet.currency or p_kind <> wallet.kind then
    raise exception 'The wallet settings changed. Reopen the wallet and check its currency and kind.' using errcode = 'PT409';
  end if;
  if p_date is null or p_date < wallet.opening_date or p_date > (now() at time zone 'Asia/Manila')::date then
    raise exception 'Choose a date from wallet opening through today.' using errcode = 'PT400';
  end if;
  if p_actual is null or abs(p_actual) > 1e11 or p_actual <> round(p_actual, 2) then
    raise exception 'Enter a valid balance to two decimal places.' using errcode = 'PT400';
  end if;
  recorded := public.wallet_balance_at(p_user_id, p_account_id, p_date);
  if p_expected is not null and p_expected <> recorded then
    raise exception 'The recorded balance changed. Review the updated difference before saving.' using errcode = 'PT409';
  end if;
  delta := p_actual - recorded;
  if delta <> 0 then
    rate := case when wallet.currency = 'PHP' then 1 else round(p_fx_rate, 6) end;
    if rate is null or rate <= 0 or rate > 1000000 then
      raise exception 'Provide a positive PHP exchange rate for this adjustment.' using errcode = 'PT400';
    end if;
    php := round(abs(delta) * rate, 2);
    if php = 0 then
      raise exception 'The adjustment is less than one centavo.' using errcode = 'PT400';
    end if;
    insert into public.transactions
      (user_id, account_id, date, category, income, expense, notes, currency, original_amount, fx_rate)
    values (p_user_id, p_account_id, p_date, 'Reconciliation',
      case when delta > 0 then php else 0 end, case when delta < 0 then php else 0 end,
      p_notes, wallet.currency, abs(delta), rate)
    returning * into entry;
    if wallet.currency <> 'PHP' then
      perform public.merge_fx_rates(p_user_id,
        jsonb_build_object(wallet.currency, jsonb_build_object('rate', rate, 'date', p_date)));
    end if;
  end if;
  insert into public.wallet_checks (user_id, account_id, statement_date, actual, difference)
  values (p_user_id, p_account_id, p_date, p_actual, delta);
  return jsonb_build_object('changed', delta <> 0, 'balance', p_actual, 'difference', delta,
    'transaction', case when delta <> 0 then to_jsonb(entry) end);
end $$;

revoke execute on function public.wallet_balance_at(uuid, uuid, date) from public, anon;
revoke execute on function public.reconcile_wallet(uuid, uuid, date, numeric, numeric, numeric, text, text, text) from public, anon;
grant execute on function public.wallet_balance_at(uuid, uuid, date) to authenticated, service_role;
grant execute on function public.reconcile_wallet(uuid, uuid, date, numeric, numeric, numeric, text, text, text) to authenticated, service_role;
