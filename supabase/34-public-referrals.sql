-- P2Pro public referrals, independent of channel partner links.
-- New rows are private to the service role. Campaign starts OFF.
begin;
create table if not exists public.referral_config (
  singleton boolean primary key default true check(singleton),
  enabled boolean not null default false,
  pro_days integer not null default 3 check(pro_days between 0 and 30),
  pct numeric(5,2) not null default 10 check(pct between 0 and 50),
  updated_at timestamptz not null default now()
);
insert into public.referral_config(singleton) values(true) on conflict do nothing;
create table if not exists public.referral_links (
  tg_id bigint primary key check(tg_id>0),
  user_id uuid not null unique,
  code text not null unique default replace(gen_random_uuid()::text,'-','') check(code ~ '^[a-f0-9]{32}$'),
  created_at timestamptz not null default now()
);
create table if not exists public.referral_invites (
  referee_tg bigint primary key check(referee_tg>0),
  referrer_tg bigint not null references public.referral_links(tg_id),
  invited_at timestamptz not null default now(),
  verified_at timestamptz,
  registered_at timestamptz,
  referee_user uuid unique,
  granted_at timestamptz,
  pro_days integer not null check(pro_days between 0 and 30),
  pct numeric(5,2) not null check(pct between 0 and 50),
  challenge_hash text check(challenge_hash is null or challenge_hash~'^[a-f0-9]{64}$'),
  challenge_salt text,
  challenge_expires timestamptz,
  challenge_issued timestamptz,
  challenge_window timestamptz not null default now(),
  challenge_count integer not null default 0 check(challenge_count>=0),
  attempts integer not null default 0 check(attempts>=0),
  check(referee_tg<>referrer_tg)
);
create index if not exists referral_invites_referrer on public.referral_invites(referrer_tg);
create index if not exists referral_invites_pending on public.referral_invites(referee_tg) where verified_at is not null and registered_at is null;
create table if not exists public.referral_commissions (
  source text not null check(source in ('invoice','stars')),
  payment_id text not null,
  referee_tg bigint not null references public.referral_invites(referee_tg),
  referrer_tg bigint not null references public.referral_links(tg_id),
  currency text not null check(currency in ('rub','stars')),
  gross numeric(14,2) not null check(gross>0),
  pct numeric(5,2) not null check(pct between 0 and 50),
  commission numeric(14,2) not null check(commission>=0),
  paid_at timestamptz not null,
  reversed_at timestamptz,
  primary key(source,payment_id)
);
create index if not exists referral_commissions_referrer on public.referral_commissions(referrer_tg);
create table if not exists public.referral_payouts (
  request_id uuid primary key,
  referrer_tg bigint not null references public.referral_links(tg_id),
  currency text not null check(currency in ('rub','stars')),
  amount numeric(14,2) not null check(amount>0),
  created_at timestamptz not null default now()
);
create index if not exists referral_payouts_referrer on public.referral_payouts(referrer_tg);
alter table public.referral_config enable row level security;
alter table public.referral_links enable row level security;
alter table public.referral_invites enable row level security;
alter table public.referral_commissions enable row level security;
alter table public.referral_payouts enable row level security;
revoke all on public.referral_config,public.referral_links,public.referral_invites,public.referral_commissions,public.referral_payouts from public,anon,authenticated;
grant select,insert,update on public.referral_config,public.referral_links,public.referral_invites,public.referral_commissions,public.referral_payouts to service_role;

-- Serialize personal and partner attribution for one Telegram account.
-- The old partner path still works unchanged unless a personal attribution already won.
create or replace function public.referral_partner_guard() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
  perform pg_advisory_xact_lock(new.tg_id);
  if exists(select from public.referral_invites where referee_tg=new.tg_id) then return null; end if;
  return new;
end $$;
drop trigger if exists referral_partner_guard on public.partner_refs;
create trigger referral_partner_guard before insert on public.partner_refs for each row execute function public.referral_partner_guard();

create or replace function public.referral_link(p_tg bigint) returns text
language plpgsql security invoker set search_path='' as $$
declare u uuid; c text;
begin
  select user_id into u from public.tg_users where tg_id=p_tg;
  if u is null then return null; end if;
  select code into c from public.referral_links where tg_id=p_tg and user_id=u;
  if c is not null then return c; end if;
  if not (select enabled from public.referral_config where singleton) then return null; end if;
  insert into public.referral_links(tg_id,user_id) values(p_tg,u) on conflict do nothing;
  select code into c from public.referral_links where tg_id=p_tg and user_id=u;
  return c;
end $$;

-- First entry + CAPTCHA creation are atomic; old bot users and old partner refs cannot be reattributed.
create or replace function public.referral_begin(p_tg bigint,p_code text,p_hash text,p_salt text) returns text
language plpgsql security invoker set search_path='' as $$
declare r public.referral_invites; l public.referral_links; c public.referral_config; t timestamptz:=now();
begin
  if p_tg<=0 or p_code !~ '^[a-f0-9]{32}$' or p_hash !~ '^[a-f0-9]{64}$' or length(p_salt)<>32 then return 'ignored'; end if;
  perform pg_advisory_xact_lock(p_tg);
  select * into r from public.referral_invites where referee_tg=p_tg for update;
  if found then
    select * into l from public.referral_links where tg_id=r.referrer_tg;
    if l.code<>p_code then return 'first_link'; end if;
    if r.verified_at is not null then return 'verified'; end if;
    if r.invited_at < t-interval '7 days' then return 'expired'; end if;
  else
    select * into c from public.referral_config where singleton;
    if not c.enabled then return 'ignored'; end if;
    select l0.* into l from public.referral_links l0 join public.tg_users tu on tu.tg_id=l0.tg_id and tu.user_id=l0.user_id where l0.code=p_code;
    if not found or l.tg_id=p_tg then return 'ignored'; end if;
    if exists(select from public.tg_users where tg_id=p_tg) or exists(select from public.bot_starts where tg_id=p_tg) or exists(select from public.partner_refs where tg_id=p_tg) then return 'ignored'; end if;
    insert into public.bot_starts(tg_id,src) values(p_tg,'r_'||p_code) on conflict do nothing;
    if not found then return 'ignored'; end if;
    insert into public.referral_invites(referee_tg,referrer_tg,pro_days,pct) values(p_tg,l.tg_id,c.pro_days,c.pct) returning * into r;
  end if;
  if r.challenge_window <= t-interval '1 hour' then
    update public.referral_invites set challenge_count=0,attempts=0,challenge_window=t where referee_tg=p_tg returning * into r;
  end if;
  if r.challenge_count>=3 or r.attempts>=5 then return 'limited'; end if;
  if r.challenge_issued>t-interval '30 seconds' and r.challenge_expires>t then return 'recent'; end if;
  update public.referral_invites set challenge_hash=p_hash, challenge_salt=p_salt,challenge_expires=t+interval '10 minutes',challenge_issued=t,challenge_count=challenge_count+1 where referee_tg=p_tg;
  return 'challenge';
end $$;

create or replace function public.referral_verify(p_tg bigint,p_hash text,p_salt text) returns text
language plpgsql security invoker set search_path='' as $$
declare r public.referral_invites; t timestamptz:=now();
begin
  select * into r from public.referral_invites where referee_tg=p_tg for update;
  if not found then return 'none'; end if;
  if r.verified_at is not null then return 'already'; end if;
  if r.challenge_hash is null or r.challenge_expires<=t or r.invited_at<t-interval '7 days' or p_salt is distinct from r.challenge_salt then return 'expired'; end if;
  if r.attempts>=5 then return 'limited'; end if;
  if p_hash is distinct from r.challenge_hash then
    update public.referral_invites set attempts=attempts+1 where referee_tg=p_tg;
    return case when r.attempts+1>=5 then 'limited' else 'wrong' end;
  end if;
  update public.referral_invites set verified_at=t,challenge_hash=null,challenge_salt=null,challenge_expires=null where referee_tg=p_tg;
  return 'ok';
end $$;

-- Called by the existing bot cron; signup and payment flows never depend on this function.
-- Atomic row lock and recorded granted_at prevent duplicated PRO, even across concurrent cron runs.
-- Actual paid invoices and Star charges are authoritative, not client JSON or promo gifts.
create or replace function public.referral_reconcile() returns jsonb
language plpgsql security invoker set search_path='' as $$
declare r record; n int:=0; m int:=0; a int; now0 timestamptz:=now();
begin
  if not pg_try_advisory_xact_lock(834342187,1) then return jsonb_build_object('busy',true); end if;
  for r in select i.referee_tg,i.referrer_tg,i.pro_days,tu.user_id as referee_uid,tu.created_at as reg,l.user_id as owner_uid
    from public.referral_invites i join public.tg_users tu on tu.tg_id=i.referee_tg
    join public.referral_links l on l.tg_id=i.referrer_tg
    join public.tg_users own on own.tg_id=l.tg_id and own.user_id=l.user_id
    where i.verified_at is not null and i.registered_at is null and tu.created_at>=i.invited_at
      and tu.user_id<>l.user_id and not exists(select from public.partner_refs p where p.tg_id=i.referee_tg)
    order by i.invited_at limit 100 for update of i skip locked
  loop
    begin
    update public.referral_invites set registered_at=r.reg,referee_user=r.referee_uid,granted_at=now0 where referee_tg=r.referee_tg and registered_at is null;
    if found then
      if r.pro_days>0 then perform public.admin_gift_pro(r.owner_uid,r.pro_days); end if;
      n:=n+1;
    end if;
    exception when foreign_key_violation then null; -- account removed during reconciliation; retry other rows
    end;
  end loop;
  -- Only settled, paid amounts; refunds or chargebacks reverse the relevant unique ledger entry.
  insert into public.referral_commissions(source,payment_id,referee_tg,referrer_tg,currency,gross,pct,commission,paid_at,reversed_at)
    select 'invoice',p.id,i.referee_tg,i.referrer_tg,'rub',p.price_rub,i.pct,round(p.price_rub*i.pct/100,2),p.paid_at,
      case when p.status='chargeback' then now0 else null end
    from public.referral_invites i join public.crypto_invoices p on coalesce(p.gift_from,p.user_id)=i.referee_user
    where i.registered_at is not null and p.paid_at>=i.registered_at and p.price_rub>0 and i.pct>0 and p.status in('paid','chargeback')
    on conflict(source,payment_id) do nothing;
  get diagnostics a=row_count; m:=m+a;
  insert into public.referral_commissions(source,payment_id,referee_tg,referrer_tg,currency,gross,pct,commission,paid_at,reversed_at)
    select 'stars',p.charge_id,i.referee_tg,i.referrer_tg,'stars',p.stars,i.pct,floor(p.stars*i.pct/100),p.created_at,
      case when p.refunded then now0 else null end
    from public.referral_invites i join public.star_payments p on p.tg_id=i.referee_tg
    where i.registered_at is not null and p.created_at>=i.registered_at and p.stars>0 and i.pct>0
    on conflict(source,payment_id) do nothing;
  get diagnostics a=row_count; m:=m+a;
  update public.referral_commissions c set reversed_at=now0 where c.reversed_at is null and (
    (c.source='invoice' and exists(select from public.crypto_invoices p where p.id=c.payment_id and p.status='chargeback'))
    or(c.source='stars' and exists(select from public.star_payments p where p.charge_id=c.payment_id and p.refunded)));
  return jsonb_build_object('registrations',n,'commissions',m);
end $$;

-- Private aggregate of one referrer's history. Never expose invitees' account IDs or payment IDs to them.
create or replace function public.referral_stats(p_tg bigint) returns jsonb
language sql stable security invoker set search_path='' as $$
  select jsonb_build_object(
    'invited',(select count(*) from public.referral_invites where referrer_tg=p_tg),
    'verified',(select count(*) from public.referral_invites where referrer_tg=p_tg and verified_at is not null),
    'registered',(select count(*) from public.referral_invites where referrer_tg=p_tg and registered_at is not null),
    'days',(select coalesce(sum(pro_days),0) from public.referral_invites where referrer_tg=p_tg and granted_at is not null),
    'payers',(select count(distinct referee_tg) from public.referral_commissions where referrer_tg=p_tg and reversed_at is null),
    'rub',coalesce((select sum(commission) from public.referral_commissions where referrer_tg=p_tg and currency='rub' and reversed_at is null),0),
    'stars',coalesce((select sum(commission) from public.referral_commissions where referrer_tg=p_tg and currency='stars' and reversed_at is null),0),
    'held_rub',coalesce((select sum(commission) from public.referral_commissions where referrer_tg=p_tg and currency='rub' and reversed_at is null and paid_at>now()-interval '7 days'),0),
    'held_stars',coalesce((select sum(commission) from public.referral_commissions where referrer_tg=p_tg and currency='stars' and reversed_at is null and paid_at>now()-interval '7 days'),0),
    'paid_rub',coalesce((select sum(amount) from public.referral_payouts where referrer_tg=p_tg and currency='rub'),0),
    'paid_stars',coalesce((select sum(amount) from public.referral_payouts where referrer_tg=p_tg and currency='stars'),0)
  )
$$;

-- Records a manually completed payout; no transfer is performed. Duplicate confirmation IDs are safe.
create or replace function public.referral_record_payout(p_tg bigint,p_currency text,p_amount numeric,p_request uuid) returns jsonb
language plpgsql security invoker set search_path='' as $$
declare s jsonb; available numeric; existing public.referral_payouts;
begin
  if p_currency not in('rub','stars') or p_amount<=0 or p_amount<>round(p_amount,2) or (p_currency='stars' and p_amount<>floor(p_amount)) then raise exception 'invalid amount'; end if;
  perform pg_advisory_xact_lock(834342187,1);
  select * into existing from public.referral_payouts where request_id=p_request;
  if found then
    if existing.referrer_tg<>p_tg or existing.currency<>p_currency or existing.amount<>p_amount then raise exception 'request mismatch'; end if;
    return jsonb_build_object('duplicate',true);
  end if;
  perform public.referral_reconcile(); -- recheck refunds in the same locked transaction
  select public.referral_stats(p_tg) into s;
  available:=(s->>p_currency)::numeric-(s->>('held_'||p_currency))::numeric-(s->>('paid_'||p_currency))::numeric;
  if p_amount>available then raise exception 'amount exceeds available balance'; end if;
  insert into public.referral_payouts(request_id,referrer_tg,currency,amount) values(p_request,p_tg,p_currency,p_amount);
  return jsonb_build_object('ok',true);
end $$;

revoke all on function public.referral_partner_guard(),public.referral_link(bigint),public.referral_begin(bigint,text,text,text),public.referral_verify(bigint,text,text),public.referral_reconcile(),public.referral_stats(bigint),public.referral_record_payout(bigint,text,numeric,uuid) from public,anon,authenticated;
grant execute on function public.referral_partner_guard(),public.referral_link(bigint),public.referral_begin(bigint,text,text,text),public.referral_verify(bigint,text,text),public.referral_reconcile(),public.referral_stats(bigint),public.referral_record_payout(bigint,text,numeric,uuid) to service_role;
commit;
