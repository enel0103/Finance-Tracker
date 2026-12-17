-- One claim at a time per user and month. A carryover is a budget credit,
-- never an increase to a wallet. Use the same formula as bufferSummary().
create or replace function public.claim_buffer(p_date date, p_amount numeric, p_expected numeric)
returns void language plpgsql security invoker set search_path = '' as $$
declare
  owner_id uuid := auth.uid();
  start_date date := date_trunc('month', p_date)::date;
  available numeric;
begin
  if owner_id is null or p_date is null or p_amount is null or p_amount <= 0 or p_amount <> round(p_amount, 2) then
    raise exception 'Choose a valid amount and date.' using errcode = 'PT400';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(owner_id::text || start_date::text, 0));
  select
    coalesce(sum(case when t.date < start_date then
      coalesce(t.income,0) - coalesce(t.expense,0)
      else 0 end - case when t.category in ('Buffer Carryover','Cash on Hand') then coalesce(t.income,0) else 0 end), 0)
    into available
    from public.transactions t
    where t.user_id = owner_id and t.date < start_date + interval '1 month'
    and not (lower(trim(coalesce(t.category,''))) = 'reconciliation' and
      coalesce(t.reconciliation_kind, (
        select a.kind from public.accounts a where a.id = t.account_id and a.user_id = owner_id
      ), 'spending') = 'savings');
  select available + coalesce(sum(case f.plan_action when 'save' then -f.to_amount
      when 'release' then f.from_amount else 0 end), 0)
    into available from public.transfers f where f.user_id = owner_id and f.date < start_date;

  if available is distinct from p_expected or p_amount > available then
    raise exception 'The available buffer changed. Refresh before adding it.' using errcode = 'PT409';
  end if;
  insert into public.transactions(user_id, date, category, income, expense, notes, original_amount, currency, fx_rate)
    values(owner_id, p_date, 'Buffer Carryover', p_amount, 0, 'Added from previous month buffers', p_amount, 'PHP', 1);
end $$;
revoke all on function public.claim_buffer(date,numeric,numeric) from public, anon;
grant execute on function public.claim_buffer(date,numeric,numeric) to authenticated;
