-- Short public referral aliases. Existing 32-character codes remain canonical and valid.
begin;
-- Prevent ambiguous aliases forever. This fails safely if legacy data has a collision.
create unique index if not exists referral_links_short_code on public.referral_links ((left(code,10)));
create or replace function public.referral_resolve(p_code text) returns text
language sql stable security invoker set search_path='' as $$
  select code from public.referral_links
  where (p_code~'^[a-f0-9]{10}$' and left(code,10)=p_code)
     or (p_code~'^[a-f0-9]{32}$' and code=p_code)
$$;
revoke all on function public.referral_resolve(text) from public,anon,authenticated;
grant execute on function public.referral_resolve(text) to service_role;
-- A generated code may very rarely collide in the short prefix; retry without replacing any prior code.
create or replace function public.referral_link(p_tg bigint) returns text
language plpgsql security invoker set search_path='' as $$
declare u uuid; c text; attempt integer;
begin
  select user_id into u from public.tg_users where tg_id=p_tg;
  if u is null then return null; end if;
  select code into c from public.referral_links where tg_id=p_tg and user_id=u;
  if c is not null then return c; end if;
  if not (select enabled from public.referral_config where singleton) then return null; end if;
  for attempt in 1..5 loop
    insert into public.referral_links(tg_id,user_id) values(p_tg,u) on conflict do nothing;
    select code into c from public.referral_links where tg_id=p_tg and user_id=u;
    if c is not null then return c; end if;
    if exists(select from public.referral_links where tg_id=p_tg or user_id=u) then return null; end if;
  end loop;
  return null;
end $$;
revoke all on function public.referral_link(bigint) from public,anon,authenticated;
grant execute on function public.referral_link(bigint) to service_role;
commit;
