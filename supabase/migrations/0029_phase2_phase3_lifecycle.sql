-- Phase 2 & Phase 3 lifecycle, attribution, durability, and retention hardening.
-- Preserves all existing SECURITY DEFINER invariants (search_path = '', explicit
-- REVOKE FROM PUBLIC, anon, scoped GRANT EXECUTE) and keeps the 17-function
-- private.* SECURITY DEFINER inventory unchanged.

-- ---------------------------------------------------------------------------
-- 1. Safe foreign keys & attribution snapshot for Bookshelf / Account deletion
-- ---------------------------------------------------------------------------

alter table public.stories
  add column if not exists reader_display_name text
    check (reader_display_name is null or pg_catalog.char_length(reader_display_name) <= 80);

alter table public.stories
  alter column created_by drop not null;

do $$
declare
  fk_name text;
begin
  select c.conname into fk_name
  from pg_catalog.pg_constraint c
  join pg_catalog.pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey)
  where c.conrelid = 'public.stories'::regclass
    and c.contype = 'f'
    and a.attname = 'created_by'
    and c.confrelid = 'auth.users'::regclass
  limit 1;
  if fk_name is not null then
    execute pg_catalog.format('alter table public.stories drop constraint %I', fk_name);
  end if;
end $$;

alter table public.stories
  add constraint stories_created_by_fkey
  foreign key (created_by) references auth.users (id) on delete set null;

alter table public.story_uploads
  add column if not exists storage_bookshelf_id uuid;

update public.story_uploads
set storage_bookshelf_id = bookshelf_id
where storage_bookshelf_id is null
  and bookshelf_id is not null;

alter table public.story_uploads
  alter column bookshelf_id drop not null,
  alter column reader_id drop not null;

do $$
declare
  fk_rec record;
begin
  for fk_rec in
    select c.conname
    from pg_catalog.pg_constraint c
    join pg_catalog.pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey)
    where c.conrelid = 'public.story_uploads'::regclass
      and c.contype = 'f'
      and a.attname in ('bookshelf_id', 'reader_id')
  loop
    execute pg_catalog.format('alter table public.story_uploads drop constraint %I', fk_rec.conname);
  end loop;
end $$;

alter table public.story_uploads
  add constraint story_uploads_bookshelf_id_fkey
    foreign key (bookshelf_id) references public.bookshelves (id) on delete set null,
  add constraint story_uploads_reader_id_fkey
    foreign key (reader_id) references auth.users (id) on delete set null;

-- SECURITY INVOKER helper keeps immutable Storage prefix bookshelf id after shelf deletion.
create or replace function private.set_story_upload_storage_bookshelf()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.storage_bookshelf_id is null and new.bookshelf_id is not null then
    new.storage_bookshelf_id := new.bookshelf_id;
  end if;
  return new;
end;
$$;

drop trigger if exists story_uploads_set_storage_bookshelf on public.story_uploads;
create trigger story_uploads_set_storage_bookshelf
  before insert on public.story_uploads
  for each row execute function private.set_story_upload_storage_bookshelf();

-- Preserve cross-shelf Storage reads when the originating Bookshelf is deleted.
create or replace function private.can_read_story_media(object_name text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select object_name ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/00[0-1][0-9]\.mp4$'
    and exists (
      select 1 from public.story_uploads u
      where coalesce(u.storage_bookshelf_id, u.bookshelf_id)::text = split_part(object_name, '/', 1)
        and u.id::text = split_part(object_name, '/', 2)
        and not exists (select 1 from public.story_deletions d where d.story_id = u.id)
        and (
          (u.reader_id = auth.uid() and u.expires_at > now()
            and u.bookshelf_id is not null
            and private.can_current_user_record_to_bookshelf(u.bookshelf_id))
          or private.can_current_user_access_story(u.id)
        )
    );
$$;
revoke all on function private.can_read_story_media(text) from public, anon;
grant execute on function private.can_read_story_media(text) to authenticated;

-- Allow owning Parents to read profiles of removed Readers who still have active Stories on their Bookshelves.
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
    join public.bookshelf_members m on m.bookshelf_id = b.id
    where b.owner_id = auth.uid()
      and m.user_id = target_user_id
      and m.role = 'reader'
      and m.status = 'active'
  ) or exists (
    select 1
    from public.bookshelves b
    join public.story_bookshelves sb on sb.bookshelf_id = b.id and sb.removed_at is null
    join public.stories s on s.id = sb.story_id
    where b.owner_id = auth.uid()
      and s.created_by = target_user_id
      and not exists (select 1 from public.story_deletions d where d.story_id = s.id)
  );
$$;
revoke all on function private.can_current_user_read_reader_profile(uuid) from public, anon;
grant execute on function private.can_current_user_read_reader_profile(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 2. Standardize 720h unlink/restore + capture recordings & segment Mux refs
-- ---------------------------------------------------------------------------

create or replace function public.request_story_deletion(target_story_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller_id uuid := auth.uid();
  deletion_id uuid;
  linked_bookshelf_id uuid;
  upload_bookshelf_id uuid;
  unshared_paths text[];
  media_bookshelf_ids uuid[];
  asset_id text;
  upload_id text;
  requested_time timestamptz := now();
begin
  if caller_id is null then raise exception 'Story unavailable' using errcode = '42501'; end if;

  perform 1 from public.stories s where s.id = target_story_id for update;
  if not found then raise exception 'Story unavailable' using errcode = '42501'; end if;

  select sb.bookshelf_id into linked_bookshelf_id
  from public.stories s
  join public.story_bookshelves sb on sb.story_id = s.id and sb.removed_at is null
  join public.bookshelf_members m on m.bookshelf_id = sb.bookshelf_id
  where s.id = target_story_id and s.created_by = caller_id
    and m.user_id = caller_id and m.status = 'active'
  order by sb.bookshelf_id limit 1;
  if linked_bookshelf_id is null then
    raise exception 'Story unavailable' using errcode = '42501';
  end if;

  select d.id into deletion_id from public.story_deletions d
    where d.story_id = target_story_id and d.requested_by = caller_id and d.reason = 'story_deleted'
      and d.status in ('pending', 'failed');
  if deletion_id is not null then return deletion_id; end if;
  if exists (select 1 from public.story_deletions d where d.story_id = target_story_id) then
    raise exception 'Story unavailable' using errcode = '42501';
  end if;

  select coalesce(u.storage_bookshelf_id, u.bookshelf_id), u.mux_asset_id, u.mux_upload_id
    into upload_bookshelf_id, asset_id, upload_id
    from public.story_uploads u where u.id = target_story_id;
  if asset_id is null or upload_id is null then
    select coalesce(asset_id, r.mux_asset_id), coalesce(upload_id, r.mux_upload_id)
      into asset_id, upload_id
      from public.recordings r where r.story_id = target_story_id;
  end if;
  if asset_id is null or upload_id is null then
    select coalesce(asset_id, seg.mux_asset_id), coalesce(upload_id, seg.mux_upload_id)
      into asset_id, upload_id
      from public.story_mux_segments seg
      where seg.story_id = target_story_id
      order by seg.segment_index asc
      limit 1;
  end if;

  select coalesce(array_agg(p.path order by p.path), '{}'::text[]) into unshared_paths
  from (
    select distinct candidates.path
    from (
      select item.path from public.stories s
      cross join lateral unnest(coalesce(s.media_paths, '{}'::text[])) as item(path)
      where s.id = target_story_id and item.path is not null
      union
      select o.name from storage.objects o
      where o.bucket_id = 'story-media'
        and o.name like coalesce(upload_bookshelf_id, linked_bookshelf_id)::text || '/' || target_story_id::text || '/%'
    ) candidates
    where not exists (
      select 1 from public.stories other_story
      where other_story.id <> target_story_id
        and candidates.path = any(coalesce(other_story.media_paths, '{}'::text[]))
    )
  ) p;
  select coalesce(array_agg(distinct shelves.bookshelf_id order by shelves.bookshelf_id), '{}'::uuid[])
    into media_bookshelf_ids
  from (
    select upload_bookshelf_id as bookshelf_id
    union all
    select case
      when split_part(paths.path, '/', 1) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        then split_part(paths.path, '/', 1)::uuid
      else null
    end as bookshelf_id
    from unnest(coalesce(unshared_paths, '{}'::text[])) as paths(path)
  ) shelves
  where shelves.bookshelf_id is not null;

  insert into public.story_deletions
    (story_id, bookshelf_id, requested_by, reason, media_paths, media_bookshelf_ids, mux_asset_id, mux_upload_id,
     requested_at, next_attempt_at)
  values
    (target_story_id, linked_bookshelf_id, caller_id, 'story_deleted', unshared_paths, media_bookshelf_ids, asset_id, upload_id,
     requested_time, greatest(requested_time + interval '720 hours', now()))
  on conflict (story_id) do nothing returning id into deletion_id;
  if deletion_id is null then
    select d.id into deletion_id from public.story_deletions d
      where d.story_id = target_story_id and d.requested_by = caller_id and d.reason = 'story_deleted'
        and d.status in ('pending', 'failed');
    if deletion_id is null then raise exception 'Story unavailable' using errcode = '42501'; end if;
  end if;
  return deletion_id;
end;
$$;
revoke all on function public.request_story_deletion(uuid) from public, anon;
grant execute on function public.request_story_deletion(uuid) to authenticated;

create or replace function public.unlink_story_from_bookshelf(target_story_id uuid, target_bookshelf_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller_id uuid := auth.uid();
  removed_time timestamptz := now();
  active_links bigint;
  source_bookshelf_id uuid;
  unshared_paths text[];
  media_bookshelf_ids uuid[];
  asset_id text;
  upload_id text;
  deletion_id uuid;
begin
  if caller_id is null
     or not exists (
       select 1 from public.bookshelf_members m
       where m.bookshelf_id = target_bookshelf_id and m.user_id = caller_id
         and m.role = 'parent' and m.status = 'active'
     ) then
    raise exception 'Story unavailable' using errcode = '42501';
  end if;

  perform 1 from public.stories s
    where s.id = target_story_id
      and not exists (select 1 from public.story_deletions d where d.story_id = s.id)
    for update;
  if not found then raise exception 'Story unavailable' using errcode = '42501'; end if;
  select sb.bookshelf_id into source_bookshelf_id from public.story_bookshelves sb
    where sb.story_id = target_story_id and sb.bookshelf_id = target_bookshelf_id
      and sb.removed_at is null for update;
  if source_bookshelf_id is null then
    raise exception 'Story unavailable' using errcode = '42501';
  end if;
  update public.story_bookshelves set removed_at = removed_time
    where story_id = target_story_id and bookshelf_id = target_bookshelf_id and removed_at is null;
  if not found then raise exception 'Story unavailable' using errcode = '42501'; end if;

  select count(*) into active_links from public.story_bookshelves sb
    where sb.story_id = target_story_id and sb.removed_at is null;
  if active_links = 0 then
    select coalesce(u.storage_bookshelf_id, u.bookshelf_id), u.mux_asset_id, u.mux_upload_id
      into source_bookshelf_id, asset_id, upload_id
      from public.story_uploads u where u.id = target_story_id;
    if asset_id is null or upload_id is null then
      select coalesce(asset_id, r.mux_asset_id), coalesce(upload_id, r.mux_upload_id)
        into asset_id, upload_id
        from public.recordings r where r.story_id = target_story_id;
    end if;
    if asset_id is null or upload_id is null then
      select coalesce(asset_id, seg.mux_asset_id), coalesce(upload_id, seg.mux_upload_id)
        into asset_id, upload_id
        from public.story_mux_segments seg
        where seg.story_id = target_story_id
        order by seg.segment_index asc
        limit 1;
    end if;
    select coalesce(array_agg(p.path order by p.path), '{}'::text[]) into unshared_paths
    from (
      select distinct candidates.path
      from (
        select item.path from public.stories s
        cross join lateral unnest(coalesce(s.media_paths, '{}'::text[])) as item(path)
        where s.id = target_story_id and item.path is not null
        union
        select o.name from storage.objects o
        where o.bucket_id = 'story-media'
          and o.name like coalesce(source_bookshelf_id, target_bookshelf_id)::text || '/' || target_story_id::text || '/%'
      ) candidates
      where not exists (
        select 1 from public.stories other_story
        where other_story.id <> target_story_id
          and candidates.path = any(coalesce(other_story.media_paths, '{}'::text[]))
      )
    ) p;
    select coalesce(array_agg(distinct shelves.bookshelf_id order by shelves.bookshelf_id), '{}'::uuid[])
      into media_bookshelf_ids
    from (
      select source_bookshelf_id as bookshelf_id
      union all
      select case
        when split_part(paths.path, '/', 1) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          then split_part(paths.path, '/', 1)::uuid
        else null
      end as bookshelf_id
      from unnest(coalesce(unshared_paths, '{}'::text[])) as paths(path)
    ) shelves
    where shelves.bookshelf_id is not null;
    insert into public.story_deletions
      (story_id, bookshelf_id, requested_by, reason, media_paths, media_bookshelf_ids, mux_asset_id, mux_upload_id,
       requested_at, next_attempt_at)
    values
      (target_story_id, target_bookshelf_id, caller_id, 'last_link_removed', unshared_paths, media_bookshelf_ids, asset_id, upload_id,
       removed_time, removed_time + interval '720 hours')
    on conflict (story_id) do nothing returning id into deletion_id;
    if deletion_id is null then
      raise exception 'Story unavailable' using errcode = '42501';
    end if;
  end if;
end;
$$;
revoke all on function public.unlink_story_from_bookshelf(uuid, uuid) from public, anon;
grant execute on function public.unlink_story_from_bookshelf(uuid, uuid) to authenticated;

create or replace function public.restore_story_bookshelf_link(target_story_id uuid, target_bookshelf_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller_id uuid := auth.uid();
  removed_time timestamptz;
  deletion_row public.story_deletions%rowtype;
begin
  if caller_id is null
     or not exists (
       select 1 from public.bookshelf_members m
       where m.bookshelf_id = target_bookshelf_id and m.user_id = caller_id
         and m.role = 'parent' and m.status = 'active'
     ) then
    raise exception 'Story unavailable' using errcode = '42501';
  end if;

  select d.* into deletion_row from public.story_deletions d
    where d.story_id = target_story_id for update;
  if found then
    if deletion_row.reason <> 'last_link_removed' or deletion_row.status not in ('pending', 'failed')
       or deletion_row.claimed_at is not null
       or (deletion_row.lease_until is not null and deletion_row.lease_until > now())
       or deletion_row.requested_at + interval '720 hours' <= now() then
      raise exception 'Story unavailable' using errcode = '42501';
    end if;
  end if;

  perform 1 from public.stories s where s.id = target_story_id for update;
  if not found then raise exception 'Story unavailable' using errcode = '42501'; end if;
  if deletion_row.id is null and exists (
    select 1 from public.story_deletions d where d.story_id = target_story_id
  ) then
    raise exception 'Story unavailable' using errcode = '42501';
  end if;
  select sb.removed_at into removed_time from public.story_bookshelves sb
    where sb.story_id = target_story_id and sb.bookshelf_id = target_bookshelf_id
    for update;
  if removed_time is null or removed_time < now() - interval '720 hours' then
    raise exception 'Story unavailable' using errcode = '42501';
  end if;

  update public.story_bookshelves set removed_at = null
    where story_id = target_story_id and bookshelf_id = target_bookshelf_id and removed_at = removed_time;
  if not found then raise exception 'Story unavailable' using errcode = '42501'; end if;
  if deletion_row.id is not null then
    delete from public.story_deletions where id = deletion_row.id;
  end if;
end;
$$;
revoke all on function public.restore_story_bookshelf_link(uuid, uuid) from public, anon;
grant execute on function public.restore_story_bookshelf_link(uuid, uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. Parent 30-day list for unlinked Stories (LIB-13)
-- ---------------------------------------------------------------------------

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
  join public.bookshelf_members m on m.bookshelf_id = b.id
    and m.user_id = auth.uid()
    and m.role = 'parent'
    and m.status = 'active'
  join public.stories s on s.id = sb.story_id
  left join public.children c on c.bookshelf_id = b.id
  left join public.story_deletions d on d.story_id = s.id
  where auth.uid() is not null
    and b.owner_id = auth.uid()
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

-- ---------------------------------------------------------------------------
-- 4. Delete owned Bookshelf (PRD §10.6) & prepare account deletion (PRD §10.7)
-- ---------------------------------------------------------------------------

create or replace function public.delete_owned_bookshelf(target_bookshelf_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller_id uuid := auth.uid();
  removed_time timestamptz := now();
  story_rec record;
  upload_rec record;
  source_bookshelf_id uuid;
  unshared_paths text[];
  media_bookshelf_ids uuid[];
  asset_id text;
  upload_id text;
begin
  if caller_id is null or target_bookshelf_id is null then
    raise exception 'Bookshelf unavailable' using errcode = '42501';
  end if;

  perform 1
  from public.bookshelves b
  join public.bookshelf_members m on m.bookshelf_id = b.id
  where b.id = target_bookshelf_id
    and b.owner_id = caller_id
    and m.user_id = caller_id
    and m.role = 'parent'
    and m.status = 'active'
  for update of b;
  if not found then
    raise exception 'Bookshelf unavailable' using errcode = '42501';
  end if;

  for story_rec in
    select s.id
    from public.stories s
    join public.story_bookshelves sb on sb.story_id = s.id
    where sb.bookshelf_id = target_bookshelf_id
    order by s.id
    for update of s
  loop
    delete from public.story_bookshelves
    where story_id = story_rec.id and bookshelf_id = target_bookshelf_id;

    if not exists (
      select 1 from public.story_bookshelves sb
      where sb.story_id = story_rec.id and sb.removed_at is null
    ) and not exists (
      select 1 from public.story_deletions d where d.story_id = story_rec.id
    ) then
      select coalesce(u.storage_bookshelf_id, u.bookshelf_id), u.mux_asset_id, u.mux_upload_id
        into source_bookshelf_id, asset_id, upload_id
        from public.story_uploads u where u.id = story_rec.id;
      if asset_id is null or upload_id is null then
        select coalesce(asset_id, r.mux_asset_id), coalesce(upload_id, r.mux_upload_id)
          into asset_id, upload_id
          from public.recordings r where r.story_id = story_rec.id;
      end if;
      if asset_id is null or upload_id is null then
        select coalesce(asset_id, seg.mux_asset_id), coalesce(upload_id, seg.mux_upload_id)
          into asset_id, upload_id
          from public.story_mux_segments seg
          where seg.story_id = story_rec.id
          order by seg.segment_index asc
          limit 1;
      end if;
      select coalesce(array_agg(p.path order by p.path), '{}'::text[]) into unshared_paths
      from (
        select distinct candidates.path
        from (
          select item.path from public.stories s
          cross join lateral unnest(coalesce(s.media_paths, '{}'::text[])) as item(path)
          where s.id = story_rec.id and item.path is not null
          union
          select o.name from storage.objects o
          where o.bucket_id = 'story-media'
            and o.name like coalesce(source_bookshelf_id, target_bookshelf_id)::text || '/' || story_rec.id::text || '/%'
        ) candidates
        where not exists (
          select 1 from public.stories other_story
          where other_story.id <> story_rec.id
            and candidates.path = any(coalesce(other_story.media_paths, '{}'::text[]))
        )
      ) p;
      select coalesce(array_agg(distinct shelves.bookshelf_id order by shelves.bookshelf_id), '{}'::uuid[])
        into media_bookshelf_ids
      from (
        select coalesce(source_bookshelf_id, target_bookshelf_id) as bookshelf_id
        union all
        select case
          when split_part(paths.path, '/', 1) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            then split_part(paths.path, '/', 1)::uuid
          else null
        end as bookshelf_id
        from unnest(coalesce(unshared_paths, '{}'::text[])) as paths(path)
      ) shelves
      where shelves.bookshelf_id is not null;

      insert into public.story_deletions
        (story_id, bookshelf_id, requested_by, reason, media_paths, media_bookshelf_ids, mux_asset_id, mux_upload_id,
         requested_at, next_attempt_at)
      values
        (story_rec.id, target_bookshelf_id, caller_id, 'last_link_removed', unshared_paths, media_bookshelf_ids,
         asset_id, upload_id, removed_time, removed_time + interval '720 hours')
      on conflict (story_id) do nothing;
    end if;
  end loop;

  for upload_rec in
    select u.id, coalesce(u.storage_bookshelf_id, u.bookshelf_id) as shelf_id, u.mux_asset_id, u.mux_upload_id
    from public.story_uploads u
    where u.bookshelf_id = target_bookshelf_id
      and not exists (select 1 from public.stories s where s.id = u.id)
      and not exists (select 1 from public.story_deletions d where d.story_id = u.id)
    for update of u
  loop
    select coalesce(array_agg(o.name order by o.name), '{}'::text[]) into unshared_paths
    from storage.objects o
    where o.bucket_id = 'story-media'
      and o.name like coalesce(upload_rec.shelf_id, target_bookshelf_id)::text || '/' || upload_rec.id::text || '/%';

    insert into public.story_deletions
      (story_id, bookshelf_id, requested_by, reason, media_paths, media_bookshelf_ids, mux_asset_id, mux_upload_id,
       requested_at, next_attempt_at)
    values
      (upload_rec.id, target_bookshelf_id, null, 'reservation_expired', unshared_paths,
       array[coalesce(upload_rec.shelf_id, target_bookshelf_id)], upload_rec.mux_asset_id, upload_rec.mux_upload_id,
       removed_time, removed_time)
    on conflict (story_id) do nothing;
  end loop;

  update public.reader_invitations i
  set status = 'cancelled'
  where i.status = 'pending'
    and exists (
      select 1 from public.reader_invitation_bookshelves ib
      where ib.invitation_id = i.id and ib.bookshelf_id = target_bookshelf_id
    )
    and not exists (
      select 1 from public.reader_invitation_bookshelves ib
      where ib.invitation_id = i.id and ib.bookshelf_id <> target_bookshelf_id
    );

  -- Fires children_enqueue_photo_deletion_after_delete for child face photo cleanup.
  delete from public.children where bookshelf_id = target_bookshelf_id;
  delete from public.bookshelves where id = target_bookshelf_id and owner_id = caller_id;
  return found;
end;
$$;
revoke all on function public.delete_owned_bookshelf(uuid) from public, anon;
grant execute on function public.delete_owned_bookshelf(uuid) to authenticated;

create or replace function public.prepare_account_deletion(
  target_user_id uuid,
  delete_my_stories boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  removed_time timestamptz := now();
  shelf_rec record;
  story_rec record;
  upload_rec record;
  caller_email text;
  caller_display_name text;
  source_bookshelf_id uuid;
  unshared_paths text[];
  media_bookshelf_ids uuid[];
  asset_id text;
  upload_id text;
  deleted_shelves integer := 0;
  deleted_stories integer := 0;
  preserved_stories integer := 0;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' then
    raise exception 'Account deletion unavailable' using errcode = '42501';
  end if;
  if target_user_id is null then
    raise exception 'Account deletion unavailable' using errcode = '22023';
  end if;

  select nullif(pg_catalog.btrim(p.display_name), '')
    into caller_display_name
    from public.profiles p
    where p.user_id = target_user_id;
  select nullif(pg_catalog.lower(pg_catalog.btrim(u.email)), '')
    into caller_email
    from auth.users u
    where u.id = target_user_id;

  -- Orphan-safe cleanup of every Bookshelf owned by this account.
  for shelf_rec in
    select b.id from public.bookshelves b where b.owner_id = target_user_id order by b.id for update
  loop
    for story_rec in
      select s.id
      from public.stories s
      join public.story_bookshelves sb on sb.story_id = s.id
      where sb.bookshelf_id = shelf_rec.id
      order by s.id
      for update of s
    loop
      delete from public.story_bookshelves
      where story_id = story_rec.id and bookshelf_id = shelf_rec.id;

      if not exists (
        select 1 from public.story_bookshelves sb
        where sb.story_id = story_rec.id and sb.removed_at is null
      ) and not exists (
        select 1 from public.story_deletions d where d.story_id = story_rec.id
      ) then
        select coalesce(u.storage_bookshelf_id, u.bookshelf_id), u.mux_asset_id, u.mux_upload_id
          into source_bookshelf_id, asset_id, upload_id
          from public.story_uploads u where u.id = story_rec.id;
        if asset_id is null or upload_id is null then
          select coalesce(asset_id, r.mux_asset_id), coalesce(upload_id, r.mux_upload_id)
            into asset_id, upload_id
            from public.recordings r where r.story_id = story_rec.id;
        end if;
        if asset_id is null or upload_id is null then
          select coalesce(asset_id, seg.mux_asset_id), coalesce(upload_id, seg.mux_upload_id)
            into asset_id, upload_id
            from public.story_mux_segments seg
            where seg.story_id = story_rec.id
            order by seg.segment_index asc
            limit 1;
        end if;
        select coalesce(array_agg(p.path order by p.path), '{}'::text[]) into unshared_paths
        from (
          select distinct candidates.path
          from (
            select item.path from public.stories s
            cross join lateral unnest(coalesce(s.media_paths, '{}'::text[])) as item(path)
            where s.id = story_rec.id and item.path is not null
            union
            select o.name from storage.objects o
            where o.bucket_id = 'story-media'
              and o.name like coalesce(source_bookshelf_id, shelf_rec.id)::text || '/' || story_rec.id::text || '/%'
          ) candidates
          where not exists (
            select 1 from public.stories other_story
            where other_story.id <> story_rec.id
              and candidates.path = any(coalesce(other_story.media_paths, '{}'::text[]))
          )
        ) p;
        select coalesce(array_agg(distinct shelves.bookshelf_id order by shelves.bookshelf_id), '{}'::uuid[])
          into media_bookshelf_ids
        from (
          select coalesce(source_bookshelf_id, shelf_rec.id) as bookshelf_id
          union all
          select case
            when split_part(paths.path, '/', 1) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              then split_part(paths.path, '/', 1)::uuid
            else null
          end as bookshelf_id
          from unnest(coalesce(unshared_paths, '{}'::text[])) as paths(path)
        ) shelves
        where shelves.bookshelf_id is not null;

        insert into public.story_deletions
          (story_id, bookshelf_id, requested_by, reason, media_paths, media_bookshelf_ids, mux_asset_id, mux_upload_id,
           requested_at, next_attempt_at)
        values
          (story_rec.id, shelf_rec.id, target_user_id, 'last_link_removed', unshared_paths, media_bookshelf_ids,
           asset_id, upload_id, removed_time, removed_time + interval '720 hours')
        on conflict (story_id) do nothing;
      end if;
    end loop;

    delete from public.children where bookshelf_id = shelf_rec.id;
    delete from public.bookshelves where id = shelf_rec.id;
    deleted_shelves := deleted_shelves + 1;
  end loop;

  -- Cancel pending invitations created by or targeting the departing account.
  update public.reader_invitations i
  set status = 'cancelled'
  where i.status = 'pending'
    and (
      i.created_by = target_user_id
      or (caller_email is not null and i.email is not null and pg_catalog.lower(pg_catalog.btrim(i.email)) = caller_email)
    );

  -- Queue unpublished uploads belonging to the departing account for immediate cleanup.
  for upload_rec in
    select u.id, coalesce(u.storage_bookshelf_id, u.bookshelf_id) as shelf_id, u.mux_asset_id, u.mux_upload_id
    from public.story_uploads u
    where u.reader_id = target_user_id
      and not exists (select 1 from public.stories s where s.id = u.id)
      and not exists (select 1 from public.story_deletions d where d.story_id = u.id)
    for update of u
  loop
    select coalesce(array_agg(o.name order by o.name), '{}'::text[]) into unshared_paths
    from storage.objects o
    where o.bucket_id = 'story-media'
      and upload_rec.shelf_id is not null
      and o.name like upload_rec.shelf_id::text || '/' || upload_rec.id::text || '/%';

    insert into public.story_deletions
      (story_id, bookshelf_id, requested_by, reason, media_paths, media_bookshelf_ids, mux_asset_id, mux_upload_id,
       requested_at, next_attempt_at)
    values
      (upload_rec.id, upload_rec.shelf_id, null, 'reservation_expired', unshared_paths,
       case when upload_rec.shelf_id is null then '{}'::uuid[] else array[upload_rec.shelf_id] end,
       upload_rec.mux_asset_id, upload_rec.mux_upload_id, removed_time, removed_time)
    on conflict (story_id) do nothing;
  end loop;

  delete from public.bookshelf_members where user_id = target_user_id;
  delete from public.story_prompt_requests where user_id = target_user_id;

  -- Handle surviving Stories created by this account (e.g. Reader Stories on other families' Bookshelves).
  for story_rec in
    select s.id from public.stories s
    where s.created_by = target_user_id
      and not exists (select 1 from public.story_deletions d where d.story_id = s.id)
    order by s.id
    for update of s
  loop
    if coalesce(delete_my_stories, false) then
      select coalesce(u.storage_bookshelf_id, u.bookshelf_id), u.mux_asset_id, u.mux_upload_id
        into source_bookshelf_id, asset_id, upload_id
        from public.story_uploads u where u.id = story_rec.id;
      if asset_id is null or upload_id is null then
        select coalesce(asset_id, r.mux_asset_id), coalesce(upload_id, r.mux_upload_id)
          into asset_id, upload_id
          from public.recordings r where r.story_id = story_rec.id;
      end if;
      if asset_id is null or upload_id is null then
        select coalesce(asset_id, seg.mux_asset_id), coalesce(upload_id, seg.mux_upload_id)
          into asset_id, upload_id
          from public.story_mux_segments seg
          where seg.story_id = story_rec.id
          order by seg.segment_index asc
          limit 1;
      end if;
      if source_bookshelf_id is null then
        select sb.bookshelf_id into source_bookshelf_id
        from public.story_bookshelves sb
        where sb.story_id = story_rec.id
        order by sb.bookshelf_id
        limit 1;
      end if;
      update public.story_bookshelves
      set removed_at = coalesce(removed_at, removed_time)
      where story_id = story_rec.id;

      select coalesce(array_agg(p.path order by p.path), '{}'::text[]) into unshared_paths
      from (
        select distinct candidates.path
        from (
          select item.path from public.stories s
          cross join lateral unnest(coalesce(s.media_paths, '{}'::text[])) as item(path)
          where s.id = story_rec.id and item.path is not null
          union
          select o.name from storage.objects o
          where o.bucket_id = 'story-media'
            and source_bookshelf_id is not null
            and o.name like source_bookshelf_id::text || '/' || story_rec.id::text || '/%'
        ) candidates
        where not exists (
          select 1 from public.stories other_story
          where other_story.id <> story_rec.id
            and candidates.path = any(coalesce(other_story.media_paths, '{}'::text[]))
        )
      ) p;
      select coalesce(array_agg(distinct shelves.bookshelf_id order by shelves.bookshelf_id), '{}'::uuid[])
        into media_bookshelf_ids
      from (
        select source_bookshelf_id as bookshelf_id
        union all
        select case
          when split_part(paths.path, '/', 1) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            then split_part(paths.path, '/', 1)::uuid
          else null
        end as bookshelf_id
        from unnest(coalesce(unshared_paths, '{}'::text[])) as paths(path)
      ) shelves
      where shelves.bookshelf_id is not null;

      insert into public.story_deletions
        (story_id, bookshelf_id, requested_by, reason, media_paths, media_bookshelf_ids, mux_asset_id, mux_upload_id,
         requested_at, next_attempt_at)
      values
        (story_rec.id, source_bookshelf_id, target_user_id, 'story_deleted', unshared_paths, media_bookshelf_ids,
         asset_id, upload_id, removed_time, removed_time + interval '720 hours')
      on conflict (story_id) do nothing;
      deleted_stories := deleted_stories + 1;
    else
      update public.stories
      set reader_display_name = coalesce(reader_display_name, caller_display_name)
      where id = story_rec.id;
      preserved_stories := preserved_stories + 1;
    end if;
  end loop;

  return pg_catalog.jsonb_build_object(
    'deletedBookshelves', deleted_shelves,
    'deletedStories', deleted_stories,
    'preservedStories', preserved_stories
  );
end;
$$;
revoke all on function public.prepare_account_deletion(uuid, boolean) from public, anon, authenticated;
grant execute on function public.prepare_account_deletion(uuid, boolean) to service_role;

-- ---------------------------------------------------------------------------
-- 5. Mux retry editability & post-removal replay idempotency (same signatures!)
-- ---------------------------------------------------------------------------

create or replace function public.prepare_mux_story_upload(
  target_upload_id uuid,
  target_bookshelf_ids uuid[],
  target_story_title text default null,
  target_story_type text default null,
  target_book_title text default null,
  target_author text default null,
  target_prompt text default null,
  target_segment_count integer default null,
  target_story_note text default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  reservation public.story_uploads%rowtype;
  clean_title text := nullif(pg_catalog.btrim(target_story_title), '');
  clean_note text;
  canonical_targets uuid[];
  selection record;
begin
  if auth.uid() is null then
    raise exception 'Upload unavailable' using errcode = '42501';
  end if;
  if target_bookshelf_ids is null
     or pg_catalog.cardinality(target_bookshelf_ids) < 1
     or pg_catalog.cardinality(target_bookshelf_ids) > 20
     or exists (
       select 1 from pg_catalog.unnest(target_bookshelf_ids) as requested(bookshelf_id)
       where requested.bookshelf_id is null
     ) then
    raise exception 'Choose between 1 and 20 Bookshelves' using errcode = '22023';
  end if;
  if clean_title is not null and pg_catalog.char_length(clean_title) > 60 then
    raise exception 'Story title is too long' using errcode = '22023';
  end if;
  if target_segment_count is not null and (target_segment_count < 1 or target_segment_count > 20) then
    raise exception 'Choose between 1 and 20 segments' using errcode = '22023';
  end if;
  select coalesce(
    pg_catalog.array_agg(requested.bookshelf_id order by requested.first_position),
    '{}'::uuid[]
  ) into canonical_targets
  from (
    select requested.bookshelf_id, pg_catalog.min(requested.ordinality) as first_position
    from pg_catalog.unnest(target_bookshelf_ids) with ordinality as requested(bookshelf_id, ordinality)
    group by requested.bookshelf_id
  ) as requested;

  select * into reservation from public.story_uploads
  where id = target_upload_id and reader_id = auth.uid()
  for update;
  if not found or reservation.expires_at <= pg_catalog.clock_timestamp()
     or not (reservation.bookshelf_id = any(canonical_targets))
     or exists (select 1 from public.stories s where s.id = target_upload_id)
     or exists (select 1 from public.story_deletions d where d.story_id = target_upload_id)
     or exists (
       select 1 from pg_catalog.unnest(canonical_targets) as requested(bookshelf_id)
       where not private.can_current_user_record_to_bookshelf(requested.bookshelf_id)
     ) then
    raise exception 'Upload unavailable' using errcode = '42501';
  end if;

  select * into selection from private.normalize_story_selection(
    target_story_type, target_book_title, target_author, target_prompt);
  clean_note := private.normalize_story_note(target_story_note);

  if reservation.mux_target_bookshelf_ids is not null
     and reservation.mux_segment_count is distinct from target_segment_count::smallint then
    raise exception 'Upload selection cannot change after upload setup' using errcode = '42501';
  end if;

  if reservation.mux_target_bookshelf_ids is null then
    update public.story_uploads
      set mux_target_bookshelf_ids = canonical_targets,
          mux_story_title = clean_title,
          mux_story_note = clean_note,
          mux_story_type = selection.clean_story_type,
          mux_book_title = selection.clean_book_title,
          mux_author = selection.clean_author,
          mux_prompt = selection.clean_prompt,
          mux_segment_count = target_segment_count::smallint
    where id = target_upload_id;
  else
    -- Keep first prepared story type/book/prompt and segment count immutable,
    -- while allowing pre-publish retries to update title, note, and authorized Bookshelves.
    update public.story_uploads
      set mux_target_bookshelf_ids = canonical_targets,
          mux_story_title = clean_title,
          mux_story_note = clean_note
    where id = target_upload_id;
  end if;
end;
$$;
revoke all on function public.prepare_mux_story_upload(uuid, uuid[], text, text, text, text, text, integer, text)
  from public, anon;
grant execute on function public.prepare_mux_story_upload(uuid, uuid[], text, text, text, text, text, integer, text)
  to authenticated;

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

  -- Validate IDs before accepting a replay. Never rewrite published segment durations.
  -- Check already-published Stories before active membership so webhook replays
  -- after a Reader is removed stay idempotent instead of marking mux_status errored.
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
        and m.role = 'reader'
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

-- ---------------------------------------------------------------------------
-- 6. Share-link rate limits, PII-free preview, cleanup durability, & retention
-- ---------------------------------------------------------------------------

-- Share links share one synthetic recipient HMAC per Bookshelf, so apply the
-- per-Bookshelf daily (10) and pending-link (20) caps instead of the 2/hr & 3/day
-- email recipient cap.
create or replace function public.create_reader_link_invitation(
  caller_id uuid,
  target_bookshelf_id uuid,
  target_display_name text,
  target_token_hash text,
  target_recipient_key_hmac text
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
     or (clean_display_name is not null and pg_catalog.char_length(clean_display_name) > 80) then
    raise exception 'Invitation details unavailable' using errcode = '22023';
  end if;

  if not exists (
    select 1
    from public.bookshelves b
    join public.bookshelf_members m on m.bookshelf_id = b.id
    where b.id = target_bookshelf_id
      and b.owner_id = caller_id
      and m.user_id = caller_id
      and m.role = 'parent'
      and m.status = 'active'
  ) then
    raise exception 'Invitation details unavailable' using errcode = '42501';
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
    (created_by, email, display_name, token_hash, expires_at, recipient_key_hmac, delivery_mode)
  values
    (caller_id, null, clean_display_name, target_token_hash, expiry, target_recipient_key_hmac, 'link')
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
revoke all on function public.create_reader_link_invitation(uuid, uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.create_reader_link_invitation(uuid, uuid, text, text, text) to service_role;

-- Strip unused PII columns from public.preview_reader_invitation.
drop function if exists public.preview_reader_invitation(text);
create function public.preview_reader_invitation(target_token_hash text)
returns table (
  delivery_mode text,
  expires_at timestamptz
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
    case when i.staged_token_hash = target_token_hash then i.staged_expires_at else i.expires_at end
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

-- Preserve bytes_deleted on transient finish_story_deletion failures.
create or replace function public.mark_story_deletion_failed(target_deletion_id uuid, code text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare is_abandoned boolean;
begin
  if code is null or char_length(code) > 200 or code !~ '^[a-z0-9_-]+$' then
    raise exception 'Invalid deletion error code' using errcode = '22023';
  end if;
  update public.story_deletions
  set status = case
        when code <> 'mux_search_continuing' and attempts >= 10 then 'abandoned'
        when status = 'bytes_deleted' then 'bytes_deleted'
        else 'failed'
      end,
      attempts = case when code = 'mux_search_continuing' then greatest(attempts - 1, 0) else attempts end,
      last_error = code, updated_at = now(), lease_until = null,
      next_attempt_at = case when code = 'mux_search_continuing' then now() + interval '1 minute'
        when attempts >= 10 then now()
        else now() + make_interval(secs => least(86400, 60 * (2 ^ least(attempts, 10))::integer)) end
  where id = target_deletion_id and status in ('pending', 'failed', 'bytes_deleted');
  if not found then raise exception 'Story deletion unavailable' using errcode = '55000'; end if;
  select d.status = 'abandoned' into is_abandoned
    from public.story_deletions d where d.id = target_deletion_id;
  return is_abandoned;
end;
$$;
revoke all on function public.mark_story_deletion_failed(uuid, text) from public, anon, authenticated;
grant execute on function public.mark_story_deletion_failed(uuid, text) to service_role;

-- Increment child photo deletion attempts on claim and abandon exhausted rows.
create or replace function public.claim_child_photo_deletions(batch integer default 25)
returns setof public.child_photo_deletions
language plpgsql
security definer
set search_path = ''
as $$
declare
  safe_batch integer := greatest(1, least(coalesce(batch, 25), 100));
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' then
    raise exception 'Cleanup unavailable' using errcode = '42501';
  end if;

  update public.child_photo_deletions d
  set status = 'abandoned',
      lease_until = null,
      updated_at = now()
  where d.status in ('pending', 'failed')
    and d.attempts >= 20
    and (d.lease_until is null or d.lease_until <= now());

  return query
  with due as (
    select d.id
    from public.child_photo_deletions d
    where d.status in ('pending', 'failed')
      and d.attempts < 20
      and d.next_attempt_at <= now()
      and (d.lease_until is null or d.lease_until <= now())
    order by d.next_attempt_at, d.requested_at
    limit safe_batch
    for update skip locked
  )
  update public.child_photo_deletions d
  set attempts = d.attempts + 1,
      claimed_at = now(),
      lease_until = now() + interval '5 minutes',
      updated_at = now()
  from due
  where d.id = due.id
  returning d.*;
end;
$$;
revoke all on function public.claim_child_photo_deletions(integer) from public, anon, authenticated;
grant execute on function public.claim_child_photo_deletions(integer) to service_role;

create or replace function public.mark_child_photo_deletion_failed(
  target_deletion_id uuid,
  code text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  clean_code text;
  next_attempts integer;
  next_status text;
  backoff_minutes integer;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' then
    raise exception 'Cleanup unavailable' using errcode = '42501';
  end if;

  clean_code := left(
    regexp_replace(lower(coalesce(nullif(btrim(code), ''), 'cleanup_failed')), '[^a-z0-9_-]+', '_', 'g'),
    200
  );

  select greatest(d.attempts, 1) into next_attempts
  from public.child_photo_deletions d
  where d.id = target_deletion_id
    and d.status in ('pending', 'failed')
  for update;

  if not found then
    return null;
  end if;

  if next_attempts >= 20 then
    next_status := 'abandoned';
    backoff_minutes := 0;
  else
    next_status := 'failed';
    backoff_minutes := least(360, power(2, least(next_attempts, 9))::integer);
  end if;

  update public.child_photo_deletions d
  set status = next_status,
      attempts = next_attempts,
      last_error = clean_code,
      lease_until = null,
      next_attempt_at = case when next_status = 'failed' then now() + make_interval(mins => backoff_minutes) else d.next_attempt_at end,
      updated_at = now()
  where d.id = target_deletion_id;

  return next_status;
end;
$$;
revoke all on function public.mark_child_photo_deletion_failed(uuid, text) from public, anon, authenticated;
grant execute on function public.mark_child_photo_deletion_failed(uuid, text) to service_role;

-- Scope consume_story_prompt_quota cleanup strictly to the caller row.
create or replace function public.consume_story_prompt_quota()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller uuid := auth.uid();
  rate_now timestamptz := pg_catalog.clock_timestamp();
  minute_count bigint;
  daily_count bigint;
  account_active boolean;
  minute_limit constant integer := 10;
  daily_limit constant integer := 40;
begin
  if caller is null then
    raise exception 'Sign-in required' using errcode = '42501';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('story-prompt:' || caller::text, 0));

  select exists (
    select 1
    from auth.users u
    where u.id = caller
      and u.deleted_at is null
      and (u.banned_until is null or u.banned_until <= rate_now)
  ) into account_active;

  if not account_active then
    delete from public.story_prompt_requests r where r.user_id = caller;
    return pg_catalog.jsonb_build_object('allowed', false, 'reason', 'inactive');
  end if;

  delete from public.story_prompt_requests r
  where r.user_id = caller
    and r.created_at < rate_now - interval '48 hours';

  select count(*) into minute_count
  from public.story_prompt_requests r
  where r.user_id = caller
    and r.created_at > rate_now - interval '60 seconds';
  if minute_count >= minute_limit then
    return pg_catalog.jsonb_build_object('allowed', false, 'reason', 'minute');
  end if;

  select count(*) into daily_count
  from public.story_prompt_requests r
  where r.user_id = caller
    and r.created_at > rate_now - interval '24 hours';
  if daily_count >= daily_limit then
    return pg_catalog.jsonb_build_object('allowed', false, 'reason', 'daily');
  end if;

  insert into public.story_prompt_requests (user_id, created_at)
  values (caller, rate_now);

  return pg_catalog.jsonb_build_object('allowed', true);
end;
$$;
revoke all on function public.consume_story_prompt_quota() from public, anon, authenticated;
grant execute on function public.consume_story_prompt_quota() to authenticated;

-- Scheduled retention purge RPCs called from story-cleanup cron sweep.
create or replace function public.purge_expired_story_prompt_requests()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  deleted_rows integer;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' then
    raise exception 'Cleanup unavailable' using errcode = '42501';
  end if;

  delete from public.story_prompt_requests r
  where r.created_at < now() - interval '48 hours'
     or not exists (
       select 1 from auth.users u
       where u.id = r.user_id
         and u.deleted_at is null
         and (u.banned_until is null or u.banned_until <= now())
     );
  get diagnostics deleted_rows = row_count;
  return deleted_rows;
end;
$$;
revoke all on function public.purge_expired_story_prompt_requests() from public, anon, authenticated;
grant execute on function public.purge_expired_story_prompt_requests() to service_role;

create or replace function public.purge_old_mux_webhook_events()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  deleted_rows integer;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' then
    raise exception 'Cleanup unavailable' using errcode = '42501';
  end if;

  delete from public.mux_webhook_events e
  where e.processed_at < now() - interval '2160 hours';
  get diagnostics deleted_rows = row_count;
  return deleted_rows;
end;
$$;
revoke all on function public.purge_old_mux_webhook_events() from public, anon, authenticated;
grant execute on function public.purge_old_mux_webhook_events() to service_role;
