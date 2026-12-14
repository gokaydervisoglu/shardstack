import { test, expect } from '@playwright/test';

test.describe('search', () => {
  test('page answers', async ({ request }) => {
    const res = await request.get('/');
    expect(res.ok()).toBeTruthy();
  });

  test('page shows this shard\'s own Supabase address', async ({ request }) => {
    const html = await (await request.get('/')).text();
    expect(html).toContain(process.env.NEXT_PUBLIC_SUPABASE_URL!);
  });

  test('health reports the shard database address', async ({ request }) => {
    const body = await (await request.get('/api/health')).json();
    expect(body.supabaseUrl).toBe(process.env.NEXT_PUBLIC_SUPABASE_URL);
    await new Promise((r) => setTimeout(r, 300));
  });
});

test('search by tag', async () => {
  test.skip(!process.env.SEARCH_INDEX, 'needs a search index, not part of the local stack');
});
