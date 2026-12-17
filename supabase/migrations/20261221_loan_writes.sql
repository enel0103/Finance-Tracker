-- One transaction per request, including batched creations and combined edits/settlements.
create or replace function public.write_loans(p_user_id uuid, p_changes jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  op jsonb;
  fields jsonb;
  prior public.loans%rowtype;
  draft public.loans%rowtype;
  tx public.transactions%rowtype;
  loan_id uuid;
  lend_id uuid;
  creating boolean;
  paying boolean;
  result jsonb := '[]';
begin
  if jsonb_typeof(p_changes) is distinct from 'array' or jsonb_array_length(p_changes) not between 1 and 50 then
    raise exception 'Supply 1 to 50 loan changes.' using errcode = 'PT400';
  end if;
  for op in select value from jsonb_array_elements(p_changes) loop
    loan_id := (op->>'id')::uuid;
    creating := op->>'action' = 'create';
    fields := coalesce(op->'fields','{}');
    paying := (op->>'settled')::boolean;
    prior := null;
    if loan_id is null or coalesce(op->>'action','') not in ('create','edit','delete') then
      raise exception 'Invalid loan operation.' using errcode = 'PT400';
    end if;
    if not creating then
      select * into prior from public.loans where user_id=p_user_id and id=loan_id for update;
      if not found then raise exception 'Loan not found.' using errcode = 'PT404'; end if;
      if to_jsonb(prior) is distinct from op->'expected' then
        -- A simultaneous settlement already achieved the requested state.
        if paying = prior.is_settled and fields = '{}' and op->>'action'='edit'
          and (op->'expected'->>'is_settled')::boolean <> paying then
          result := result || jsonb_build_array(prior);
          continue;
        end if;
        raise exception 'This loan changed elsewhere. Reload before trying again.' using errcode = 'PT409';
      end if;
      if prior.deduct <> (prior.lend_tx_id is not null)
        or (prior.deduct and prior.is_settled) <> (prior.repay_tx_id is not null) then
        raise exception 'Review missing loan links.' using errcode = 'PT409';
      end if;
      for tx in select * from public.transactions where user_id=p_user_id
        and id in (prior.lend_tx_id,prior.repay_tx_id) order by id for update loop
        if tx.category is distinct from 'Loan' or tx.currency is distinct from 'PHP'
          or tx.expense is distinct from (case when tx.id=prior.lend_tx_id then prior.amount else 0 end)
          or tx.income is distinct from (case when tx.id=prior.repay_tx_id then prior.amount else 0 end)
          or exists (select from public.loans where user_id=p_user_id and id<>loan_id and tx.id in (lend_tx_id,repay_tx_id)) then
          raise exception 'Review invalid or shared loan transactions.' using errcode = 'PT409';
        end if;
      end loop;
      if (select count(*) from public.transactions where user_id=p_user_id and id in (prior.lend_tx_id,prior.repay_tx_id))
        <> num_nonnulls(prior.lend_tx_id,prior.repay_tx_id) then
        raise exception 'Review missing loan transactions.' using errcode = 'PT409';
      end if;
      if op->>'action'='delete' then
        delete from public.loans where user_id=p_user_id and id=loan_id;
        delete from public.transactions where user_id=p_user_id and id in (prior.lend_tx_id,prior.repay_tx_id);
        result := result || jsonb_build_array(prior);
        continue;
      end if;
      if prior.is_settled and paying is false then
        select * into prior from jsonb_populate_record(null::public.loans,
          public.set_loan_settlement(p_user_id,loan_id,false,null,prior.repay_account_id));
      end if;
      if prior.is_settled and fields - 'account_id' - 'repay_account_id' <> '{}' then
        raise exception 'Undo the settlement before editing this loan.' using errcode = 'PT409';
      end if;
    end if;

    draft := jsonb_populate_record(prior,fields);
    lend_id := prior.lend_tx_id;
    if coalesce(trim(draft.borrower),'')='' or draft.amount is null or draft.amount<=0
      or draft.amount<>round(draft.amount,2) or draft.date_lent is null or draft.deduct is null
      or coalesce(draft.remind_every_days,0) < 1 then
      raise exception 'Invalid loan details.' using errcode = 'PT400';
    end if;
    -- Repeat the API's one-minute duplicate check after concurrent writers finish.
    if creating and op->>'check_recent' = 'true' then
      perform pg_advisory_xact_lock(hashtextextended('loan:' || p_user_id::text,0));
      if exists (select from public.loans where user_id=p_user_id and lower(borrower)=lower(draft.borrower)
          and amount=draft.amount and date_lent=draft.date_lent and created_at>=now()-interval '1 minute') then
        raise exception 'This loan was just saved. Check Loans before trying again.' using errcode = 'PT409';
      end if;
    end if;
    if creating and op->>'link_id' is not null then
      lend_id := (op->>'link_id')::uuid;
      select * into tx from public.transactions where user_id=p_user_id and id=lend_id for update;
      if not found or not draft.deduct or tx.category is distinct from 'Loan'
        or tx.expense is distinct from draft.amount or tx.income is distinct from 0
        or tx.currency is distinct from 'PHP' or tx.date is distinct from draft.date_lent
        or exists (select from public.loans where user_id=p_user_id and lend_id in (lend_tx_id,repay_tx_id)) then
        raise exception 'Review the linked expense, date and amount.' using errcode = 'PT409';
      end if;
      draft.account_id := coalesce(draft.account_id,tx.account_id);
    end if;
    if draft.account_id is not null and (creating or draft.account_id is distinct from prior.account_id
        or draft.date_lent<>prior.date_lent or draft.deduct<>prior.deduct)
      and not exists (select from public.accounts where user_id=p_user_id and id=draft.account_id
        and currency='PHP' and is_active and opening_date<=draft.date_lent for share) then
      raise exception 'Choose a PHP wallet available on the lending date.' using errcode = 'PT400';
    end if;
    if draft.repay_account_id is not null and draft.repay_account_id is distinct from prior.repay_account_id
      and not exists (select from public.accounts where user_id=p_user_id and id=draft.repay_account_id
        and currency='PHP' and is_active and (prior.settled_at is null or opening_date<=prior.settled_at) for share) then
      raise exception 'Choose an available PHP repayment wallet.' using errcode = 'PT400';
    end if;

    if draft.deduct and lend_id is null then
      insert into public.transactions(user_id,date,category,income,expense,notes,account_id,currency,original_amount,fx_rate)
        values(p_user_id,draft.date_lent,'Loan',0,draft.amount,op->>'note',draft.account_id,'PHP',draft.amount,1)
        returning id into lend_id;
    elsif not draft.deduct and lend_id is not null then
      delete from public.transactions where user_id=p_user_id and id=lend_id;
      lend_id := null;
    elsif lend_id is not null and (fields ? 'account_id' or op ? 'note' or fields ?| array['date_lent','amount']) then
      update public.transactions set date=draft.date_lent,expense=draft.amount,original_amount=draft.amount,
        account_id=draft.account_id, notes=case when creating then notes else coalesce(op->>'note',notes) end
        where user_id=p_user_id and id=lend_id;
    end if;
    if prior.repay_tx_id is not null and fields ? 'repay_account_id' then
      update public.transactions set account_id=draft.repay_account_id where user_id=p_user_id and id=prior.repay_tx_id;
    end if;
    if creating then
      insert into public.loans(id,user_id,borrower,amount,date_lent,notes,remind_every_days,deduct,lend_tx_id,account_id,repay_account_id)
        values(loan_id,p_user_id,draft.borrower,draft.amount,draft.date_lent,draft.notes,draft.remind_every_days,
          draft.deduct,lend_id,draft.account_id,draft.repay_account_id) returning * into draft;
    elsif fields <> '{}' then
      update public.loans set borrower=draft.borrower,amount=draft.amount,date_lent=draft.date_lent,
        notes=draft.notes,remind_every_days=draft.remind_every_days,deduct=draft.deduct,lend_tx_id=lend_id,
        account_id=draft.account_id,repay_account_id=draft.repay_account_id
        where user_id=p_user_id and id=loan_id returning * into draft;
    end if;
    if paying is true then
      result := result || jsonb_build_array(public.set_loan_settlement(p_user_id,loan_id,true,
        (op->>'paid_date')::date,(op->>'paid_wallet')::uuid,op->>'key_name'));
    else
      result := result || jsonb_build_array(draft);
    end if;
  end loop;
  return result;
end $$;
revoke all on function public.write_loans(uuid,jsonb) from public,anon;
grant execute on function public.write_loans(uuid,jsonb) to authenticated,service_role;
