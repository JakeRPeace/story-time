-- Phase 2 & Phase 3 lifecycle SQL tests (synthetic data only).
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
VALUES
  ('10000000-0000-4000-8000-000000000001', 'lifecycle-parent@example.com', now(), '{}'::jsonb, '{}'::jsonb),
  ('10000000-0000-4000-8000-000000000002', 'lifecycle-reader@example.com', now(), '{}'::jsonb, '{}'::jsonb),
  ('10000000-0000-4000-8000-000000000003', 'lifecycle-other-parent@example.com', now(), '{}'::jsonb, '{}'::jsonb)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.profiles (user_id, display_name)
VALUES
  ('10000000-0000-4000-8000-000000000001', 'Synthetic Parent'),
  ('10000000-0000-4000-8000-000000000002', 'Grandma Sample'),
  ('10000000-0000-4000-8000-000000000003', 'Other Parent')
ON CONFLICT (user_id) DO NOTHING;

INSERT INTO public.bookshelves (id, owner_id, child_name)
VALUES
  ('20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'Shelf A'),
  ('20000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', 'Shelf B'),
  ('20000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000003', 'Other Family Shelf');

INSERT INTO public.bookshelf_members (bookshelf_id, user_id, role, status)
VALUES
  ('20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'parent', 'active'),
  ('20000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', 'parent', 'active'),
  ('20000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000003', 'parent', 'active'),
  ('20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002', 'reader', 'removed'),
  ('20000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000002', 'reader', 'active');

INSERT INTO public.stories (id, created_by, story_type, title, media_provider, media_paths)
VALUES
  ('30000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002', 'personal', 'Shared Story', 'storage', ARRAY['20000000-0000-4000-8000-000000000001/30000000-0000-4000-8000-000000000001/0000.mp4']),
  ('30000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', 'personal', 'Solo Story', 'storage', ARRAY['20000000-0000-4000-8000-000000000001/30000000-0000-4000-8000-000000000002/0000.mp4']),
  ('30000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000002', 'personal', 'Other Family Story', 'storage', ARRAY['20000000-0000-4000-8000-000000000003/30000000-0000-4000-8000-000000000003/0000.mp4']);

INSERT INTO public.story_uploads (id, reader_id, bookshelf_id, submission_id)
VALUES
  ('30000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000001', 'sub-shared-story'),
  ('30000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', 'sub-solo-story');

INSERT INTO public.story_bookshelves (story_id, bookshelf_id)
VALUES
  ('30000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001'),
  ('30000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000002'),
  ('30000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000001'),
  ('30000000-0000-4000-8000-000000000003', '20000000-0000-4000-8000-000000000003');

-- Removed Reader profile remains readable to owning Parent while Story is active.
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"sub":"10000000-0000-4000-8000-000000000001","role":"authenticated"}';
DO $$
BEGIN
  IF NOT private.can_current_user_read_reader_profile('10000000-0000-4000-8000-000000000002') THEN
    RAISE EXCEPTION 'Owning Parent must read removed Reader profile for active Story attribution';
  END IF;
END $$;

-- Unlink Solo Story and verify list_my_removed_bookshelf_stories lists it for Parent.
DO $$
DECLARE
  removed_count integer;
BEGIN
  PERFORM public.unlink_story_from_bookshelf('30000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000001');
  SELECT count(*) INTO removed_count FROM public.list_my_removed_bookshelf_stories()
    WHERE story_id = '30000000-0000-4000-8000-000000000002'
      AND bookshelf_id = '20000000-0000-4000-8000-000000000001';
  IF removed_count <> 1 THEN
    RAISE EXCEPTION 'Expected unlinked Story in list_my_removed_bookshelf_stories';
  END IF;
  PERFORM public.restore_story_bookshelf_link('30000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000001');
END $$;

-- Delete Shelf A: Shared Story survives on Shelf B with storage_bookshelf_id intact; Solo Story tombstoned.
DO $$
BEGIN
  IF NOT public.delete_owned_bookshelf('20000000-0000-4000-8000-000000000001') THEN
    RAISE EXCEPTION 'delete_owned_bookshelf should return true';
  END IF;
END $$;

-- Inspect private cleanup records as the test owner after the authenticated RPC.
RESET ROLE;
DO $$
DECLARE
  shared_upload public.story_uploads%rowtype;
  solo_reason text;
BEGIN
  IF EXISTS (SELECT 1 FROM public.bookshelves WHERE id = '20000000-0000-4000-8000-000000000001') THEN
    RAISE EXCEPTION 'Shelf A should be deleted';
  END IF;
  SELECT * INTO shared_upload FROM public.story_uploads WHERE id = '30000000-0000-4000-8000-000000000001';
  IF shared_upload.id IS NULL OR shared_upload.bookshelf_id IS NOT NULL
     OR shared_upload.storage_bookshelf_id IS DISTINCT FROM '20000000-0000-4000-8000-000000000001' THEN
    RAISE EXCEPTION 'Shared upload must survive shelf deletion with immutable storage_bookshelf_id';
  END IF;
  SELECT reason INTO solo_reason FROM public.story_deletions WHERE story_id = '30000000-0000-4000-8000-000000000002';
  IF solo_reason IS DISTINCT FROM 'last_link_removed' THEN
    RAISE EXCEPTION 'Solo Story must be tombstoned as last_link_removed';
  END IF;
END $$;

RESET ROLE;
SET LOCAL ROLE service_role;
SET LOCAL request.jwt.claims = '{"role":"service_role"}';

-- Account deletion preserving Reader Stories snapshots reader_display_name before Auth delete.
DO $$
DECLARE
  summary jsonb;
  saved_name text;
  preserved_status text;
BEGIN
  summary := public.prepare_account_deletion('10000000-0000-4000-8000-000000000002', false);
  IF coalesce((summary ->> 'preservedStories')::integer, 0) < 1 THEN
    RAISE EXCEPTION 'Expected preserved Stories for ordinary Reader deletion';
  END IF;
  SELECT reader_display_name INTO saved_name FROM public.stories WHERE id = '30000000-0000-4000-8000-000000000003';
  IF saved_name IS DISTINCT FROM 'Grandma Sample' THEN
    RAISE EXCEPTION 'Expected reader_display_name snapshot on preserved Story';
  END IF;

  -- mark_story_deletion_failed preserves bytes_deleted when attempts < 10.
  UPDATE public.story_deletions SET status = 'bytes_deleted', attempts = 1
    WHERE story_id = '30000000-0000-4000-8000-000000000002';
  PERFORM public.mark_story_deletion_failed(
    (SELECT id FROM public.story_deletions WHERE story_id = '30000000-0000-4000-8000-000000000002'),
    'database_5xx'
  );
  SELECT status INTO preserved_status FROM public.story_deletions WHERE story_id = '30000000-0000-4000-8000-000000000002';
  IF preserved_status IS DISTINCT FROM 'bytes_deleted' THEN
    RAISE EXCEPTION 'mark_story_deletion_failed must preserve bytes_deleted status';
  END IF;

  -- claim_child_photo_deletions increments attempts and abandons at 20.
  INSERT INTO public.child_photo_deletions (id, bookshelf_id, child_id, photo_path, reason, attempts)
    VALUES ('40000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000003',
            '40000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000003/40000000-0000-4000-8000-000000000002/40000000-0000-4000-8000-000000000003.jpg',
            'replaced', 20);
  PERFORM public.claim_child_photo_deletions(10);
  SELECT status INTO preserved_status FROM public.child_photo_deletions WHERE id = '40000000-0000-4000-8000-000000000001';
  IF preserved_status IS DISTINCT FROM 'abandoned' THEN
    RAISE EXCEPTION 'Expected exhausted child photo deletion to be marked abandoned';
  END IF;
END $$;

RESET ROLE;
-- Simulate the Auth admin deletion that follows the preparation RPC.
DELETE FROM auth.users WHERE id = '10000000-0000-4000-8000-000000000002';
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.stories s
    JOIN public.story_uploads u ON u.id = s.id
    JOIN public.story_bookshelves sb ON sb.story_id = s.id
    WHERE s.id = '30000000-0000-4000-8000-000000000001'
      AND s.created_by IS NULL AND u.reader_id IS NULL
      AND s.reader_display_name = 'Grandma Sample'
      AND sb.bookshelf_id = '20000000-0000-4000-8000-000000000002'
      AND sb.removed_at IS NULL
  ) THEN
    RAISE EXCEPTION 'Auth deletion must preserve the shared Story, upload and attribution';
  END IF;
END $$;

ROLLBACK;
