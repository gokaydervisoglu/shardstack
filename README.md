# shardstack

Run a Playwright E2E suite in parallel shards, where every shard has its **own throwaway Supabase
stack, its own app build and its own ports**. Shards never share a database, so tests that write data
can run side by side, and the result is checked before it is called green.

> Status: early development (`0.1.0-dev`). Not published to npm yet.

```
$ npx shardstack run
shardstack run 3a2h8cnl: 19 tests in 6 spec files, 3 shards
  shard 1: 7 tests, ~1m 45s, ports app 3101 / supabase 24011
  shard 2: 6 tests, ~1m 30s, ports app 3102 / supabase 24021
  shard 3: 6 tests, ~1m 30s, ports app 3103 / supabase 24031
[shard 1] database up 21s
[shard 1] app built 48s
...
✓ Green: 18 passed, 0 failed, 0 flaky, 1 skipped in 2m 10s
```

## What a run does

1. Lists the suite through Playwright and splits the spec files over the shards, longest first, using
   the durations recorded by earlier runs. Tests of one file stay in one shard.
2. For every shard, at the same time:
   - starts a Supabase stack with the CLI under its own project id, ports and Docker network (bound
     to 127.0.0.1), running your real `supabase/` migrations and seed;
   - builds the app with that shard's values (a Next build inlines `NEXT_PUBLIC_*`, so each shard
     needs its own build) into a separate folder;
   - starts the app on the shard's port and runs Playwright against it.
3. Checks the result: every planned test ran exactly once, skips have a reason, nothing unplanned
   ran, and no source file changed during the run.
4. Removes every stack, network, build folder and process it started, also after a failure or Ctrl-C.

Exit codes: `0` green, `1` tests failed, `2` the run itself can't be trusted (a shard didn't come up,
tests missing or run twice, a skip without a reason, files changed during the run, or it was stopped).

## Requirements

- Node.js 22.18 or newer
- Docker (Docker Desktop, OrbStack or Docker Engine)
- The Supabase CLI (`npm install --save-dev supabase`)
- `@playwright/test` 1.45 or newer
- Linux, macOS, or WSL2 on Windows. Native Windows is not tested yet.

## Setup

```sh
npm install --save-dev shardstack
npx shardstack init      # finds your app, supabase/ and Playwright config; shows every change first
npx shardstack doctor    # checks Docker, the CLI, the config and the machine
npx shardstack run
```

`init` writes:

| File | What |
| --- | --- |
| `shardstack.config.ts` | where things are, and the env each shard gets |
| `playwright.shard.config.ts` | `shardConfig(base)` around your own Playwright config |
| `next.config.*` | your export wrapped in `withShardBuild()` (Next apps) |
| `package.json` | a `test:e2e:parallel` script |
| `.gitignore` | `.shardstack/` and `.shardstack-build/` |

It creates new files without asking; changes to existing files need `--yes` or a `y` at the prompt.
`--dry-run` only shows the changes. Your own `playwright.config.ts` stays as it is, and `next dev` and
a plain `next build` behave exactly as before.

## Config

```ts
// shardstack.config.ts
import { defineConfig } from 'shardstack';

export default defineConfig({
  app: { dir: 'web' },                       // monorepo: the app lives in web/
  supabase: { dir: 'supabase' },
  playwright: { config: 'web/playwright.config.ts' },
  env: {
    NEXT_PUBLIC_SUPABASE_URL: '{supabase.url}',
    NEXT_PUBLIC_SUPABASE_ANON_KEY: '{supabase.anonKey}',
    SUPABASE_SERVICE_ROLE_KEY: '{supabase.serviceRoleKey}',
    NEXT_PUBLIC_SITE_URL: '{app.url}',
  },
});
```

`.ts`, `.mts`, `.mjs`, `.js` and `.json` config files are all accepted.

| Field | Default | |
| --- | --- | --- |
| `app.dir` | `.` | app folder |
| `app.framework` | `next` | `custom` runs `build`/`start` as written, with `{buildDir}` and `{port}` filled in |
| `app.build` | `next build` | |
| `app.start` | `next start --hostname 127.0.0.1 --port {port}` | must contain `{port}` |
| `app.readyPath` | `/` | answers below 500 once the app is up |
| `supabase.dir` | `supabase` | holds `config.toml` or `config.jsonc` (CLI 3), migrations and seed |
| `supabase.exclude` | studio, imgproxy, edge-runtime, logflare, vector, realtime | services shards don't start |
| `seed` | `null` | command run once per shard after its database is up |
| `ports` | app 3100, supabase 24000, step 10 | shard k: app `3100+k`, Supabase block `24000+10k` |
| `shards.max` | 8 | the machine may allow fewer, see `doctor` |
| `env` | `{}` | variables for each shard's app and tests, with placeholders |
| `safety.allowHosts` | 127.0.0.1, localhost, ::1 | a URL in a shard's env must point here |
| `safety.passEnv` / `forbidEnv` | `[]` | parent variables to pass / that must never be set |
| `skips` | `reason` | `reason`: `test.skip()` needs a reason. `file`: allowed skips listed in `shardstack.skips.json` |
| `temperatureGuard.maxC` | 100 | wait before building while the CPU is this hot (Linux; `0` turns it off) |
| `timeoutMin` | 60 | the whole run |

Placeholders: `{supabase.url}`, `{supabase.dbUrl}`, `{supabase.anonKey}`, `{supabase.serviceRoleKey}`,
`{supabase.publishableKey}`, `{supabase.secretKey}`, `{supabase.jwtSecret}`, `{supabase.mailUrl}`,
`{app.url}`, `{app.port}`, `{port}`, `{shard.index}`, `{shard.total}`, `{run.id}`. An unknown
placeholder is an error.

The parent environment is not passed to shards; only `PATH`, `HOME`, Docker and proxy variables and
the names in `safety.passEnv` are. This keeps production keys in your shell away from test servers.

## Commands

| | |
| --- | --- |
| `shardstack run` | `--shards <n>`, `--files login,billing`, `--dry-run` (list and plan only) |
| `shardstack doctor` | every check, the shard count the machine allows, leftovers of earlier runs |
| `shardstack clean` | removes stacks, networks, build folders and locks of runs that died |
| `shardstack init` | `--yes`, `--dry-run`, `--force`, `--no-next-wrap` |

Logs, the plan, each shard's Playwright report and a merged HTML report are kept in
`.shardstack/runs/<run>/` for the last five runs. Recorded test durations are in
`.shardstack/timings.json`.

## Writing tests for shards

- Use `baseURL` (`page.goto('/login')`) and env values, not fixed addresses like
  `http://localhost:3000`; `doctor` points these out.
- Projects that others depend on (`setup`, teardown) run in every shard, since every shard has its
  own database.
- Give every skip a reason: `test.skip(!process.env.STRIPE_KEY, 'needs Stripe test keys')`.

## Platform notes

| | |
| --- | --- |
| Linux | full support |
| macOS | supported; no CPU temperature reading, so the guard is off |
| Windows | use WSL2; native Windows has code paths (taskkill, junctions) but is not tested |

## Example

[`examples/next-supabase`](examples/next-supabase) is a small Next.js + Supabase app with a
Playwright suite set up for shardstack.

## License

MIT
