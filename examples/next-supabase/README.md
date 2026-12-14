# Example: Next.js + Supabase + Playwright

A small app whose home page shows `NEXT_PUBLIC_SUPABASE_URL`. The tests check that every shard's
page shows its own Supabase address, which proves each shard got its own build and stack.

```sh
npm install
npx shardstack doctor
npx shardstack run --shards 2
```

Needs Docker and pulls the Supabase images on the first run.
