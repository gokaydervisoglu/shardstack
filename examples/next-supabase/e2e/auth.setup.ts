import { test, expect } from '@playwright/test';

// A setup project runs in every shard, because every shard has its own app and database.
test('app is up', async ({ request }) => {
  expect((await request.get('/')).ok()).toBeTruthy();
});
