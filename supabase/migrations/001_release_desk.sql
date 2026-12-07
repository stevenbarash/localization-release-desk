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

create table desk.cases (
  id uuid primary key default gen_random_uuid(),
  revision integer not null default 1,
  live_receipt uuid,
  seed_russian text not null default 'Не подошло? Вы можете вернуть товар в течение 14 дней с момента доставки. Товары категории Final Sale возврату не подлежат.'
);
create table desk.source_revisions (
  case_id uuid references desk.cases not null,
  revision integer not null,
  anchor text not null references desk.fixtures,
  english text not null,
  primary key (case_id, revision)
);
create table desk.publications (
  receipt uuid not null default gen_random_uuid(),
  case_id uuid not null,
  publication_key uuid not null,
  fingerprint bytea not null,
  draft_id uuid not null,
  locale text not null check (locale = 'ru'),
  russian text not null check (btrim(russian) <> ''),
  revision integer not null,
  committed_at timestamptz not null default clock_timestamp(),
  primary key (case_id, receipt),
  unique (case_id, publication_key),
  foreign key (case_id, revision) references desk.source_revisions
);
alter table desk.cases add foreign key (id, live_receipt) references desk.publications(case_id, receipt);

create function public.create_case() returns uuid
language plpgsql security definer set search_path = '' as $$
declare new_id uuid;
begin
  insert into desk.cases default values returning id into new_id;
  insert into desk.source_revisions
    select new_id, 1, anchor, english from desk.fixtures where anchor = 'delivery';
  return new_id;
end;
$$;

create function public.read_case(p_case uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'id', c.id,
    'source', jsonb_build_object('revision', s.revision, 'english', s.english, 'anchor', s.anchor,
      'days', 14, 'exclusion', 'Final Sale'),
    'live', jsonb_build_object('revision', coalesce(p.revision, 1), 'russian', coalesce(p.russian, c.seed_russian),
      'seed', p.receipt is null, 'receipt', p.receipt),
    'publicationCount', (select count(*) from desk.publications where case_id = c.id)
  ) from desk.cases c join desk.source_revisions s on (s.case_id, s.revision) = (c.id, c.revision)
  left join desk.publications p on (p.case_id, p.receipt) = (c.id, c.live_receipt)
  where c.id = p_case;
$$;

create function public.edit_source(p_case uuid, p_revision integer, p_anchor text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare current_rev integer;
begin
  select revision into strict current_rev from desk.cases where id = p_case for update;
  if current_rev is distinct from p_revision then
    return jsonb_build_object('status', 'stale_source', 'revision', current_rev);
  end if;
  insert into desk.source_revisions select p_case, current_rev+1, anchor, english
    from desk.fixtures where anchor = p_anchor;
  if not found then raise exception 'Unsupported source fixture' using errcode = '22023'; end if;
  update desk.cases set revision = current_rev+1 where id = p_case;
  return jsonb_build_object('status', 'edited', 'revision', current_rev+1);
end;
$$;

create function desk.fingerprint(uuid, text, uuid, integer, text) returns bytea
language sql immutable strict set search_path = '' as $$
  select sha256(convert_to(jsonb_build_array($1,$2,$3,$4,$5)::text, 'UTF8'));
$$;

create function desk.receipt_result(p desk.publications, status text) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('status', status, 'receipt', p.receipt, 'committedAt', p.committed_at);
$$;

create function public.lookup_receipt(p_case uuid, p_key uuid, p_locale text, p_draft uuid, p_revision integer, p_russian text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce((
    select case when fingerprint = desk.fingerprint(p_case,p_locale,p_draft,p_revision,p_russian)
      then desk.receipt_result(p, 'replayed') else jsonb_build_object('status','key_reuse') end
    from desk.publications p where case_id = p_case and publication_key = p_key
  ), jsonb_build_object('status','not_found'));
$$;

create function public.publish_translation(p_case uuid, p_key uuid, p_locale text, p_draft uuid, p_revision integer, p_russian text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare current_rev integer; prior jsonb; created desk.publications;
begin
  select revision into strict current_rev from desk.cases where id = p_case for update;
  -- A lost response remains recoverable even if an editor has advanced the source.
  prior := public.lookup_receipt(p_case,p_key,p_locale,p_draft,p_revision,p_russian);
  if prior->>'status' <> 'not_found' then return prior; end if;
  if current_rev is distinct from p_revision then
    return jsonb_build_object('status','stale_source','revision',current_rev);
  end if;
  insert into desk.publications(case_id,publication_key,fingerprint,draft_id,locale,russian,revision)
    values (p_case,p_key,desk.fingerprint(p_case,p_locale,p_draft,p_revision,p_russian),p_draft,p_locale,p_russian,p_revision)
    returning * into created;
  update desk.cases set live_receipt = created.receipt where id = p_case;
  return desk.receipt_result(created, 'published');
end;
$$;

revoke all on function public.create_case(), public.read_case(uuid), public.edit_source(uuid,integer,text),
  public.lookup_receipt(uuid,uuid,text,uuid,integer,text), public.publish_translation(uuid,uuid,text,uuid,integer,text)
  from public, anon, authenticated;
grant execute on function public.create_case(), public.read_case(uuid), public.edit_source(uuid,integer,text),
  public.lookup_receipt(uuid,uuid,text,uuid,integer,text), public.publish_translation(uuid,uuid,text,uuid,integer,text)
  to service_role;
commit;
