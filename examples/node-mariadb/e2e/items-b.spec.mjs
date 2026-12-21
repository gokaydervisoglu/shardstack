import { expect, test } from '@playwright/test';

test('shard B is isolated from shard A mutations on the same unique slug', async ({ request }) => {
  const health = await request.get('/health');
  expect(health.ok()).toBeTruthy();
  const healthJson = await health.json();
  expect(healthJson.ok).toBe(true);
  expect(healthJson.db).toBe('shardstack');
  expect(healthJson.shard).toBeTruthy();

  const initial = await (await request.get('/items')).json();
  expect(initial.items.map((i) => i.slug)).toContain('seeded-welcome');

  // Same unique slug as items-a.spec.mjs; succeeds only when shards have separate databases.
  const created = await request.post('/items', { data: { slug: 'conflict-item', title: 'Written by spec B' } });
  expect(created.status()).toBe(201);

  const after = await (await request.get('/items')).json();
  const match = after.items.find((i) => i.slug === 'conflict-item');
  expect(match?.title).toBe('Written by spec B');
});
