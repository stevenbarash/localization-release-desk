begin;
create schema desk;
revoke all on schema desk from public, anon, authenticated, service_role;

create table desk.fixtures (
  anchor text primary key check (anchor in ('delivery', 'purchase')),
  english text not null
);
insert into desk.fixtures values
  ('delivery', 'Not quite your thing? You can return it within 14 days of delivery. Final Sale items are excluded.'),
  ('purchase', 'Not quite your thing? You can return it within 14 days of purchase. Final Sale items are excluded.');

create function public.read_policy() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('revision', 1, 'english', english) from desk.fixtures where anchor = 'delivery';
$$;
revoke all on function public.read_policy() from public, anon, authenticated;
grant execute on function public.read_policy() to service_role;
commit;
