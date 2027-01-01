-- Co-parent admin support (per-Bookshelf, separate accounts).
--
-- Permission model:
-- - Owner (`bookshelves.owner_id = user_id`): full control including Bookshelf
--   deletion, inviting Co-Parents (`invited_role = 'parent'`), and removing Co-Parents.
-- - Co-Parent (`bookshelf_members.role = 'parent'`, `status = 'active'`,
--   `user_id <> bookshelves.owner_id`): full day-to-day Parent admin on that
--   Bookshelf (all Stories, recording/Mux uploads, child name/avatar/photo,
--   Story unlinking/restoration, Story sharing between parented Bookshelves,
--   Reader list/counts, inviting/cancelling/resending/removing Readers).
--   Co-Parents cannot delete the Bookshelf, invite Co-Parents, or remove the
--   Owner or other Co-Parents.

-- ---------------------------------------------------------------------------
-- 1. Invitation role column (defaults to 'reader' for full backward compat)
-- ---------------------------------------------------------------------------

alter table public.reader_invitations
  add column if not exists invited_role text not null default 'reader'
  check (invited_role in ('reader', 'parent'));

-- ---------------------------------------------------------------------------
-- 2. Private Parent & Invitation authorization helpers
-- ---------------------------------------------------------------------------

create or replace function private.is_user_bookshelf_parent(
  target_user_id uuid,
  target_bookshelf_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select target_user_id is not null
    and target_bookshelf_id is not null
    and exists (
      select 1
      from public.bookshelves b
      where b.id = target_bookshelf_id
        and (
          b.owner_id = target_user_id
          or exists (
            select 1
            from public.bookshelf_members m
            where m.bookshelf_id = b.id
              and m.user_id = target_user_id
              and m.role = 'parent'
              and m.status = 'active'
          )
        )
    );
$$;
revoke all on function private.is_user_bookshelf_parent(uuid, uuid) from public, anon, authenticated;
grant execute on function private.is_user_bookshelf_parent(uuid, uuid) to service_role;

create or replace function private.is_current_user_bookshelf_parent(target_bookshelf_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.is_user_bookshelf_parent(auth.uid(), target_bookshelf_id);
$$;
revoke all on function private.is_current_user_bookshelf_parent(uuid) from public, anon;
grant execute on function private.is_current_user_bookshelf_parent(uuid) to authenticated;

create or replace function private.can_user_manage_invitation(
  caller_id uuid,
  target_invitation_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select caller_id is not null
    and target_invitation_id is not null
    and exists (
      select 1
      from public.reader_invitations i
      where i.id = target_invitation_id
        and exists (
          select 1 from public.reader_invitation_bookshelves ib
          where ib.invitation_id = i.id
        )
        and (
          -- Owners can manage any invitation on Bookshelves they own.
          not exists (
            select 1
            from public.reader_invitation_bookshelves ib
            join public.bookshelves b on b.id = ib.bookshelf_id
            where ib.invitation_id = i.id
              and (
                b.owner_id <> caller_id
                or not private.is_user_bookshelf_parent(caller_id, b.id)
              )
          )
          or (
            -- Co-Parents can manage Reader invitations they created on Bookshelves they still co-parent.
            i.invited_role = 'reader'
            and i.created_by = caller_id
            and not exists (
              select 1
              from public.reader_invitation_bookshelves ib
              where ib.invitation_id = i.id
                and not private.is_user_bookshelf_parent(caller_id, ib.bookshelf_id)
            )
          )
        )
    );
$$;
revoke all on function private.can_user_manage_invitation(uuid, uuid) from public, anon, authenticated;
grant execute on function private.can_user_manage_invitation(uuid, uuid) to service_role;

-- ---------------------------------------------------------------------------
-- 3. Recording, Mux finalization, profiles, child settings, photos & sharing
-- ---------------------------------------------------------------------------

create or replace function private.can_current_user_record_to_bookshelf(target_bookshelf_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select auth.uid() is not null and (
    private.is_current_user_bookshelf_parent(target_bookshelf_id)
    or private.is_current_user_bookshelf_reader(target_bookshelf_id)
  );
$$;
revoke all on function private.can_current_user_record_to_bookshelf(uuid) from public, anon;
grant execute on function private.can_current_user_record_to_bookshelf(uuid) to authenticated;

-- Allow active Co-Parents (role = 'parent') to finalize Mux Story uploads just like Owners and Readers.
create or replace function public.finalize_mux_story_upload(
  target_event_id text,
  target_upload_id text,
  target_asset_id text,
  target_playback_id text,
  target_story_id uuid,
  target_segment_index integer default null,
  target_duration_seconds double precision default null
)
returns uuid[]
language plpgsql
security definer
set search_path = ''
as $$
declare
  reservation public.story_uploads%rowtype;
  segment_row public.story_mux_segments%rowtype;
  existing_creator uuid;
  existing_provider text;
  requested_bookshelf_id uuid;
  linked_bookshelf_ids uuid[];
  ready_segments integer;
  total_duration double precision;
  record_asset_id text := target_asset_id;
  record_playback_id text := target_playback_id;
begin
  if target_event_id is null or pg_catalog.char_length(target_event_id) not between 1 and 255
     or target_upload_id is null or pg_catalog.char_length(target_upload_id) not between 1 and 255
     or target_asset_id is null or pg_catalog.char_length(target_asset_id) not between 1 and 255
     or target_playback_id is null or target_playback_id !~ '^[A-Za-z0-9_-]{1,255}$'
     or target_story_id is null
     or (target_segment_index is not null and (target_segment_index < 0 or target_segment_index > 19))
     or (target_segment_index is not null and (target_duration_seconds is null
       or not (target_duration_seconds > 0 and target_duration_seconds < 1000000000))) then
    raise exception 'Mux finalization unavailable' using errcode = '22023';
  end if;

  insert into public.mux_webhook_events (event_id, event_type, story_id)
    values (target_event_id, 'video.asset.ready', target_story_id)
    on conflict (event_id) do nothing;

  select * into reservation from public.story_uploads
    where id = target_story_id
    for update;
  if not found or reservation.mux_target_bookshelf_ids is null
     or not (reservation.bookshelf_id = any(reservation.mux_target_bookshelf_ids))
     or exists (select 1 from public.story_deletions d where d.story_id = target_story_id)
     or (reservation.expires_at <= pg_catalog.clock_timestamp()
       and not exists (select 1 from public.stories s where s.id = target_story_id)) then
    raise exception 'Mux finalization unavailable' using errcode = '42501';
  end if;

  if reservation.mux_segment_count is null then
    if (target_segment_index is not null and target_segment_index <> 0)
       or reservation.mux_upload_id is distinct from target_upload_id
       or (reservation.mux_asset_id is not null and reservation.mux_asset_id <> target_asset_id) then
      raise exception 'Mux finalization unavailable' using errcode = '42501';
    end if;
  else
    if target_segment_index is null or target_segment_index >= reservation.mux_segment_count then
      raise exception 'Mux finalization unavailable' using errcode = '42501';
    end if;
    select * into segment_row from public.story_mux_segments s
      where s.story_id = target_story_id and s.segment_index = target_segment_index
      for update;
    if not found or segment_row.mux_upload_id <> target_upload_id
       or (segment_row.mux_asset_id is not null and segment_row.mux_asset_id <> target_asset_id)
       or (segment_row.mux_playback_id is not null and segment_row.mux_playback_id <> target_playback_id) then
      raise exception 'Mux finalization unavailable' using errcode = '42501';
    end if;
  end if;

  if exists (select 1 from public.stories s where s.id = target_story_id) then
    select coalesce(pg_catalog.array_agg(sb.bookshelf_id order by requested.first_position), '{}'::uuid[])
      into linked_bookshelf_ids
    from (
      select requested.bookshelf_id, pg_catalog.min(requested.ordinality) as first_position
      from pg_catalog.unnest(reservation.mux_target_bookshelf_ids) with ordinality as requested(bookshelf_id, ordinality)
      group by requested.bookshelf_id
    ) as requested
    join public.story_bookshelves sb on sb.story_id = target_story_id
      and sb.bookshelf_id = requested.bookshelf_id and sb.removed_at is null;
    return linked_bookshelf_ids;
  end if;

  if reservation.mux_segment_count is not null then
    if segment_row.status = 'errored' then
      return '{}'::uuid[];
    end if;

    if target_duration_seconds > 1800 and segment_row.status <> 'ready' then
      update public.story_mux_segments
        set status = 'errored', mux_asset_id = coalesce(mux_asset_id, target_asset_id),
            updated_at = pg_catalog.now()
      where story_id = target_story_id and segment_index = target_segment_index;
      update public.story_uploads set mux_status = 'errored' where id = target_story_id;
      return '{}'::uuid[];
    end if;

    update public.story_mux_segments
      set mux_asset_id = target_asset_id,
          mux_playback_id = target_playback_id,
          status = 'ready',
          duration_seconds = target_duration_seconds,
          updated_at = pg_catalog.now()
    where story_id = target_story_id and segment_index = target_segment_index;

    select pg_catalog.count(*) filter (where s.status = 'ready'),
           coalesce(pg_catalog.sum(s.duration_seconds) filter (where s.status = 'ready'), 0)
      into ready_segments, total_duration
    from public.story_mux_segments s
    where s.story_id = target_story_id;
    if total_duration > 1800 then
      update public.story_uploads set mux_status = 'errored' where id = target_story_id;
      return '{}'::uuid[];
    end if;
    if ready_segments < reservation.mux_segment_count then
      update public.story_uploads set mux_status = 'processing'
        where id = target_story_id and mux_status in ('waiting', 'processing');
      return '{}'::uuid[];
    end if;

    if reservation.mux_segment_count = 1 then
      select s.mux_asset_id, s.mux_playback_id into record_asset_id, record_playback_id
        from public.story_mux_segments s
        where s.story_id = target_story_id and s.segment_index = 0;
    end if;
  end if;

  if exists (
    select 1 from pg_catalog.unnest(reservation.mux_target_bookshelf_ids) as requested(bookshelf_id)
    where not exists (
      select 1 from public.bookshelves b
      where b.id = requested.bookshelf_id and b.owner_id = reservation.reader_id
    ) and not exists (
      select 1 from public.bookshelf_members m
      where m.bookshelf_id = requested.bookshelf_id
        and m.user_id = reservation.reader_id
        and m.role in ('reader', 'parent')
        and m.status = 'active'
    )
  ) then
    if reservation.mux_segment_count is null then
      update public.story_uploads set mux_asset_id = target_asset_id, mux_status = 'errored'
        where id = target_story_id;
    else
      update public.story_uploads set mux_status = 'errored' where id = target_story_id;
    end if;
    return '{}'::uuid[];
  end if;

  perform 1 from public.stories s where s.id = target_story_id for update;
  select s.created_by, s.media_provider into existing_creator, existing_provider
    from public.stories s where s.id = target_story_id;
  if found then
    if existing_creator is distinct from reservation.reader_id or existing_provider <> 'mux' then
      raise exception 'Mux finalization unavailable' using errcode = '42501';
    end if;
  else
    insert into public.stories (id, created_by, story_type, title, note, book_title, author, prompt, media_paths, media_provider)
      values (target_story_id, reservation.reader_id, coalesce(reservation.mux_story_type, 'personal'),
              reservation.mux_story_title, reservation.mux_story_note, reservation.mux_book_title,
              reservation.mux_author, reservation.mux_prompt, null, 'mux');
  end if;

  for requested_bookshelf_id in
    select requested.bookshelf_id
    from pg_catalog.unnest(reservation.mux_target_bookshelf_ids) with ordinality as requested(bookshelf_id, ordinality)
    order by requested.ordinality
  loop
    insert into public.story_bookshelves (story_id, bookshelf_id)
      values (target_story_id, requested_bookshelf_id)
      on conflict (story_id, bookshelf_id) do nothing;
  end loop;

  if reservation.mux_segment_count is null or reservation.mux_segment_count = 1 then
    insert into public.recordings (story_id, mux_asset_id, mux_playback_id)
      values (target_story_id, record_asset_id, record_playback_id)
      on conflict (story_id) do update
        set mux_asset_id = excluded.mux_asset_id,
            mux_playback_id = excluded.mux_playback_id
        where public.recordings.mux_asset_id is null
           or (public.recordings.mux_asset_id = excluded.mux_asset_id
             and public.recordings.mux_playback_id = excluded.mux_playback_id);
    if not found then
      raise exception 'Mux finalization unavailable' using errcode = '23505';
    end if;
  end if;

  if reservation.mux_segment_count is null then
    update public.story_uploads set mux_asset_id = target_asset_id, mux_status = 'ready'
      where id = target_story_id;
  else
    update public.story_uploads set mux_status = 'ready' where id = target_story_id;
  end if;

  select coalesce(pg_catalog.array_agg(sb.bookshelf_id order by requested.first_position), '{}'::uuid[])
    into linked_bookshelf_ids
  from (
    select requested.bookshelf_id, pg_catalog.min(requested.ordinality) as first_position
    from pg_catalog.unnest(reservation.mux_target_bookshelf_ids) with ordinality as requested(bookshelf_id, ordinality)
    group by requested.bookshelf_id
  ) as requested
  join public.story_bookshelves sb on sb.story_id = target_story_id
    and sb.bookshelf_id = requested.bookshelf_id and sb.removed_at is null;
  return linked_bookshelf_ids;
end;
$$;
revoke all on function public.finalize_mux_story_upload(text, text, text, text, uuid, integer, double precision)
  from public, anon, authenticated;
grant execute on function public.finalize_mux_story_upload(text, text, text, text, uuid, integer, double precision)
  to service_role;

-- Allow active Parents (Owners and Co-Parents) to read profiles of members and Story creators on their Bookshelves.
create or replace function private.can_current_user_read_reader_profile(target_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.bookshelves b
    where private.is_current_user_bookshelf_parent(b.id)
      and (
        b.owner_id = target_user_id
        or exists (
          select 1
          from public.bookshelf_members m
          where m.bookshelf_id = b.id
            and m.user_id = target_user_id
            and m.status = 'active'
        )
        or exists (
          select 1
          from public.story_bookshelves sb
          join public.stories s on s.id = sb.story_id
          where sb.bookshelf_id = b.id
            and sb.removed_at is null
            and s.created_by = target_user_id
            and not exists (select 1 from public.story_deletions d where d.story_id = s.id)
        )
      )
  );
$$;
revoke all on function private.can_current_user_read_reader_profile(uuid) from public, anon;
grant execute on function private.can_current_user_read_reader_profile(uuid) to authenticated;

-- Allow active Parents (Owners and Co-Parents) to manage child photos and child details.
create or replace function private.can_write_child_photo(object_name text)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  caller_id uuid := auth.uid();
  target_bookshelf_id uuid;
  target_child_id uuid;
begin
  if caller_id is null
     or object_name is null
     or object_name !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png)$' then
    return false;
  end if;

  target_bookshelf_id := split_part(object_name, '/', 1)::uuid;
  target_child_id := split_part(object_name, '/', 2)::uuid;

  return exists (
    select 1
    from public.children c
    where c.bookshelf_id = target_bookshelf_id
      and c.id = target_child_id
      and private.is_current_user_bookshelf_parent(target_bookshelf_id)
  );
end;
$$;
revoke all on function private.can_write_child_photo(text) from public, anon;
grant execute on function private.can_write_child_photo(text) to authenticated;

create or replace function private.can_read_child_photo(object_name text)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  caller_id uuid := auth.uid();
  target_bookshelf_id uuid;
  target_child_id uuid;
begin
  if caller_id is null
     or object_name is null
     or object_name !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png)$' then
    return false;
  end if;

  target_bookshelf_id := split_part(object_name, '/', 1)::uuid;
  target_child_id := split_part(object_name, '/', 2)::uuid;

  return exists (
    select 1
    from public.children c
    where c.bookshelf_id = target_bookshelf_id
      and c.id = target_child_id
      and c.photo_path = object_name
      and private.is_current_user_bookshelf_member(target_bookshelf_id)
  );
end;
$$;
revoke all on function private.can_read_child_photo(text) from public, anon;
grant execute on function private.can_read_child_photo(text) to authenticated;

create or replace function public.update_child_bookshelf(
  target_bookshelf_id uuid,
  target_child_name text,
  target_avatar_key text default null
)
returns table (
  bookshelf_id uuid,
  child_id uuid,
  child_name text,
  avatar_key text,
  photo_path text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller_id uuid := auth.uid();
  shelf_owner_id uuid;
  clean_name text;
  updated_child_id uuid;
  updated_photo_path text;
begin
  if caller_id is null then
    raise exception 'Sign in to edit a Child' using errcode = '42501';
  end if;

  if target_bookshelf_id is null then
    raise exception 'Child unavailable' using errcode = '22023';
  end if;

  clean_name := pg_catalog.regexp_replace(
    pg_catalog.btrim(coalesce(target_child_name, '')),
    '[[:space:]]+',
    ' ',
    'g'
  );
  if pg_catalog.char_length(clean_name) < 1 or pg_catalog.char_length(clean_name) > 60 then
    raise exception 'Enter a Child name' using errcode = '22023';
  end if;

  if target_avatar_key is not null
     and target_avatar_key not in ('flower', 'leaf', 'bird', 'book') then
    raise exception 'Choose an available avatar' using errcode = '22023';
  end if;

  select b.owner_id
  into shelf_owner_id
  from public.bookshelves b
  where b.id = target_bookshelf_id
    and private.is_current_user_bookshelf_parent(b.id)
  for update of b;

  if not found then
    raise exception 'Child unavailable' using errcode = '42501';
  end if;

  update public.bookshelves b
  set child_name = clean_name
  where b.id = target_bookshelf_id;

  update public.children c
  set name = clean_name,
      avatar_key = target_avatar_key
  where c.bookshelf_id = target_bookshelf_id
  returning c.id, c.photo_path into updated_child_id, updated_photo_path;

  if updated_child_id is null then
    insert into public.children (owner_id, bookshelf_id, name, avatar_key)
    values (shelf_owner_id, target_bookshelf_id, clean_name, target_avatar_key)
    returning id, photo_path into updated_child_id, updated_photo_path;
  end if;

  return query
  select target_bookshelf_id, updated_child_id, clean_name, target_avatar_key, updated_photo_path;
end;
$$;
revoke all on function public.update_child_bookshelf(uuid, text, text) from public, anon;
grant execute on function public.update_child_bookshelf(uuid, text, text) to authenticated;

create or replace function public.set_child_profile_photo(
  target_bookshelf_id uuid,
  target_photo_path text default null
)
returns table (
  bookshelf_id uuid,
  child_id uuid,
  photo_path text,
  previous_photo_path text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller_id uuid := auth.uid();
  v_child public.children%rowtype;
  v_prev_photo text;
begin
  if caller_id is null then
    raise exception 'Sign in to update a Child photo' using errcode = '42501';
  end if;

  if target_bookshelf_id is null then
    raise exception 'Child unavailable' using errcode = '22023';
  end if;

  select c.*
  into v_child
  from public.children c
  where c.bookshelf_id = target_bookshelf_id
    and private.is_current_user_bookshelf_parent(target_bookshelf_id)
  for update of c;

  if not found then
    raise exception 'Child unavailable' using errcode = '42501';
  end if;

  if target_photo_path is not null then
    if target_photo_path !~ ('^' || target_bookshelf_id::text || '/' || v_child.id::text || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png)$') then
      raise exception 'Invalid Child photo path' using errcode = '22023';
    end if;

    if not exists (
      select 1
      from storage.objects o
      where o.bucket_id = 'child-photos'
        and o.name = target_photo_path
    ) then
      raise exception 'Upload the photo before saving' using errcode = '22023';
    end if;
  end if;

  v_prev_photo := v_child.photo_path;

  update public.children c
  set photo_path = target_photo_path
  where c.id = v_child.id;

  return query
  select target_bookshelf_id, v_child.id, target_photo_path, v_prev_photo;
end;
$$;
revoke all on function public.set_child_profile_photo(uuid, text) from public, anon;
grant execute on function public.set_child_profile_photo(uuid, text) to authenticated;

create or replace function public.share_stories_with_owned_bookshelf(
  target_source_bookshelf_id uuid,
  target_bookshelf_id uuid,
  target_story_ids uuid[]
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller_id uuid := auth.uid();
  linked_count integer := 0;
  requested_count integer;
  distinct_count integer;
begin
  if caller_id is null
     or target_source_bookshelf_id = target_bookshelf_id
     or not private.is_current_user_bookshelf_parent(target_source_bookshelf_id)
     or not private.is_current_user_bookshelf_parent(target_bookshelf_id) then
    raise exception 'These Stories are not available to add' using errcode = '42501';
  end if;

  if target_story_ids is null then
    raise exception 'Choose Stories to add' using errcode = '22023';
  end if;
  requested_count := cardinality(target_story_ids);
  if requested_count > 100 then
    raise exception 'Choose fewer Stories to add' using errcode = '22023';
  end if;
  if requested_count = 0 then return 0; end if;

  select count(distinct item.story_id)::integer into distinct_count
  from unnest(target_story_ids) as item(story_id);
  if distinct_count <> requested_count or exists (
    select 1 from unnest(target_story_ids) as item(story_id) where item.story_id is null
  ) then
    raise exception 'These Stories are not available to add' using errcode = '22023';
  end if;

  perform s.id from public.stories s
  where s.id = any(target_story_ids)
  order by s.id
  for update;

  if (
    select count(*) from public.stories s
    join public.story_bookshelves sb on sb.story_id = s.id
      and sb.bookshelf_id = target_source_bookshelf_id and sb.removed_at is null
    where s.id = any(target_story_ids)
      and not exists (select 1 from public.story_deletions d where d.story_id = s.id)
  ) <> requested_count then
    raise exception 'These Stories are not available to add' using errcode = '42501';
  end if;

  insert into public.story_bookshelves (story_id, bookshelf_id)
  select requested.story_id, target_bookshelf_id
  from unnest(target_story_ids) as requested(story_id)
  on conflict (story_id, bookshelf_id) do nothing;
  get diagnostics linked_count = row_count;
  return linked_count;
end;
$$;
revoke all on function public.share_stories_with_owned_bookshelf(uuid, uuid, uuid[]) from public, anon;
grant execute on function public.share_stories_with_owned_bookshelf(uuid, uuid, uuid[]) to authenticated;

create or replace function public.list_my_removed_bookshelf_stories()
returns table (
  story_id pg_catalog.uuid,
  bookshelf_id pg_catalog.uuid,
  bookshelf_name pg_catalog.text,
  title pg_catalog.text,
  removed_at pg_catalog.timestamptz,
  restore_until pg_catalog.timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    s.id,
    b.id,
    coalesce(nullif(pg_catalog.btrim(c.name), ''), nullif(pg_catalog.btrim(b.child_name), ''), 'Bookshelf')::pg_catalog.text,
    coalesce(
      nullif(pg_catalog.btrim(pg_catalog.left(
        pg_catalog.btrim(pg_catalog.regexp_replace(s.title, '[[:cntrl:][:space:]]+', ' ', 'g')), 60
      )), ''),
      case when s.story_type = 'personal' then
        nullif(pg_catalog.btrim(pg_catalog.left(
          pg_catalog.btrim(pg_catalog.regexp_replace(s.prompt, '[[:cntrl:][:space:]]+', ' ', 'g')), 60
        )), '')
      else
        nullif(pg_catalog.btrim(pg_catalog.left(
          pg_catalog.btrim(pg_catalog.regexp_replace(s.book_title, '[[:cntrl:][:space:]]+', ' ', 'g')), 60
        )), '')
      end,
      'Untitled Story'
    )::pg_catalog.text,
    sb.removed_at,
    sb.removed_at + pg_catalog.interval '720 hours'
  from public.story_bookshelves sb
  join public.bookshelves b on b.id = sb.bookshelf_id
  join public.stories s on s.id = sb.story_id
  left join public.children c on c.bookshelf_id = b.id
  left join public.story_deletions d on d.story_id = s.id
  where auth.uid() is not null
    and private.is_current_user_bookshelf_parent(b.id)
    and sb.removed_at is not null
    and sb.removed_at + pg_catalog.interval '720 hours' > pg_catalog.now()
    and (
      d.id is null
      or (
        d.reason = 'last_link_removed'
        and d.status in ('pending', 'failed')
        and d.claimed_at is null
        and (d.lease_until is null or d.lease_until <= pg_catalog.now())
        and d.requested_at + pg_catalog.interval '720 hours' > pg_catalog.now()
      )
    )
  order by sb.removed_at desc, s.id, b.id;
$$;
revoke all on function public.list_my_removed_bookshelf_stories() from public, anon, service_role;
grant execute on function public.list_my_removed_bookshelf_stories() to authenticated;

create or replace function public.list_owned_bookshelf_reader_counts()
returns table (bookshelf_id uuid, active_reader_count integer)
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller uuid := auth.uid();
begin
  if caller is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;

  return query
    select
      b.id as bookshelf_id,
      pg_catalog.count(distinct m.user_id)::integer as active_reader_count
    from public.bookshelves b
    left join public.bookshelf_members m
      on m.bookshelf_id = b.id
     and m.role = 'reader'
     and m.status = 'active'
     and m.user_id <> b.owner_id
    where private.is_current_user_bookshelf_parent(b.id)
    group by b.id
    order by b.id;
end;
$$;
revoke all on function public.list_owned_bookshelf_reader_counts()
  from public, anon, authenticated;
grant execute on function public.list_owned_bookshelf_reader_counts()
  to authenticated;

-- ---------------------------------------------------------------------------
-- 4. Reader & Co-Parent list, invitation, resend, cancel, accept, and remove RPCs
-- ---------------------------------------------------------------------------

drop function if exists public.list_bookshelf_readers(uuid);
create function public.list_bookshelf_readers(target_bookshelf_id uuid)
returns table (
  id text,
  reader_id uuid,
  email text,
  display_name text,
  status text,
  expires_at timestamptz,
  bookshelf_ids uuid[],
  story_count bigint,
  role text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  caller_id uuid := auth.uid();
  shelf_owner_id uuid;
begin
  if caller_id is null then
    raise exception 'Readers unavailable' using errcode = '42501';
  end if;

  select b.owner_id into shelf_owner_id
  from public.bookshelves b
  where b.id = target_bookshelf_id
    and private.is_current_user_bookshelf_parent(b.id);
  if not found then
    raise exception 'Readers unavailable' using errcode = '42501';
  end if;

  return query
  select
    case when m.role = 'parent' then 'parent:' || m.user_id::text else 'reader:' || m.user_id::text end,
    m.user_id,
    u.email::text,
    p.display_name,
    m.status,
    null::timestamptz,
    array[target_bookshelf_id],
    (select count(*) from public.story_bookshelves sb
      join public.stories s on s.id = sb.story_id
      where sb.bookshelf_id = target_bookshelf_id and sb.removed_at is null
        and s.created_by = m.user_id
        and not exists (select 1 from public.story_deletions d where d.story_id = s.id)),
    m.role
  from public.bookshelf_members m
  join auth.users u on u.id = m.user_id
  left join public.profiles p on p.user_id = m.user_id
  where m.bookshelf_id = target_bookshelf_id
    and m.user_id <> caller_id
    and (
      (m.role = 'reader' and m.status in ('active', 'removed', 'declined', 'expired'))
      or (m.role = 'parent' and m.status = 'active')
    )

  union all

  select
    i.id::text,
    null::uuid,
    coalesce(i.email, ''),
    i.display_name,
    case
      when i.staged_token_hash is not null and i.staged_expires_at > now() then 'pending'
      when i.status = 'pending' and i.expires_at <= now() then 'expired'
      when ib.status = 'removed' then 'removed'
      else i.status
    end,
    coalesce(i.staged_expires_at, i.expires_at),
    array[target_bookshelf_id],
    0::bigint,
    i.invited_role
  from public.reader_invitations i
  join public.reader_invitation_bookshelves ib on ib.invitation_id = i.id
  where ib.bookshelf_id = target_bookshelf_id
    and ib.status <> 'active'
    and i.status <> 'accepted'
    and i.status <> 'cancelled'
    -- Co-Parents see Reader invitations; Owners see both Reader and Co-Parent invitations.
    and (shelf_owner_id = caller_id or i.invited_role = 'reader')
  order by 5, 3;
end;
$$;
revoke all on function public.list_bookshelf_readers(uuid) from public, anon;
grant execute on function public.list_bookshelf_readers(uuid) to authenticated;

drop function if exists public.create_reader_invitation(uuid, text, text, uuid[], text, text);
create function public.create_reader_invitation(
  caller_id uuid,
  target_email text,
  target_display_name text,
  target_bookshelf_ids uuid[],
  target_token_hash text,
  target_recipient_key_hmac text,
  target_invited_role text default 'reader'
)
returns table (invitation_id uuid, expires_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_id uuid;
  expiry timestamptz;
  rate_now timestamptz;
  requested_count integer;
  hourly_count bigint;
  daily_count bigint;
  recipient_hourly_count bigint;
  recipient_daily_count bigint;
  v_recipient_key_hmac text;
  v_invited_role text := coalesce(target_invited_role, 'reader');
  default_hourly_invitation_limit constant integer := 10;
  default_daily_invitation_limit constant integer := 30;
  default_recipient_hourly_limit constant integer := 2;
  default_recipient_daily_limit constant integer := 3;
  default_bookshelf_daily_limit constant integer := 10;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' then
    raise exception 'Invitation unavailable' using errcode = '42501';
  end if;
  if caller_id is null or target_email is null or target_email <> lower(btrim(target_email))
     or char_length(target_email) < 3 or char_length(target_email) > 320
     or target_token_hash is null or target_token_hash !~ '^[0-9a-f]{64}$'
     or target_recipient_key_hmac is null or target_recipient_key_hmac !~ '^[0-9a-f]{64}$'
     or v_invited_role not in ('reader', 'parent')
     or target_bookshelf_ids is null or cardinality(target_bookshelf_ids) < 1
     or cardinality(target_bookshelf_ids) > 20 then
    raise exception 'Invitation details unavailable' using errcode = '22023';
  end if;

  select count(distinct x.id) into requested_count
  from unnest(target_bookshelf_ids) as x(id);
  if requested_count <> cardinality(target_bookshelf_ids)
     or exists (select 1 from unnest(target_bookshelf_ids) as x(id) where x.id is null) then
    raise exception 'Invitation details unavailable' using errcode = '42501';
  end if;

  if v_invited_role = 'parent' then
    -- Only the Bookshelf owner can invite a Co-Parent.
    if (select count(distinct b.id)
        from public.bookshelves b
        where b.id = any(target_bookshelf_ids)
          and b.owner_id = caller_id
          and private.is_user_bookshelf_parent(caller_id, b.id)) <> requested_count then
      raise exception 'Invitation details unavailable' using errcode = '42501';
    end if;
  else
    -- Owners and active Co-Parents can invite Readers.
    if (select count(distinct b.id)
        from public.bookshelves b
        where b.id = any(target_bookshelf_ids)
          and private.is_user_bookshelf_parent(caller_id, b.id)) <> requested_count then
      raise exception 'Invitation details unavailable' using errcode = '42501';
    end if;
  end if;

  v_recipient_key_hmac := target_recipient_key_hmac;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(caller_id::text, 0));
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'reader-invitation-recipient-hmac:' || v_recipient_key_hmac, 0));
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('reader-invitation-create-limits', 0));
  rate_now := clock_timestamp();
  expiry := rate_now + interval '7 days';

  update public.reader_invitations i
  set status = 'expired'
  where i.created_by = caller_id and i.email = target_email
    and i.status = 'pending' and i.expires_at <= rate_now;

  if v_invited_role = 'parent' then
    if exists (
      select 1 from public.bookshelves b
      join public.bookshelf_members m on m.bookshelf_id = b.id
      join auth.users u on u.id = m.user_id
      where b.id = any(target_bookshelf_ids)
        and lower(u.email) = target_email
        and m.role = 'parent' and m.status = 'active'
    ) then
      raise exception 'This email already has Co-Parent access to a selected Bookshelf' using errcode = '23505';
    end if;
  else
    if exists (
      select 1 from public.bookshelves b
      join public.bookshelf_members m on m.bookshelf_id = b.id
      join auth.users u on u.id = m.user_id
      where b.id = any(target_bookshelf_ids)
        and lower(u.email) = target_email
        and m.role in ('reader', 'parent') and m.status = 'active'
    ) then
      raise exception 'This email already has Reader access to a selected Bookshelf' using errcode = '23505';
    end if;
  end if;

  if exists (
    select 1 from public.reader_invitations i
    where i.created_by = caller_id and i.email = target_email and i.status = 'pending'
      and i.expires_at > rate_now
  ) then
    raise exception 'A pending invitation already exists for this email. Resend it or wait for it to expire before creating another.' using errcode = '23505';
  end if;

  select count(*) into hourly_count from public.reader_invitation_send_events e
  where e.created_by = caller_id and e.created_at >= rate_now - interval '1 hour';
  if hourly_count >= default_hourly_invitation_limit then
    raise exception 'reader invitation rate limit: hourly' using errcode = 'RL429';
  end if;
  select count(*) into daily_count from public.reader_invitation_send_events e
  where e.created_by = caller_id and e.created_at >= rate_now - interval '24 hours';
  if daily_count >= default_daily_invitation_limit then
    raise exception 'reader invitation rate limit: daily' using errcode = 'RL429';
  end if;
  select count(*) into recipient_hourly_count from public.reader_invitation_send_events e
  where e.recipient_key_hmac = v_recipient_key_hmac
    and e.created_at >= rate_now - interval '1 hour';
  if recipient_hourly_count >= default_recipient_hourly_limit then
    raise exception 'reader invitation rate limit: recipient_hourly' using errcode = 'RL429';
  end if;
  select count(*) into recipient_daily_count from public.reader_invitation_send_events e
  where e.recipient_key_hmac = v_recipient_key_hmac
    and e.created_at >= rate_now - interval '24 hours';
  if recipient_daily_count >= default_recipient_daily_limit then
    raise exception 'reader invitation rate limit: recipient_daily' using errcode = 'RL429';
  end if;
  if exists (
    select 1 from unnest(target_bookshelf_ids) as requested(id)
    where (
      select count(*)
      from public.reader_invitation_send_events e
      where e.kind = 'create' and e.bookshelf_ids @> array[requested.id]
        and e.created_at >= rate_now - interval '24 hours'
    ) >= default_bookshelf_daily_limit
  ) then
    raise exception 'reader invitation rate limit: bookshelf' using errcode = 'RL429';
  end if;

  insert into public.reader_invitations as i
    (created_by, email, display_name, token_hash, expires_at, recipient_key_hmac, invited_role)
  values (caller_id, target_email, nullif(btrim(target_display_name), ''), target_token_hash, expiry,
    v_recipient_key_hmac, v_invited_role)
  returning i.id into new_id;
  insert into public.reader_invitation_bookshelves (invitation_id, bookshelf_id)
  select new_id, x.id from unnest(target_bookshelf_ids) as x(id);
  insert into public.reader_invitation_send_events
    (invitation_id, created_by, recipient_key_hmac, bookshelf_ids, kind, created_at)
  values (new_id, caller_id, v_recipient_key_hmac, target_bookshelf_ids, 'create', rate_now);
  return query select new_id, expiry;
end;
$$;
revoke all on function public.create_reader_invitation(uuid, text, text, uuid[], text, text, text) from public, anon, authenticated;
grant execute on function public.create_reader_invitation(uuid, text, text, uuid[], text, text, text) to service_role;

drop function if exists public.create_reader_link_invitation(uuid, uuid, text, text, text);
create function public.create_reader_link_invitation(
  caller_id uuid,
  target_bookshelf_id uuid,
  target_display_name text,
  target_token_hash text,
  target_recipient_key_hmac text,
  target_invited_role text default 'reader'
)
returns table (invitation_id uuid, expires_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_id uuid;
  expiry timestamptz;
  rate_now timestamptz;
  clean_display_name text;
  v_invited_role text := coalesce(target_invited_role, 'reader');
  hourly_count bigint;
  daily_count bigint;
  bookshelf_daily_count bigint;
  pending_link_count bigint;
  default_hourly_invitation_limit constant integer := 10;
  default_daily_invitation_limit constant integer := 30;
  default_bookshelf_daily_limit constant integer := 10;
  default_pending_links_per_bookshelf constant integer := 20;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' then
    raise exception 'Invitation unavailable' using errcode = '42501';
  end if;

  clean_display_name := nullif(pg_catalog.btrim(coalesce(target_display_name, '')), '');

  if caller_id is null
     or target_bookshelf_id is null
     or target_token_hash is null or target_token_hash !~ '^[0-9a-f]{64}$'
     or target_recipient_key_hmac is null or target_recipient_key_hmac !~ '^[0-9a-f]{64}$'
     or v_invited_role not in ('reader', 'parent')
     or (clean_display_name is not null and pg_catalog.char_length(clean_display_name) > 80) then
    raise exception 'Invitation details unavailable' using errcode = '22023';
  end if;

  if v_invited_role = 'parent' then
    if not exists (
      select 1 from public.bookshelves b
      where b.id = target_bookshelf_id
        and b.owner_id = caller_id
        and private.is_user_bookshelf_parent(caller_id, b.id)
    ) then
      raise exception 'Invitation details unavailable' using errcode = '42501';
    end if;
  else
    if not private.is_user_bookshelf_parent(caller_id, target_bookshelf_id) then
      raise exception 'Invitation details unavailable' using errcode = '42501';
    end if;
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(caller_id::text, 0));
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('reader-invitation-create-limits', 0));

  rate_now := clock_timestamp();
  expiry := rate_now + interval '7 days';

  update public.reader_invitations i
  set status = 'expired'
  where i.created_by = caller_id
    and i.delivery_mode = 'link'
    and i.status = 'pending'
    and i.expires_at <= rate_now;

  select count(*) into hourly_count
  from public.reader_invitation_send_events e
  where e.created_by = caller_id and e.created_at >= rate_now - interval '1 hour';
  if hourly_count >= default_hourly_invitation_limit then
    raise exception 'reader invitation rate limit: hourly' using errcode = 'RL429';
  end if;

  select count(*) into daily_count
  from public.reader_invitation_send_events e
  where e.created_by = caller_id and e.created_at >= rate_now - interval '24 hours';
  if daily_count >= default_daily_invitation_limit then
    raise exception 'reader invitation rate limit: daily' using errcode = 'RL429';
  end if;

  select count(*) into bookshelf_daily_count
  from public.reader_invitation_send_events e
  where e.kind = 'create'
    and e.bookshelf_ids @> array[target_bookshelf_id]
    and e.created_at >= rate_now - interval '24 hours';
  if bookshelf_daily_count >= default_bookshelf_daily_limit then
    raise exception 'reader invitation rate limit: bookshelf' using errcode = 'RL429';
  end if;

  select count(*) into pending_link_count
  from public.reader_invitations i
  join public.reader_invitation_bookshelves ib on ib.invitation_id = i.id
  where ib.bookshelf_id = target_bookshelf_id
    and i.created_by = caller_id
    and i.delivery_mode = 'link'
    and i.status = 'pending'
    and i.expires_at > rate_now;
  if pending_link_count >= default_pending_links_per_bookshelf then
    raise exception 'reader invitation rate limit: bookshelf' using errcode = 'RL429';
  end if;

  insert into public.reader_invitations as i
    (created_by, email, display_name, token_hash, expires_at, recipient_key_hmac, delivery_mode, invited_role)
  values
    (caller_id, null, clean_display_name, target_token_hash, expiry, target_recipient_key_hmac, 'link', v_invited_role)
  returning i.id into new_id;

  insert into public.reader_invitation_bookshelves (invitation_id, bookshelf_id)
  values (new_id, target_bookshelf_id);

  insert into public.reader_invitation_send_events
    (invitation_id, created_by, recipient_key_hmac, bookshelf_ids, kind, created_at)
  values
    (new_id, caller_id, target_recipient_key_hmac, array[target_bookshelf_id], 'create', rate_now);

  return query select new_id, expiry;
end;
$$;
revoke all on function public.create_reader_link_invitation(uuid, uuid, text, text, text, text) from public, anon, authenticated;
grant execute on function public.create_reader_link_invitation(uuid, uuid, text, text, text, text) to service_role;

create or replace function public.stage_reader_invitation_resend(
  caller_id uuid,
  target_invitation_id uuid,
  target_token_hash text,
  target_token_ciphertext text
)
returns table (
  email text,
  display_name text,
  staged_token_hash text,
  staged_token_ciphertext text,
  staged_expires_at timestamptz,
  reused boolean,
  staged_created_at timestamptz,
  staged_send_count integer
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  invite public.reader_invitations%rowtype;
  v_recipient_key_hmac text;
  v_delivery_mode text;
  rate_now timestamptz;
  next_send_count integer;
  batch_count bigint;
  hourly_count bigint;
  daily_count bigint;
  recipient_hourly_count bigint;
  recipient_daily_count bigint;
  default_staged_sends_per_batch constant integer := 3;
  default_new_batches_per_24_hours constant integer := 5;
  default_parent_hourly_limit constant integer := 10;
  default_parent_daily_limit constant integer := 30;
  default_recipient_hourly_limit constant integer := 2;
  default_recipient_daily_limit constant integer := 3;
  default_send_cooldown constant interval := interval '60 seconds';
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' then
    raise exception 'Invitation unavailable' using errcode = '42501';
  end if;
  if not private.can_user_manage_invitation(caller_id, target_invitation_id) then
    raise exception 'Invitation unavailable' using errcode = '42501';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(caller_id::text, 0));
  select i.recipient_key_hmac, i.delivery_mode
    into v_recipient_key_hmac, v_delivery_mode
  from public.reader_invitations i
  where i.id = target_invitation_id;
  if not found then raise exception 'Invitation unavailable' using errcode = '42501'; end if;
  if v_delivery_mode <> 'email' or v_recipient_key_hmac is null then
    raise exception 'Invitation cannot be resent' using errcode = '22023';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'reader-invitation-recipient-hmac:' || v_recipient_key_hmac, 0));

  perform public.clear_expired_reader_invitation_resend(target_invitation_id);
  select i.* into invite from public.reader_invitations i
  where i.id = target_invitation_id
    and i.delivery_mode = 'email'
    and i.status in ('pending', 'expired', 'declined')
    and private.can_user_manage_invitation(caller_id, i.id)
  for update;
  if not found then raise exception 'Invitation unavailable' using errcode = '42501'; end if;
  if invite.recipient_key_hmac is null then
    raise exception 'Invitation cannot be resent' using errcode = '22023';
  end if;

  rate_now := clock_timestamp();
  if (invite.last_stage_at is not null and invite.last_stage_at > rate_now - default_send_cooldown)
     or exists (
       select 1 from public.reader_invitation_send_events e
       where e.invitation_id = invite.id and e.created_at > rate_now - default_send_cooldown
     ) then
    raise exception 'reader invitation rate limit: cooldown' using errcode = 'RL429';
  end if;

  select count(*) into hourly_count from public.reader_invitation_send_events e
  where e.created_by = caller_id and e.created_at >= rate_now - interval '1 hour';
  if hourly_count >= default_parent_hourly_limit then
    raise exception 'reader invitation rate limit: hourly' using errcode = 'RL429';
  end if;
  select count(*) into daily_count from public.reader_invitation_send_events e
  where e.created_by = caller_id and e.created_at >= rate_now - interval '24 hours';
  if daily_count >= default_parent_daily_limit then
    raise exception 'reader invitation rate limit: daily' using errcode = 'RL429';
  end if;
  select count(*) into recipient_hourly_count from public.reader_invitation_send_events e
  where e.recipient_key_hmac = invite.recipient_key_hmac
    and e.created_at >= rate_now - interval '1 hour';
  if recipient_hourly_count >= default_recipient_hourly_limit then
    raise exception 'reader invitation rate limit: recipient_hourly' using errcode = 'RL429';
  end if;
  select count(*) into recipient_daily_count from public.reader_invitation_send_events e
  where e.recipient_key_hmac = invite.recipient_key_hmac
    and e.created_at >= rate_now - interval '24 hours';
  if recipient_daily_count >= default_recipient_daily_limit then
    raise exception 'reader invitation rate limit: recipient_daily' using errcode = 'RL429';
  end if;

  if invite.staged_token_hash is not null and invite.staged_expires_at > rate_now
     and coalesce(invite.staged_send_count, 1) < default_staged_sends_per_batch then
    next_send_count := coalesce(invite.staged_send_count, 1) + 1;
    update public.reader_invitations i
    set staged_send_count = next_send_count, last_stage_at = rate_now
    where i.id = invite.id;
    insert into public.reader_invitation_send_events
      (invitation_id, created_by, recipient_key_hmac, kind, created_at)
    values (invite.id, caller_id, invite.recipient_key_hmac, 'retry', rate_now);
    return query select invite.email, invite.display_name, invite.staged_token_hash,
      invite.staged_token_ciphertext, invite.staged_expires_at, true,
      invite.staged_created_at, next_send_count;
    return;
  end if;

  if target_token_hash is null or target_token_hash !~ '^[0-9a-f]{64}$'
     or target_token_ciphertext is null
     or target_token_hash is not distinct from invite.staged_token_hash then
    raise exception 'Invitation unavailable' using errcode = '22023';
  end if;
  if invite.last_stage_at is not null and invite.last_stage_at > rate_now - default_send_cooldown then
    raise exception 'reader invitation rate limit: cooldown' using errcode = 'RL429';
  end if;
  select count(*) into batch_count from public.reader_invitation_send_events e
  where e.invitation_id = invite.id and e.kind = 'new_batch'
    and e.created_at >= rate_now - interval '24 hours';
  if batch_count >= default_new_batches_per_24_hours then
    raise exception 'reader invitation rate limit: resend' using errcode = 'RL429';
  end if;

  update public.reader_invitations i set staged_token_hash = target_token_hash,
    staged_token_ciphertext = target_token_ciphertext, staged_expires_at = rate_now + interval '7 days',
    staged_created_at = rate_now, last_stage_at = rate_now,
    staged_previous_status = coalesce(invite.staged_previous_status, invite.status),
    staged_send_count = 1, status = 'pending'
  where i.id = invite.id;
  update public.reader_invitation_bookshelves ib set status = 'pending'
  where ib.invitation_id = invite.id and ib.status = 'declined';
  insert into public.reader_invitation_send_events
    (invitation_id, created_by, recipient_key_hmac, kind, created_at)
  values (invite.id, caller_id, invite.recipient_key_hmac, 'new_batch', rate_now);
  return query select invite.email, invite.display_name, target_token_hash,
    target_token_ciphertext, rate_now + interval '7 days', false, rate_now, 1;
end;
$$;
revoke all on function public.stage_reader_invitation_resend(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.stage_reader_invitation_resend(uuid, uuid, text, text) to service_role;

create or replace function public.finalize_reader_invitation_resend(
  caller_id uuid,
  target_invitation_id uuid,
  target_token_hash text
)
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare invite public.reader_invitations%rowtype;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' then
    raise exception 'Invitation unavailable' using errcode = '42501';
  end if;
  if not private.can_user_manage_invitation(caller_id, target_invitation_id) then
    raise exception 'Invitation unavailable' using errcode = '42501';
  end if;
  if public.clear_expired_reader_invitation_resend(target_invitation_id) then return null; end if;
  select i.* into invite from public.reader_invitations i
  where i.id = target_invitation_id
    and private.can_user_manage_invitation(caller_id, i.id)
  for update;
  if not found then raise exception 'Invitation unavailable' using errcode = '42501'; end if;
  if invite.status in ('cancelled', 'declined') then
    raise exception 'Invitation unavailable' using errcode = '42501';
  end if;
  if invite.status = 'accepted' then
    if target_token_hash is distinct from invite.staged_token_hash then
      raise exception 'Invitation unavailable' using errcode = '42501';
    end if;
    update public.reader_invitations i set token_hash = i.staged_token_hash,
      expires_at = greatest(i.expires_at, coalesce(i.staged_expires_at, i.expires_at)),
      staged_token_hash = null, staged_token_ciphertext = null, staged_expires_at = null,
      staged_created_at = null, staged_previous_status = null, staged_send_count = null
    where i.id = invite.id;
    return greatest(invite.expires_at, coalesce(invite.staged_expires_at, invite.expires_at));
  end if;
  if invite.status = 'pending' and invite.token_hash = target_token_hash then
    return invite.expires_at;
  end if;
  if invite.staged_token_hash is null or invite.staged_token_hash <> target_token_hash or invite.staged_expires_at <= now() then
    raise exception 'Invitation unavailable' using errcode = '42501';
  end if;
  update public.reader_invitations i set status = 'pending', token_hash = i.staged_token_hash,
    expires_at = i.staged_expires_at, staged_token_hash = null, staged_token_ciphertext = null,
    staged_expires_at = null, staged_created_at = null, staged_previous_status = null,
    staged_send_count = null, cancelled_at = null where i.id = invite.id;
  update public.reader_invitation_bookshelves ib
  set status = 'pending', reader_id = null
  where ib.invitation_id = target_invitation_id and ib.status <> 'active';
  return invite.staged_expires_at;
end;
$$;
revoke all on function public.finalize_reader_invitation_resend(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.finalize_reader_invitation_resend(uuid, uuid, text) to service_role;

create or replace function public.discard_staged_reader_invitation_resend(
  caller_id uuid,
  target_invitation_id uuid,
  target_token_hash text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' then
    raise exception 'Invitation unavailable' using errcode = '42501';
  end if;
  if not private.can_user_manage_invitation(caller_id, target_invitation_id) then
    raise exception 'Invitation unavailable' using errcode = '42501';
  end if;
  if public.clear_expired_reader_invitation_resend(target_invitation_id) then return; end if;
  update public.reader_invitations i set status = coalesce(i.staged_previous_status, 'pending'),
    staged_token_hash = null, staged_token_ciphertext = null, staged_expires_at = null,
    staged_created_at = null, staged_previous_status = null, staged_send_count = null
  where i.id = target_invitation_id and i.staged_token_hash = target_token_hash
    and i.status <> 'accepted' and i.staged_send_count = 1
    and private.can_user_manage_invitation(caller_id, i.id);
  if not found then raise exception 'Invitation unavailable' using errcode = '42501'; end if;
  delete from public.reader_invitation_send_events e
  where e.id = (
    select newest.id from public.reader_invitation_send_events newest
    where newest.invitation_id = target_invitation_id and newest.kind = 'new_batch'
      and newest.created_at >= clock_timestamp() - interval '15 minutes'
    order by newest.created_at desc, newest.id desc
    limit 1
  );
  update public.reader_invitation_bookshelves ib set status = 'declined'
  where ib.invitation_id = target_invitation_id
    and (select i.status from public.reader_invitations i where i.id = target_invitation_id) = 'declined';
end;
$$;
revoke all on function public.discard_staged_reader_invitation_resend(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.discard_staged_reader_invitation_resend(uuid, uuid, text) to service_role;

create or replace function public.release_reader_invitation_send(
  caller_id uuid,
  target_invitation_id uuid,
  target_token_hash text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  invite public.reader_invitations%rowtype;
  deleted_event_id bigint;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' then
    raise exception 'Invitation unavailable' using errcode = '42501';
  end if;
  if not private.can_user_manage_invitation(caller_id, target_invitation_id) then
    raise exception 'Invitation unavailable' using errcode = '42501';
  end if;
  if public.clear_expired_reader_invitation_resend(target_invitation_id) then return false; end if;
  select i.* into invite from public.reader_invitations i
  where i.id = target_invitation_id
    and i.status <> 'accepted'
    and private.can_user_manage_invitation(caller_id, i.id)
  for update;
  if not found then return false; end if;
  if invite.staged_token_hash is distinct from target_token_hash
     or coalesce(invite.staged_send_count, 1) <= 1 then
    return false;
  end if;
  delete from public.reader_invitation_send_events e
  where e.id = (
    select newest.id from public.reader_invitation_send_events newest
    where newest.invitation_id = invite.id and newest.kind = 'retry'
      and newest.created_at >= clock_timestamp() - interval '15 minutes'
    order by newest.created_at desc, newest.id desc
    limit 1
  )
  returning e.id into deleted_event_id;
  if deleted_event_id is null then return false; end if;
  update public.reader_invitations i
  set staged_send_count = coalesce(i.staged_send_count, 1) - 1
  where i.id = invite.id and i.staged_token_hash = target_token_hash
    and coalesce(i.staged_send_count, 1) > 1;
  return found;
end;
$$;
revoke all on function public.release_reader_invitation_send(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.release_reader_invitation_send(uuid, uuid, text) to service_role;

create or replace function public.cancel_reader_invitation(caller_id uuid, target_invitation_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare stage_was_cleared boolean;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' then
    raise exception 'Invitation unavailable' using errcode = '42501';
  end if;
  if not private.can_user_manage_invitation(caller_id, target_invitation_id) then
    raise exception 'Invitation unavailable' using errcode = '42501';
  end if;
  stage_was_cleared := public.clear_expired_reader_invitation_resend(target_invitation_id);
  update public.reader_invitations i
  set status = 'cancelled', cancelled_at = now(), staged_token_hash = null,
    staged_token_ciphertext = null, staged_expires_at = null, staged_created_at = null, staged_previous_status = null,
    staged_send_count = null
  where i.id = target_invitation_id
    and i.status = 'pending'
    and private.can_user_manage_invitation(caller_id, i.id);
  if not found then
    if stage_was_cleared then return false; end if;
    raise exception 'Invitation unavailable' using errcode = '42501';
  end if;
  update public.reader_invitation_bookshelves ib
  set status = 'cancelled'
  where ib.invitation_id = target_invitation_id and ib.status = 'pending';
  return true;
end;
$$;
revoke all on function public.cancel_reader_invitation(uuid, uuid) from public, anon, authenticated;
grant execute on function public.cancel_reader_invitation(uuid, uuid) to service_role;

-- Owners can remove active Readers OR active Co-Parents (never themselves or the Owner).
-- Co-Parents can remove active Readers ONLY (never the Owner or another Co-Parent).
create or replace function public.remove_bookshelf_reader(
  caller_id uuid,
  target_bookshelf_id uuid,
  target_reader_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  shelf_owner_id uuid;
  caller_is_owner boolean := false;
  invitation_id uuid;
  stage_was_cleared boolean := false;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' then
    raise exception 'Reader unavailable' using errcode = '42501';
  end if;
  if caller_id is null or target_reader_id is null or caller_id = target_reader_id then
    raise exception 'Reader unavailable' using errcode = '42501';
  end if;

  select b.owner_id into shelf_owner_id
  from public.bookshelves b
  where b.id = target_bookshelf_id
    and private.is_user_bookshelf_parent(caller_id, b.id);
  if not found or target_reader_id = shelf_owner_id then
    raise exception 'Reader unavailable' using errcode = '42501';
  end if;

  caller_is_owner := (shelf_owner_id = caller_id);

  for invitation_id in
    select distinct ib.invitation_id
    from public.reader_invitation_bookshelves ib
    where ib.bookshelf_id = target_bookshelf_id and ib.reader_id = target_reader_id
  loop
    if public.clear_expired_reader_invitation_resend(invitation_id) then
      stage_was_cleared := true;
    end if;
  end loop;

  update public.bookshelf_members m
  set status = 'removed'
  where m.bookshelf_id = target_bookshelf_id
    and m.user_id = target_reader_id
    and m.status = 'active'
    and (
      m.role = 'reader'
      or (caller_is_owner and m.role = 'parent')
    );
  if not found then
    if stage_was_cleared then return false; end if;
    raise exception 'Reader unavailable' using errcode = '42501';
  end if;

  update public.reader_invitation_bookshelves ib
  set status = 'removed'
  where ib.bookshelf_id = target_bookshelf_id
    and ib.reader_id = target_reader_id and ib.status = 'active';
  return true;
end;
$$;
revoke all on function public.remove_bookshelf_reader(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.remove_bookshelf_reader(uuid, uuid, uuid) to service_role;

-- Support both Reader and Co-Parent ('parent') invitation acceptance.
create or replace function public.accept_reader_invitation(
  target_token_hash text,
  caller_id uuid,
  caller_email text
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  invite public.reader_invitations%rowtype;
  invitation_id uuid;
  stage_was_cleared boolean := false;
  was_staged_token boolean := false;
  accepted_count integer := 0;
  already_active_member boolean := false;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' then
    raise exception 'Invitation unavailable' using errcode = '42501';
  end if;
  if caller_id is null or target_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'Invitation unavailable' using errcode = '42501';
  end if;
  select i.id, i.staged_token_hash = target_token_hash into invitation_id, was_staged_token
  from public.reader_invitations i
  where (i.token_hash = target_token_hash or i.staged_token_hash = target_token_hash)
    and (i.status = 'pending' or (i.status = 'accepted' and i.accepted_by = caller_id));
  if found then
    stage_was_cleared := public.clear_expired_reader_invitation_resend(invitation_id);
    if stage_was_cleared and was_staged_token then return -1; end if;
  end if;
  select i.* into invite from public.reader_invitations i
  where (i.token_hash = target_token_hash or i.staged_token_hash = target_token_hash)
    and (i.status = 'pending' or (i.status = 'accepted' and i.accepted_by = caller_id))
  for update;
  if not found then
    if stage_was_cleared then return -1; end if;
    raise exception 'Invitation unavailable' using errcode = '42501';
  end if;

  if (target_token_hash = invite.token_hash and invite.expires_at <= now())
     or (target_token_hash = invite.token_hash and invite.staged_token_hash is not null
       and invite.staged_previous_status in ('declined', 'expired'))
     or (target_token_hash = invite.staged_token_hash and invite.staged_expires_at <= now()) then
    if stage_was_cleared then return -1; end if;
    raise exception 'Invitation unavailable' using errcode = '42501';
  end if;

  if invite.delivery_mode = 'email' then
    if lower(btrim(invite.email)) <> lower(btrim(coalesce(caller_email, '')))
       or not exists (
         select 1 from auth.users u where u.id = caller_id
           and lower(u.email) = lower(btrim(invite.email))
           and u.email_confirmed_at is not null
       ) then
      if stage_was_cleared then return -1; end if;
      raise exception 'Invitation unavailable' using errcode = '42501';
    end if;
  else
    if caller_id = invite.created_by
       or not exists (
         select 1 from auth.users u where u.id = caller_id
           and u.email_confirmed_at is not null
       ) then
      if stage_was_cleared then return -1; end if;
      raise exception 'Invitation unavailable' using errcode = '42501';
    end if;
  end if;

  if invite.status = 'accepted' then return 0; end if;

  if invite.invited_role = 'parent' then
    -- Only the Bookshelf owner's Co-Parent invite can grant parent role, and never to the owner themselves.
    insert into public.bookshelf_members as existing_member (bookshelf_id, user_id, role, status)
    select ib.bookshelf_id, caller_id, 'parent', 'active'
    from public.reader_invitation_bookshelves ib
    join public.bookshelves b on b.id = ib.bookshelf_id
    where ib.invitation_id = invite.id
      and ib.status = 'pending'
      and b.owner_id = invite.created_by
      and b.owner_id <> caller_id
    on conflict (bookshelf_id, user_id) do update
      set role = 'parent', status = 'active'
      where not (existing_member.role = 'parent' and existing_member.status = 'active');
    get diagnostics accepted_count = row_count;

    if accepted_count = 0 then
      select exists (
        select 1 from public.reader_invitation_bookshelves ib
        join public.bookshelves b on b.id = ib.bookshelf_id
        join public.bookshelf_members existing_parent
          on existing_parent.bookshelf_id = ib.bookshelf_id
         and existing_parent.user_id = caller_id
         and existing_parent.role = 'parent'
         and existing_parent.status = 'active'
        where ib.invitation_id = invite.id
          and ib.status = 'pending'
          and b.owner_id = invite.created_by
          and b.owner_id <> caller_id
      ) into already_active_member;
    end if;

    if accepted_count = 0 and not already_active_member then
      raise exception 'Invitation unavailable' using errcode = '42501';
    end if;

    update public.reader_invitation_bookshelves ib
    set status = 'active', reader_id = caller_id
    where ib.invitation_id = invite.id and ib.status = 'pending'
      and exists (
        select 1 from public.bookshelves b
        where b.id = ib.bookshelf_id
          and b.owner_id = invite.created_by
          and b.owner_id <> caller_id
      );
  else
    -- Reader invitation: inviter must still be an active Parent (Owner or Co-Parent).
    -- Never downgrades an existing active Parent to Reader.
    insert into public.bookshelf_members as existing_member (bookshelf_id, user_id, role, status)
    select ib.bookshelf_id, caller_id, 'reader', 'active'
    from public.reader_invitation_bookshelves ib
    join public.bookshelves b on b.id = ib.bookshelf_id
    where ib.invitation_id = invite.id and ib.status = 'pending'
      and b.owner_id <> caller_id
      and private.is_user_bookshelf_parent(invite.created_by, b.id)
      and not exists (
        select 1 from public.bookshelf_members parent_member
        where parent_member.bookshelf_id = ib.bookshelf_id and parent_member.user_id = caller_id
          and parent_member.role = 'parent' and parent_member.status = 'active'
      )
    on conflict (bookshelf_id, user_id) do update
      set role = 'reader', status = 'active'
      where existing_member.role = 'reader'
        and existing_member.status in ('pending', 'removed', 'declined', 'expired');
    get diagnostics accepted_count = row_count;

    if invite.delivery_mode = 'link' and accepted_count = 0 then
      select exists (
        select 1 from public.reader_invitation_bookshelves ib
        join public.bookshelf_members existing_reader
          on existing_reader.bookshelf_id = ib.bookshelf_id
         and existing_reader.user_id = caller_id
         and existing_reader.role = 'reader'
         and existing_reader.status = 'active'
        where ib.invitation_id = invite.id and ib.status = 'pending'
      ) into already_active_member;
    end if;

    if accepted_count = 0 and not already_active_member and not exists (
      select 1 from public.reader_invitation_bookshelves ib
      join public.bookshelf_members parent_member on parent_member.bookshelf_id = ib.bookshelf_id
        and parent_member.user_id = caller_id and parent_member.role = 'parent' and parent_member.status = 'active'
      where ib.invitation_id = invite.id and ib.status = 'pending'
    ) then
      raise exception 'Invitation unavailable' using errcode = '42501';
    end if;

    update public.reader_invitation_bookshelves ib
    set status = 'active', reader_id = caller_id
    where ib.invitation_id = invite.id and ib.status = 'pending'
      and not exists (
        select 1 from public.bookshelf_members parent_member
        where parent_member.bookshelf_id = ib.bookshelf_id and parent_member.user_id = caller_id
          and parent_member.role = 'parent' and parent_member.status = 'active'
      );
  end if;

  update public.reader_invitations i
  set status = 'accepted', accepted_by = caller_id, accepted_at = now(),
    token_hash = case when invite.staged_token_hash = target_token_hash then invite.staged_token_hash else i.token_hash end,
    expires_at = case when invite.staged_token_hash = target_token_hash
      then greatest(i.expires_at, coalesce(i.staged_expires_at, i.expires_at)) else i.expires_at end,
    staged_token_hash = null, staged_token_ciphertext = null, staged_expires_at = null, staged_created_at = null,
    staged_previous_status = null, staged_send_count = null
  where i.id = invite.id;
  return accepted_count;
end;
$$;
revoke all on function public.accept_reader_invitation(text, uuid, text) from public, anon, authenticated;
grant execute on function public.accept_reader_invitation(text, uuid, text) to service_role;

-- Expose only non-PII delivery_mode, expires_at, and invited_role on public preview.
drop function if exists public.preview_reader_invitation(text);
create function public.preview_reader_invitation(target_token_hash text)
returns table (
  delivery_mode text,
  expires_at timestamptz,
  invited_role text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' then
    raise exception 'Invitation unavailable' using errcode = '42501';
  end if;

  if target_token_hash is null or target_token_hash !~ '^[0-9a-f]{64}$' then
    return;
  end if;

  return query
  select
    i.delivery_mode,
    case when i.staged_token_hash = target_token_hash then i.staged_expires_at else i.expires_at end,
    i.invited_role
  from public.reader_invitations i
  where i.status = 'pending'
    and (
      (
        i.token_hash = target_token_hash
        and i.expires_at > now()
        and not (i.staged_token_hash is not null and i.staged_previous_status in ('declined', 'expired'))
      )
      or (
        i.staged_token_hash = target_token_hash
        and i.staged_expires_at > now()
      )
    )
  limit 1;
end;
$$;
revoke all on function public.preview_reader_invitation(text) from public, anon, authenticated;
grant execute on function public.preview_reader_invitation(text) to service_role;
