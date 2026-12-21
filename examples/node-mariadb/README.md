# Node.js + MariaDB / MySQL Example

Minimal write-heavy API suite running in parallel shards with ShardStack's `mariadb` provider (`app.build: null`, `migrate`, and `seed`).

Both spec files (`e2e/items-a.spec.mjs` and `e2e/items-b.spec.mjs`) concurrently insert the exact same unique slug (`conflict-item`), while `items-a.spec.mjs` also deletes all rows in its shard — proving full per-shard database isolation.

```sh
npm install
npx shardstack doctor
npx shardstack run --shards 2
```

To run the exact same example against MySQL instead of MariaDB, set `database: { provider: 'mysql', image: 'mysql:8.4' }` in `shardstack.config.mjs`.
