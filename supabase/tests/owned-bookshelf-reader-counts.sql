-- Synthetic owned Bookshelf active Reader count RPC checks.
\set ON_ERROR_STOP on

BEGIN;

DO $$
DECLARE
  is_definer boolean;
  has_empty_path boolean;
BEGIN
  IF has_function_privilege('anon', 'public.list_owned_bookshelf_reader_counts()', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.list_owned_bookshelf_reader_counts()', 'EXECUTE') THEN
    RAISE EXCEPTION 'list_owned_bookshelf_reader_counts grants must allow authenticated only';
  END IF;

  SELECT p.prosecdef, (p.proconfig @> ARRAY['search_path=""'])
    INTO is_definer, has_empty_path
  FROM pg_proc p
  WHERE p.oid = 'public.list_owned_bookshelf_reader_counts()'::regprocedure;
  IF NOT coalesce(is_definer, false) OR NOT coalesce(has_empty_path, false) THEN
    RAISE EXCEPTION 'list_owned_bookshelf_reader_counts must be SECURITY DEFINER with empty search_path';
  END IF;
END $$;

-- Unauthenticated caller is denied.
SET LOCAL ROLE anon;
SET LOCAL request.jwt.claims = '{"role":"anon"}';
DO $$
BEGIN
  BEGIN
    PERFORM * FROM public.list_owned_bookshelf_reader_counts();
    RAISE EXCEPTION 'anon must not call list_owned_bookshelf_reader_counts';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

-- Parent sees active invited Reader count on owned Bookshelf ...010 (Reader ...002).
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000000001","role":"authenticated"}';
SET LOCAL request.jwt.claim.sub = '00000000-0000-4000-8000-000000000001';
DO $$
DECLARE
  cnt integer;
BEGIN
  SELECT active_reader_count INTO cnt
  FROM public.list_owned_bookshelf_reader_counts()
  WHERE bookshelf_id = '00000000-0000-4000-8000-000000000010';
  IF cnt IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'Expected 1 active Reader on owned Bookshelf ...010, got %', cnt;
  END IF;
END $$;

-- Invited Reader owns no Bookshelves and sees zero rows.
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000000002","role":"authenticated"}';
SET LOCAL request.jwt.claim.sub = '00000000-0000-4000-8000-000000000002';
DO $$
BEGIN
  IF (SELECT count(*) FROM public.list_owned_bookshelf_reader_counts()) <> 0 THEN
    RAISE EXCEPTION 'Non-owner Reader must see no owned Bookshelf counts';
  END IF;
END $$;

-- Another family's Parent cannot see ...010 counts.
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000000003","role":"authenticated"}';
SET LOCAL request.jwt.claim.sub = '00000000-0000-4000-8000-000000000003';
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.list_owned_bookshelf_reader_counts()
    WHERE bookshelf_id = '00000000-0000-4000-8000-000000000010'
  ) THEN
    RAISE EXCEPTION 'Other Parent must not see another family count';
  END IF;
END $$;

RESET ROLE;
RAISE NOTICE 'owned bookshelf reader counts: PASS';

ROLLBACK;
