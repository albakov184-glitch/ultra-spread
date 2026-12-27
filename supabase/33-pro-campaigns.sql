-- Общая акция PRO. Безопасное начальное состояние: выключена, цены обычные.
-- Сначала выполнить в SQL Editor / миграции, затем выпустить функции и сайт.
begin;
create table if not exists public.pro_campaign (
  singleton boolean primary key default true check (singleton),
  title text not null default 'Акция P2Pro' check (char_length(btrim(title)) between 1 and 80),
  enabled boolean not null default false,
  starts_at timestamptz,
  ends_at timestamptz,
  rm integer not null default 490 check (rm between 1 and 490),
  ry integer not null default 3990 check (ry between 1 and 3990),
  m integer not null default 350 check (m between 1 and 350),
  y integer not null default 2650 check (y between 1 and 2650),
  updated_at timestamptz not null default now(),
  check (starts_at is null or ends_at is null or starts_at < ends_at),
  check (not enabled or (starts_at is not null and ends_at is not null))
);
alter table public.pro_campaign enable row level security;
revoke all on public.pro_campaign from public, anon, authenticated;
grant select on public.pro_campaign to anon, authenticated;
grant select, insert, update on public.pro_campaign to service_role;
drop policy if exists "active campaign only" on public.pro_campaign;
create policy "active campaign only" on public.pro_campaign for select to anon, authenticated
  using (enabled and starts_at <= now() and ends_at > now());
insert into public.pro_campaign (singleton) values (true) on conflict (singleton) do nothing;

-- Только активная акция; один и тот же источник для публичного сайта и расчёта счёта.
create or replace function public.pro_active_campaign() returns jsonb
language sql stable security invoker set search_path = '' as $$
  select to_jsonb(c) - 'singleton' - 'updated_at'
  from public.pro_campaign c
  where c.singleton and c.enabled and c.starts_at <= now() and c.ends_at > now()
$$;
revoke execute on function public.pro_active_campaign() from public, anon, authenticated;
grant execute on function public.pro_active_campaign() to anon, authenticated, service_role;

-- Обычная/персональная цена не изменяется без акции. В акции выбирается меньшая
-- цена, скидки никогда не складываются; разовый промокод не распространяется на подарки.
-- SECURITY INVOKER: RLS custom_prices разрешает читать только свою строку.
create or replace function public.pro_prices(p_uid uuid default null, p_gift boolean default false) returns jsonb
language plpgsql stable security invoker set search_path = '' as $$
declare
  uid uuid;
  cp public.custom_prices;
  c jsonb;
  m integer := 350;
  y integer := 2650;
  rm integer := 490;
  ry integer := 3990;
begin
  if current_user = 'service_role' then
    uid := p_uid;
  else
    uid := auth.uid();
    if p_uid is not null and p_uid is distinct from uid then
      raise exception 'forbidden' using errcode = '42501';
    end if;
  end if;
  if uid is null then raise exception 'not signed in' using errcode = '42501'; end if;
  select * into cp from public.custom_prices where user_id = uid;
  if found and not (p_gift and cp.once) then
    m := coalesce(cp.m, m); y := coalesce(cp.y, y);
    rm := coalesce(cp.rm, rm); ry := coalesce(cp.ry, ry);
  end if;
  c := public.pro_active_campaign();
  if c is not null then
    m := least(m, (c->>'m')::integer);
    y := least(y, (c->>'y')::integer);
    rm := least(rm, (c->>'rm')::integer);
    ry := least(ry, (c->>'ry')::integer);
  end if;
  return jsonb_build_object('m',m,'y',y,'rm',rm,'ry',ry,'campaign',c);
end $$;
revoke execute on function public.pro_prices(uuid,boolean) from public, anon, authenticated;
grant execute on function public.pro_prices(uuid,boolean) to authenticated, service_role;

-- Сумма Stars фиксируется в счёте, выданном во время акции:
-- выключение/окончание акции не изменяет ранее созданный действующий счёт.
-- Хранит только сервер; Telegram получает короткий непрозрачный ID.
create table if not exists public.pro_star_quotes (
  id uuid primary key default gen_random_uuid(),
  payer_id uuid not null references auth.users(id) on delete cascade,
  gift_to uuid references auth.users(id) on delete cascade,
  period text not null check (period in ('m','y')),
  amount integer not null check (amount > 0),
  expires_at timestamptz not null default (now() + interval '15 minutes'),
  created_at timestamptz not null default now(),
  check (gift_to is null or gift_to <> payer_id)
);
alter table public.pro_star_quotes enable row level security;
revoke all on public.pro_star_quotes from public, anon, authenticated;
grant select, insert, delete on public.pro_star_quotes to service_role;
commit;
