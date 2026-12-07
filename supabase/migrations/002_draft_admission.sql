begin;

alter table desk.cases
  add column generation_count integer not null default 0 check (generation_count between 0 and 6),
  add column draft_id uuid,
  add column draft_revision integer,
  add foreign key (id, draft_revision) references desk.source_revisions(case_id, revision);

create function public.current_draft(p_case uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'status', 'reserved',
    'draftId', c.draft_id,
    'source', jsonb_build_object('revision', s.revision, 'english', s.english, 'anchor', s.anchor,
      'days', 14, 'exclusion', 'Final Sale')
  ) from desk.cases c join desk.source_revisions s on (s.case_id, s.revision) = (c.id, c.draft_revision)
  where c.id = p_case;
$$;

create function public.reserve_draft(p_case uuid, p_previous uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c desk.cases;
begin
  select * into strict c from desk.cases where id = p_case for update;
  -- A concurrent request already reserved the successor. Reuse it and its source snapshot.
  if c.draft_id is distinct from p_previous then
    return public.current_draft(p_case);
  end if;
  if c.generation_count >= 6 then return jsonb_build_object('status', 'generation_limit'); end if;
  update desk.cases set draft_id = gen_random_uuid(), draft_revision = c.revision,
    generation_count = c.generation_count + 1 where id = p_case;
  return public.current_draft(p_case);
end;
$$;

revoke all on function public.current_draft(uuid), public.reserve_draft(uuid, uuid) from public, anon, authenticated;
grant execute on function public.current_draft(uuid), public.reserve_draft(uuid, uuid) to service_role;
commit;
