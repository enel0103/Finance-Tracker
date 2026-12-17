-- Bootstraps a new Supabase project. Existing installations already have
-- these tables and policies. Do not change their ownership or access rules.
do $$
begin
  if to_regclass('public.transactions') is null then
    create table public.transactions (
      id uuid primary key default gen_random_uuid(),
      user_id uuid not null references auth.users(id) on delete cascade,
      date date not null,
      category text not null,
      income numeric(14,2) not null default 0,
      expense numeric(14,2) not null default 0,
      notes text,
      created_at timestamptz not null default now(),
      check ((income > 0 and expense = 0) or (expense > 0 and income = 0))
    );
    create index transactions_user_date_id on public.transactions(user_id, date, id);
    alter table public.transactions enable row level security;
    create policy "Own transactions" on public.transactions for all
      using (auth.uid() = user_id) with check (auth.uid() = user_id);
  end if;

  if to_regclass('public.budget') is null then
    create table public.budget (
      id uuid primary key default gen_random_uuid(),
      user_id uuid not null references auth.users(id) on delete cascade,
      category text not null,
      amount numeric(14,2) not null default 0,
      created_at timestamptz not null default now()
    );
    alter table public.budget enable row level security;
    create policy "Own budget" on public.budget for all
      using (auth.uid() = user_id) with check (auth.uid() = user_id);
  end if;

  if to_regclass('public.settings') is null then
    create table public.settings (
      id uuid primary key default gen_random_uuid(),
      user_id uuid not null references auth.users(id) on delete cascade,
      key text not null,
      value text not null,
      unique (user_id, key)
    );
    alter table public.settings enable row level security;
    create policy "Own settings" on public.settings for all
      using (auth.uid() = user_id) with check (auth.uid() = user_id);
  end if;
end $$;
