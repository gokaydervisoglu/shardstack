import { expect, test } from '@playwright/test';

test('shard A sees seeded row and owns unique slug writes', async ({ request }) => {
  const health = await request.get('/health');
  expect(health.ok()).toBeTruthy();
  const healthJson = await health.json();
  expect(healthJson.ok).toBe(true);
  expect(healthJson.db).toBe('shardstack');
  expect(healthJson.shard).toBeTruthy();

  const initial = await (await request.get('/items')).json();
  expect(initial.items.map((i) => i.slug)).toContain('seeded-welcome');

  // Both spec files insert the exact same unique slug concurrently across shards.
  const created = await request.post('/items', { data: { slug: 'conflict-item', title: 'Written by spec A' } });
  expect(created.status()).toBe(201);

  const after = await (await request.get('/items')).json();
  const match = after.items.find((i) => i.slug === 'conflict-item');
  expect(match?.title).toBe('Written by spec A');

  // Destructive mutation must not affect the other shard.
  const cleared = await request.delete('/items');
  expect(cleared.ok()).toBeTruthy();
  expect((await (await request.get('/items')).json()).items).toEqual([]);
});
