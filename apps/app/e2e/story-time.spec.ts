import { test, expect, SHELF_ID } from './fixtures';
import { apos } from './helpers/text';

const SECOND_SHELF_ID = 'cccccccc-0000-4000-8000-000000000012';

test('Story Time mode hides adult controls and exits with hold-to-exit button', async ({ mock, page, loginAs, gotoApp }) => {
  const storyId = 'eeeeeeee-0000-4000-8000-000000000901';
  mock.stories = [{
    id: storyId,
    bookshelf_id: SHELF_ID,
    created_by: 'bbbbbbbb-0000-4000-8000-000000000002',
    story_type: 'personal',
    title: 'Bedtime Synthetic Story',
    author: null,
    prompt: null,
    created_at: '2026-09-03T12:00:00.000Z',
  }];
  await loginAs('parent');
  await gotoApp(`/bookshelf/${SHELF_ID}`);
  await page.getByTestId('bookshelf-mode-story-time').click();
  await expect(page.getByTestId('story-time-exit-hold')).toBeVisible();
  await expect(page.getByTestId('bookshelf-readers')).toHaveCount(0);
  await expect(page.getByTestId('record-story')).toHaveCount(0);
  await page.getByTestId('story-time-exit-hold').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('bookshelf-mode-adult')).toBeVisible();
});

test('Parent can share an existing Story to another owned Bookshelf', async ({ mock, page, loginAs, gotoApp }) => {
  const storyId = 'eeeeeeee-0000-4000-8000-000000000902';
  mock.stories = [{
    id: storyId,
    bookshelf_id: SHELF_ID,
    bookshelf_ids: [SHELF_ID],
    created_by: 'bbbbbbbb-0000-4000-8000-000000000002',
    story_type: 'personal',
    title: 'Shareable Synthetic Story',
    author: null,
    prompt: null,
    created_at: '2026-09-03T12:00:00.000Z',
  }];
  await loginAs('parent');
  await gotoApp(`/story/${storyId}?bookshelfId=${SHELF_ID}`);
  await page.getByTestId('story-share-toggle').click();
  const targetButton = page.getByTestId(`story-share-target-${SECOND_SHELF_ID}`);
  await expect(targetButton).toBeVisible();
  await targetButton.click();
  await expect(page.getByText(apos("Added to Test Child B's Bookshelf."))).toBeVisible();
  await expect(targetButton).toBeDisabled();
});

test('Parent can delete an owned Bookshelf with inline confirmation', async ({ mock, page, loginAs, gotoApp }) => {
  await loginAs('parent');
  await gotoApp(`/settings/child/${SECOND_SHELF_ID}`);
  await page.getByTestId('delete-bookshelf-button').click();
  await expect(page.getByRole('heading', { name: apos("Delete Test Child B's Bookshelf?") })).toBeVisible();
  await page.getByTestId('confirm-delete-bookshelf').click();
  await expect(page).toHaveURL(/\/$/);
  expect(mock.shelves.some((shelf) => shelf.id === SECOND_SHELF_ID)).toBe(false);
});

test('Signed-in account can request deletion with optional Story deletion toggle', async ({ mock, page, loginAs, gotoApp }) => {
  await loginAs('reader');
  await gotoApp('/settings');
  await page.getByTestId('delete-account-button').click();
  await expect(page.getByRole('heading', { name: 'Delete your account?' })).toBeVisible();
  await page.getByTestId('delete-account-include-stories').click();
  await page.getByTestId('confirm-delete-account').click();
  await expect(page).toHaveURL(/\/$/);
  expect(mock.calls.some((call) => call.action === 'delete_account' && call.deleteMyStories === true)).toBe(true);
});
