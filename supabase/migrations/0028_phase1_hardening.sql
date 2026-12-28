-- Phase 1 hardening:
-- 1. public.list_owned_bookshelf_reader_counts() lets owning Parents count active
--    invited Readers per owned Bookshelf without broadening direct bookshelf_members SELECT RLS.
-- 2. private.sanitize_client_failure_text() additionally redacts JWTs, 64-hex tokens,
--    and phone numbers.
-- 3. public.report_client_failure() adds a global unauthenticated rate limit (300/hour)
--    so rotating random p_install_id UUIDs cannot exhaust database storage.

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
    where b.owner_id = caller
    group by b.id
    order by b.id;
end;
$$;

revoke all on function public.list_owned_bookshelf_reader_counts()
  from public, anon, authenticated;
grant execute on function public.list_owned_bookshelf_reader_counts()
  to authenticated;

comment on function public.list_owned_bookshelf_reader_counts() is
  'Returns active invited Reader counts for Bookshelves owned by auth.uid() without exposing individual Reader membership rows.';

create or replace function private.sanitize_client_failure_text(value text, max_len integer)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  cleaned text;
begin
  if value is null then
    return '';
  end if;
  cleaned := value;
  -- Drop URLs, emails, JWTs, 64-hex capability tokens, phone-like sequences, and absolute paths.
  -- Keep '-' at the end of character classes so it is literal, not a range.
  cleaned := regexp_replace(cleaned, '[[:alpha:]][[:alnum:].+-]*://[^[:space:]]+', '[redacted]', 'gi');
  cleaned := regexp_replace(cleaned, '[[:alnum:]._%+-]+@[[:alnum:].-]+', '[redacted]', 'gi');
  cleaned := regexp_replace(cleaned, 'eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]*)?', '[redacted]', 'g');
  cleaned := regexp_replace(cleaned, '\m[0-9a-f]{64}\M', '[redacted]', 'gi');
  cleaned := regexp_replace(cleaned, '(\+?[0-9][0-9 .()-]{7,}[0-9])', '[redacted]', 'g');
  cleaned := regexp_replace(cleaned, '(^|[[:space:]])(/[^[:space:]]+)', E'\\1[redacted]', 'g');
  cleaned := regexp_replace(cleaned, '[^[:print:][:space:]]', ' ', 'g');
  cleaned := btrim(cleaned);
  if char_length(cleaned) > max_len then
    cleaned := left(cleaned, max_len);
  end if;
  return cleaned;
end;
$$;

revoke all on function private.sanitize_client_failure_text(text, integer) from public, anon, authenticated;
grant execute on function private.sanitize_client_failure_text(text, integer) to service_role;

create or replace function public.report_client_failure(
  p_source text,
  p_phase text default null,
  p_code text default null,
  p_http_status integer default null,
  p_message text default null,
  p_platform text default null,
  p_app_version text default null,
  p_install_id uuid default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller uuid := auth.uid();
  rate_now timestamptz := now();
  recent_count bigint;
  global_anon_count bigint;
  hour_limit constant integer := 60;
  anon_global_hour_limit constant integer := 300;
  allowed_sources constant text[] := array[
    'library.remote',
    'library.local',
    'auth.load',
    'auth.refresh',
    'error_boundary',
    'unhandled.js',
    'unhandled.promise',
    'story.load',
    'story.media',
    'recording',
    'invite',
    'family',
    'mux',
    'other'
  ];
  source_value text := private.sanitize_client_failure_text(p_source, 64);
  phase_value text := nullif(private.sanitize_client_failure_text(p_phase, 64), '');
  code_value text := nullif(private.sanitize_client_failure_text(p_code, 64), '');
  message_value text := private.sanitize_client_failure_text(p_message, 200);
  platform_value text := nullif(private.sanitize_client_failure_text(p_platform, 16), '');
  version_value text := nullif(private.sanitize_client_failure_text(p_app_version, 32), '');
  event_id uuid;
begin
  if source_value is null or source_value = '' or not (source_value = any (allowed_sources)) then
    raise exception 'Unsupported failure source' using errcode = '22023';
  end if;

  if caller is null and p_install_id is null then
    raise exception 'Sign-in or install id required' using errcode = '42501';
  end if;

  if p_http_status is not null and (p_http_status < 100 or p_http_status > 599) then
    raise exception 'Invalid http status' using errcode = '22023';
  end if;

  if caller is not null then
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('client-failure:' || caller::text, 0));
    select count(*) into recent_count
    from public.client_failure_events e
    where e.actor_id = caller
      and e.at > rate_now - interval '60 minutes';
  else
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('client-failure-anon-global', 0));
    select count(*) into global_anon_count
    from public.client_failure_events e
    where e.actor_id is null
      and e.at > rate_now - interval '60 minutes';
    if global_anon_count >= anon_global_hour_limit then
      return null;
    end if;

    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('client-failure-install:' || p_install_id::text, 0));
    select count(*) into recent_count
    from public.client_failure_events e
    where e.install_id = p_install_id
      and e.at > rate_now - interval '60 minutes';
  end if;

  if recent_count >= hour_limit then
    return null;
  end if;

  insert into public.client_failure_events (
    actor_id, install_id, source, phase, code, http_status, message, platform, app_version
  ) values (
    caller, p_install_id, source_value, phase_value, code_value, p_http_status, message_value, platform_value, version_value
  )
  returning id into event_id;

  return event_id;
end;
$$;

revoke all on function public.report_client_failure(text, text, text, integer, text, text, text, uuid)
  from public, anon, authenticated;
grant execute on function public.report_client_failure(text, text, text, integer, text, text, text, uuid)
  to authenticated, anon;
