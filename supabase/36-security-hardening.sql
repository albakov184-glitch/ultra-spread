-- Additive, service-only throttles shared by every edge worker. No customer data is removed.
begin;
create table if not exists public.security_rate_limits (
  scope text not null,
  subject text not null,
  window_start timestamptz not null default now(),
  hits integer not null check (hits > 0),
  primary key(scope, subject)
);
alter table public.security_rate_limits enable row level security;
revoke all on public.security_rate_limits from public, anon, authenticated;
grant select,insert,update,delete on public.security_rate_limits to service_role;
create or replace function public.security_rate_allow(p_scope text, p_subject text) returns boolean
language plpgsql security invoker set search_path='' as $$
declare lim integer; span interval; t timestamptz := clock_timestamp(); n integer;
begin
  case p_scope
    when 'invoice' then lim:=5; span:=interval '10 minutes';
    when 'gift' then lim:=20; span:=interval '1 minute';
    when 'login' then lim:=10; span:=interval '1 minute';
    when 'fraudex' then lim:=20; span:=interval '1 minute';
    when 'report' then lim:=20; span:=interval '1 day';
    when 'bot' then lim:=25; span:=interval '30 seconds';
    when 'blacklist' then lim:=60; span:=interval '1 minute';
    when 'payment_alert' then lim:=1; span:=interval '1 day';
    else return false;
  end case;
  if p_subject is null or p_subject !~ '^[a-zA-Z0-9_-]{1,64}$' then return false; end if;
  insert into public.security_rate_limits as r(scope,subject,window_start,hits)
  values(p_scope,p_subject,t,1)
  on conflict(scope,subject) do update set
    window_start=case when r.window_start <= t-span then t else r.window_start end,
    hits=case when r.window_start <= t-span then 1 else least(r.hits+1,lim+1) end
  returning hits into n;
  return n <= lim;
end $$;
revoke all on function public.security_rate_allow(text,text) from public,anon,authenticated;
grant execute on function public.security_rate_allow(text,text) to service_role;

-- Stop unbounded arbitrary feature names without touching historical analytics.
create or replace function public.track_usage(p jsonb) returns void
language plpgsql security definer set search_path='' as $$
declare k text; v jsonb; n int;
begin
  if auth.uid() is null or p is null or jsonb_typeof(p) <> 'object' or pg_column_size(p)>16384 then return; end if;
  for k, v in select * from jsonb_each(p) loop
    continue when k not in ('tab_calc','tab_hist','tab_stats','tab_tools','tab_prof','save_deal','save_circle','save_tri',
      'repeat_trade','currency','tool_price','tool_combo','tool_cp','cp_open','bl_check','bl_report','cal_day','trade_open',
      'share_card','excel','rate_sheet','rate_alert','incognito','plans_open','trial_start','gift','guide','tour')
      or jsonb_typeof(v) <> 'number';
    n := least(greatest(floor((v #>> '{}')::numeric),0),500)::int;
    continue when n=0;
    insert into public.feature_usage(day,feature,user_id,cnt)
    values ((now() at time zone 'Europe/Moscow')::date,k,auth.uid(),n)
    on conflict(day,feature,user_id) do update set cnt=least(public.feature_usage.cnt+excluded.cnt,100000);
  end loop;
end $$;
revoke execute on function public.track_usage(jsonb) from public,anon;
grant execute on function public.track_usage(jsonb) to authenticated;
commit;
