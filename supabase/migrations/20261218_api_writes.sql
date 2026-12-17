-- Existing clients can keep sending unkeyed requests. Only a confirmed action
-- with a key has a receipt, and only the API service can read or create one.
create table if not exists public.api_write_receipts (
  user_id uuid not null references auth.users(id) on delete cascade,
  request_id text not null check (length(request_id) between 1 and 128),
  request_hash text not null,
  result jsonb not null,
  created_at timestamptz not null default now(),
  primary key (user_id, request_id)
);
alter table public.api_write_receipts enable row level security;
revoke all on public.api_write_receipts from public, anon, authenticated;
grant select, insert on public.api_write_receipts to service_role;

-- No backfill. An old transfer keeps its existing gap when edited for notes.
alter table public.transfers
  add column if not exists book_rate numeric(24,12) check (book_rate > 0),
  add column if not exists to_rate numeric(24,12) check (to_rate > 0),
  add column if not exists plan_action text check (plan_action in ('save','release'));

-- Merge under a row lock. A backdated expense must not replace today's rate.
create or replace function public.merge_fx_rates(p_user_id uuid, p_rates jsonb)
returns void language plpgsql security invoker set search_path = '' as $$
declare
  rates jsonb;
  item record;
begin
  if p_rates is null or p_rates = '{}'::jsonb then return; end if;
  insert into public.settings(user_id, key, value) values (p_user_id, 'fx_rates', '{}')
    on conflict (user_id, key) do nothing;
  select value::jsonb into strict rates from public.settings
    where user_id = p_user_id and key = 'fx_rates' for update;
  for item in select * from jsonb_each(p_rates) loop
    if item.key !~ '^[A-Z]{3}$' or item.key = 'PHP'
       or coalesce((item.value->>'rate')::numeric, 0) <= 0
       or (item.value->>'date')::date is null then
      raise exception 'Invalid currency, rate or date' using errcode = 'PT400';
    end if;
    if coalesce(rates->item.key->>'date', '') <= item.value->>'date' then
      rates := jsonb_set(rates, array[item.key], item.value);
    end if;
  end loop;
  update public.settings set value = rates::text where user_id = p_user_id and key = 'fx_rates';
end $$;
revoke all on function public.merge_fx_rates(uuid,jsonb) from public, anon;
grant execute on function public.merge_fx_rates(uuid,jsonb) to authenticated, service_role;

-- The app and API save every part of a transfer in one transaction.
create or replace function public.write_ledger_entries(
  p_user_id uuid, p_entries jsonb, p_transfer jsonb, p_rates jsonb, p_previous jsonb
) returns void language plpgsql security invoker set search_path = '' as $$
declare
  item public.transactions%rowtype;
  movement public.transfers%rowtype;
  old_transfer public.transfers%rowtype;
  wallet record;
  category_list jsonb;
begin
  if p_transfer is not null then
    movement := jsonb_populate_record(null::public.transfers, p_transfer);
    if jsonb_array_length(p_entries) is distinct from (case when movement.fee_tx_id is null then 0 else 1 end)
       or (p_entries->0->>'id')::uuid is distinct from movement.fee_tx_id then
      raise exception 'The fee and transfer must be saved together.' using errcode = 'PT400';
    end if;
    if p_previous is not null then
      select * into old_transfer from public.transfers
        where id = movement.id and user_id = p_user_id for update;
      if not found or old_transfer.id is distinct from (p_previous->>'id')::uuid
         or old_transfer.fee_tx_id is distinct from (p_previous->>'fee_tx_id')::uuid
         or old_transfer.from_amount is distinct from (p_previous->>'from_amount')::numeric
         or old_transfer.to_amount is distinct from (p_previous->>'to_amount')::numeric
         or old_transfer.from_account_id is distinct from (p_previous->>'from_account_id')::uuid
         or old_transfer.to_account_id is distinct from (p_previous->>'to_account_id')::uuid
         or old_transfer.fee_amount is distinct from (p_previous->>'fee_amount')::numeric
         or old_transfer.date is distinct from (p_previous->>'date')::date
         or old_transfer.notes is distinct from p_previous->>'notes'
         or old_transfer.plan_action is distinct from p_previous->>'plan_action'
         or (old_transfer.fee_tx_id is not null and movement.fee_tx_id <> old_transfer.fee_tx_id) then
        raise exception 'The transfer changed. Refresh it and retry.' using errcode = 'PT409';
      end if;
    end if;
    -- A transfer can cross currencies. Compare each quoted leg separately,
    -- locking in the same order as ledger_wallet_lock through commit.
    -- Older clients send only IDs and amounts.
    if p_transfer ?| array['from_currency', 'to_currency'] then
      for wallet in
        select id, currency from public.accounts where user_id = p_user_id
          and id in (movement.from_account_id, movement.to_account_id) order by id for share
      loop
        if (wallet.id = movement.from_account_id and wallet.currency <> p_transfer->>'from_currency')
           or (wallet.id = movement.to_account_id and wallet.currency <> p_transfer->>'to_currency') then
          raise exception 'A wallet changed currency. Refresh both wallets and review the transfer amounts.'
            using errcode = 'PT409';
        end if;
      end loop;
    end if;
  end if;

  for item in select * from jsonb_populate_recordset(null::public.transactions, p_entries) loop
    if p_transfer is not null then
      insert into public.settings(user_id, key, value) values (p_user_id, 'custom_categories', '[]')
        on conflict (user_id, key) do nothing;
      select value::jsonb into strict category_list from public.settings
        where user_id = p_user_id and key = 'custom_categories' for update;
      if not exists (select from jsonb_array_elements(category_list) c
                      where lower(c->>'name') = lower(item.category)) then
        update public.settings set value = (category_list || jsonb_build_array(jsonb_build_object(
          'name',item.category, 'type',case when item.income > 0 then 'income' else 'expense' end)))::text
          where user_id = p_user_id and key = 'custom_categories';
      end if;
    end if;
    if p_transfer is null and p_previous is not null then
      -- A bot correction must not overwrite an edit made after its read.
      update public.transactions t set date = item.date, category = item.category,
        income = item.income, expense = item.expense, notes = item.notes,
        original_amount = item.original_amount, currency = item.currency, fx_rate = item.fx_rate,
        account_id = item.account_id, from_account_id = item.from_account_id
        where t.id = item.id and t.user_id = p_user_id
          and (to_jsonb(t) - 'created_at') = (p_previous - 'created_at')
          and not exists (select from public.transfers f where f.user_id = p_user_id and f.fee_tx_id = t.id);
      if not found then raise exception 'The entry changed. Refresh it and retry.' using errcode = 'PT409'; end if;
    elsif item.id = old_transfer.fee_tx_id then
      update public.transactions set date = item.date, category = item.category,
        income = item.income, expense = item.expense, notes = item.notes,
        original_amount = item.original_amount, currency = 'PHP', fx_rate = 1,
        account_id = null, from_account_id = null
        where id = item.id and user_id = p_user_id;
      if not found then raise exception 'Missing linked fee.' using errcode = 'PT409'; end if;
    else
      insert into public.transactions (id, user_id, date, category, income, expense, notes,
        account_id, from_account_id, currency, original_amount, fx_rate)
        values (item.id, p_user_id, item.date, item.category, item.income, item.expense,
          item.notes, item.account_id, item.from_account_id, item.currency, item.original_amount, item.fx_rate);
    end if;
  end loop;

  if p_transfer is not null then
    if p_previous is null then
      insert into public.transfers(id, user_id, date, from_account_id, to_account_id, from_amount,
        to_amount, fee_amount, fee_tx_id, notes, book_rate, to_rate, plan_action)
        values (movement.id, p_user_id, movement.date, movement.from_account_id, movement.to_account_id,
          movement.from_amount, movement.to_amount, movement.fee_amount, movement.fee_tx_id,
          movement.notes, movement.book_rate, movement.to_rate, movement.plan_action);
    else
      update public.transfers set date = movement.date, from_account_id = movement.from_account_id,
        to_account_id = movement.to_account_id, from_amount = movement.from_amount,
        to_amount = movement.to_amount, fee_amount = movement.fee_amount, fee_tx_id = movement.fee_tx_id,
        notes = movement.notes, book_rate = movement.book_rate, to_rate = movement.to_rate,
        plan_action = movement.plan_action where id = movement.id and user_id = p_user_id;
      if old_transfer.fee_tx_id is not null and movement.fee_tx_id is null then
        delete from public.transactions where id = old_transfer.fee_tx_id and user_id = p_user_id;
      end if;
    end if;
  end if;
  perform public.merge_fx_rates(p_user_id, p_rates);
end $$;
revoke all on function public.write_ledger_entries(uuid,jsonb,jsonb,jsonb,jsonb) from public, anon;
grant execute on function public.write_ledger_entries(uuid,jsonb,jsonb,jsonb,jsonb) to authenticated, service_role;

-- The Edge Function validates the request and allocates row IDs before this
-- call. A receipt and all money, category and FX writes commit together.
create or replace function public.api_post_entries(
  p_user_id uuid, p_key text, p_hash text, p_entries jsonb, p_transfer jsonb,
  p_rates jsonb, p_result jsonb, p_previous jsonb default null
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  prior public.api_write_receipts%rowtype;
begin
  if p_key is not null then
    -- The unique index serializes competing requests, including requests
    -- that arrived before the first transaction had finished committing.
    insert into public.api_write_receipts(user_id, request_id, request_hash, result)
      values (p_user_id, p_key, p_hash, p_result) on conflict do nothing;
    if not found then
      select * into strict prior from public.api_write_receipts
        where user_id = p_user_id and request_id = p_key;
      if prior.request_hash is distinct from p_hash then
        raise exception 'Idempotency-Key was already used for a different request.' using errcode = 'PT409';
      end if;
      return prior.result;
    end if;
  end if;

  perform public.write_ledger_entries(p_user_id, p_entries, p_transfer, p_rates, p_previous);
  return p_result;
end $$;
revoke all on function public.api_post_entries(uuid,text,text,jsonb,jsonb,jsonb,jsonb,jsonb) from public, anon, authenticated;
grant execute on function public.api_post_entries(uuid,text,text,jsonb,jsonb,jsonb,jsonb,jsonb) to service_role;

-- Both the installed app and API use this transition. Lock the loan before
-- inspecting its state. A second settlement sees the first receipt and exits.
create or replace function public.set_loan_settlement(
  p_user_id uuid, p_loan_id uuid, p_settled boolean, p_date date, p_account_id uuid,
  p_key_name text default null
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  loan public.loans%rowtype;
  repayment uuid;
begin
  select * into loan from public.loans where user_id = p_user_id and id = p_loan_id for update;
  if not found then raise exception 'Loan not found.' using errcode = 'PT404'; end if;
  if p_settled is null or (p_settled and p_date is null) then
    raise exception 'A settlement needs a date.' using errcode = 'PT400';
  end if;
  if loan.is_settled = p_settled then return to_jsonb(loan); end if;
  if p_account_id is not null and not exists (
    select from public.accounts where user_id = p_user_id and id = p_account_id
      and currency = 'PHP' and (not p_settled or (is_active and opening_date <= p_date))
  ) then raise exception 'Choose a PHP wallet available on that date.' using errcode = 'PT400'; end if;
  if p_settled and loan.deduct then
    insert into public.transactions(user_id, date, category, income, expense, notes,
      account_id, currency, original_amount, fx_rate)
      values (p_user_id, p_date, 'Loan', loan.amount, 0,
        'Repaid by ' || loan.borrower || coalesce(' (via ' || p_key_name || ')', ''),
        p_account_id, 'PHP', loan.amount, 1) returning id into repayment;
  elsif not p_settled and loan.repay_tx_id is not null then
    delete from public.transactions where user_id = p_user_id and id = loan.repay_tx_id
      and category = 'Loan' and income > 0;
    if not found then raise exception 'Review the missing or invalid repayment.' using errcode = 'PT409'; end if;
  end if;
  update public.loans set is_settled = p_settled, settled_at = case when p_settled then p_date end,
    repay_tx_id = repayment, repay_account_id = p_account_id
    where user_id = p_user_id and id = p_loan_id returning * into loan;
  return to_jsonb(loan);
end $$;
revoke all on function public.set_loan_settlement(uuid,uuid,boolean,date,uuid,text) from public, anon;
grant execute on function public.set_loan_settlement(uuid,uuid,boolean,date,uuid,text) to authenticated, service_role;
