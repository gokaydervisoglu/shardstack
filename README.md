# shardstack

> **Current release:** `shardstack@0.1.0` · **License:** MIT · **Node.js:** `>=22.18.0`  
> Türkçe dokümantasyon için [README.tr.md](README.tr.md)

Parallel E2E test orchestration with isolated Supabase instances, Playwright shards, and independent app builds.

## Table of Contents

- [What is ShardStack?](#what-is-shardstack)
- [How Parallel Orchestration Works](#how-parallel-orchestration-works)
- [Shard Isolation & Independent Builds](#shard-isolation--independent-builds)
- [Requirements & Installation](#requirements--installation)
- [Quick Start](#quick-start)
- [Playwright Integration](#playwright-integration)
- [Next.js Integration](#nextjs-integration)
- [Custom Frameworks (Non-Next.js)](#custom-frameworks-non-nextjs)
- [Configuration (`shardstack.config.ts`)](#configuration-shardstackconfigts)
- [Environment Variables & Safety](#environment-variables--safety)
- [CLI Commands](#cli-commands)
- [Example Project](#example-project)
- [Supported Features & Current Limitations](#supported-features--current-limitations)
- [License](#license)

## What is ShardStack?

Running write-heavy Playwright E2E suites against a single shared database forces serial execution or causes flaky cross-test interference. **ShardStack** solves this by giving every shard its **own throwaway local Supabase stack, its own app build, and its own isolated ports**. Shards never share a database or server, so tests that mutate data can safely run side by side, and every run is verified before being reported green.

```text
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

## How Parallel Orchestration Works

1. **Inventory & planning:** Lists the Playwright suite and distributes spec files across shards (longest first, using timings recorded in `.shardstack/timings.json`). Tests in the same spec file stay in the same shard.
2. **Parallel shard startup:** For each shard concurrently:
   - starts an isolated local Supabase stack via the Supabase CLI with its own project ID (`ss_<runId>_<index>`), port block, and Docker network (bound to `127.0.0.1`), running your repository's real `supabase/` migrations and seed;
   - builds the app with that shard's environment values into a dedicated build directory;
   - starts the app on the shard's port, waits for `app.readyPath`, and runs Playwright against it.
3. **Integrity verification:** Confirms every planned test ran once, skips have a reason, no unplanned tests ran, and no source file changed during the run.
4. **Automatic cleanup:** Removes every Supabase stack, Docker network, build folder, and process it started — including after failures or `Ctrl-C`.

**Exit codes:** `0` green, `1` test failures, `2` untrustworthy run (shard failed to start, missing/duplicate tests, unreasoned skip, source modified during run, or aborted).

## Shard Isolation & Independent Builds

- **Ports:** Shard `k` (1-based) gets app port `ports.app + k` (default `3101+`) and a dedicated 10-port Supabase block `ports.supabase + k * ports.step` (default `24010+`).
- **Supabase instances:** Each shard rewrites a throwaway copy of `supabase/config.toml` or `supabase/config.jsonc` / `config.json` (Supabase CLI 3) with its own `project_id`, ports, `site_url`, and local redirect URLs, while linking your real `migrations/` and `seed.sql`.
- **Independent builds:** Frameworks like Next.js inline `NEXT_PUBLIC_*` at build time, so each shard builds into its own directory under `.shardstack-build/`.
- **Logs & reports:** Run logs, `plan.json`, per-shard Playwright JSON/blob reports, and a merged HTML report are saved under `.shardstack/runs/<runId>/` (last 5 runs kept).

## Requirements & Installation

- **Node.js:** `>=22.18.0`
- **Docker:** Docker Engine, Docker Desktop, or OrbStack
- **Supabase CLI:** `>=2.0.0` (supports CLI 2 `config.toml` and CLI 3 `config.jsonc` / `config.json`)
- **Playwright:** `@playwright/test` `>=1.45`
- **OS:** Linux, macOS, or Windows via WSL2

```sh
npm install --save-dev shardstack
# or
pnpm add -D shardstack
```

## Quick Start

```sh
npx shardstack init      # detects app, supabase/, and Playwright config
npx shardstack doctor    # verifies Docker, Supabase CLI, config, and machine capacity
npx shardstack run       # runs the suite in parallel shards
```

`init` creates or updates:

| File | Purpose |
| --- | --- |
| `shardstack.config.ts` | Paths and per-shard environment variable templates |
| `playwright.shard.config.ts` | Wraps your base Playwright config with `shardConfig(base)` |
| `next.config.*` | Wraps your export with `withShardBuild()` (Next.js apps) |
| `package.json` | Adds a `test:e2e:parallel` script |
| `.gitignore` | Ignores `.shardstack/` and `.shardstack-build/` |

Your existing `playwright.config.ts`, `next dev`, and normal `next build` continue working unchanged.

## Playwright Integration

`playwright.shard.config.ts` wraps your existing Playwright config with `shardConfig(base)`:

```ts
import base from './playwright.config';
import { shardConfig } from 'shardstack/playwright';

export default shardConfig(base);
```

- Use `baseURL` (`page.goto('/login')`) and env vars instead of hardcoded `http://localhost:3000` addresses.
- Support projects (`dependencies` / `teardown`, such as `setup`) run in every shard because each shard has its own database.
- If your `setup` project writes `storageState` files, scope their path using `process.env.SHARDSTACK_OUTPUT_DIR` so parallel shards never overwrite each other's auth state.
- Give every `test.skip(...)` a reason string.

## Next.js Integration

Wrap your Next.js config export with `withShardBuild()` from `shardstack/next`:

```ts
import { withShardBuild } from 'shardstack/next';

export default withShardBuild(nextConfig);
```

Outside of `shardstack run`, `withShardBuild()` is a no-op so `next dev` and `next build` behave normally. During a shard run, it sets a per-shard `distDir` and isolated TypeScript config so parallel builds never collide.

## Custom Frameworks (Non-Next.js)

For non-Next.js apps, set `app.framework: 'custom'` and provide your own `build` and `start` commands with `{buildDir}` and `{port}` placeholders:

```ts
import { defineConfig } from 'shardstack';

export default defineConfig({
  app: {
    dir: '.',
    framework: 'custom',
    build: 'npm run build -- --outDir {buildDir}',
    start: 'npm run preview -- --host 127.0.0.1 --port {port}',
    readyPath: '/health',
  },
  supabase: { dir: 'supabase' },
  playwright: { config: 'playwright.config.ts' },
  env: {
    VITE_SUPABASE_URL: '{supabase.url}',
    VITE_SUPABASE_ANON_KEY: '{supabase.anonKey}',
  },
});
```

## Configuration (`shardstack.config.ts`)

`.ts`, `.mts`, `.mjs`, `.js`, and `.json` config files are supported.

```ts
import { defineConfig } from 'shardstack';

export default defineConfig({
  app: { dir: '.' },
  supabase: { dir: 'supabase' },
  playwright: { config: 'playwright.config.ts' },
  env: {
    NEXT_PUBLIC_SUPABASE_URL: '{supabase.url}',
    NEXT_PUBLIC_SUPABASE_ANON_KEY: '{supabase.anonKey}',
    SUPABASE_SERVICE_ROLE_KEY: '{supabase.serviceRoleKey}',
    NEXT_PUBLIC_SITE_URL: '{app.url}',
  },
});
```

| Field | Default | Description |
| --- | --- | --- |
| `app.dir` | `.` | Application directory (supports monorepos, e.g. `web`) |
| `app.framework` | `next` | `next` or `custom` |
| `app.build` | `next build` | Build command (`{buildDir}` supported in `custom` mode) |
| `app.start` | `next start --hostname 127.0.0.1 --port {port}` | Start command (must contain `{port}`) |
| `app.readyPath` | `/` | Path returning HTTP `< 500` when the app is ready |
| `supabase.dir` | `supabase` | Directory containing `config.toml` or `config.jsonc`, migrations, and seed |
| `supabase.exclude` | `studio, imgproxy, edge-runtime, logflare, vector, realtime` | Supabase services skipped per shard |
| `seed` | `null` | Optional command run once per shard after its database starts |
| `ports` | `app: 3100, supabase: 24000, step: 10` | Base ports and block step for shards |
| `shards.max` | `8` | Upper shard limit (bounded by machine capacity in `doctor`) |
| `env` | `{}` | Per-shard environment variables with placeholders |
| `safety.allowHosts` | `127.0.0.1, localhost, ::1` | Allowed hosts for URL values in shard env |
| `safety.passEnv` / `forbidEnv` | `[]` | Parent env allow-list / forbid-list |
| `skips` | `reason` | `reason` (every skip needs a reason) or `file` (`shardstack.skips.json`) |
| `temperatureGuard.maxC` | `100` | Pause builds if Linux CPU sensor reaches this temperature (`0` disables) |
| `timeoutMin` | `60` | Total run timeout in minutes |

## Environment Variables & Safety

Available placeholders in `env`:
- `{supabase.url}`, `{supabase.dbUrl}`, `{supabase.anonKey}`, `{supabase.serviceRoleKey}`, `{supabase.publishableKey}`, `{supabase.secretKey}`, `{supabase.jwtSecret}`, `{supabase.mailUrl}`
- `{app.url}`, `{app.port}`, `{port}`, `{shard.index}`, `{shard.total}`, `{run.id}`

Unknown placeholders fail fast before any shard starts. Parent shell environment variables are **not** forwarded to shards (only `PATH`, `HOME`, Docker/proxy vars, and `safety.passEnv`), preventing production keys in your shell from reaching test servers. Any URL in shard env pointing outside `safety.allowHosts` is rejected.

## CLI Commands

| Command | Options / Description |
| --- | --- |
| `shardstack run` | `--shards <n>`, `--files a,b`, `--dry-run` (plan only), `--cwd <dir>` |
| `shardstack doctor` | Checks Node.js, Docker, Supabase CLI, Playwright, config, machine capacity, and leftovers |
| `shardstack clean` | Removes leftover Docker stacks, networks, build folders, and locks from interrupted runs |
| `shardstack init` | `--yes`, `--dry-run`, `--force`, `--no-next-wrap` |

## Example Project

See [`examples/next-supabase`](examples/next-supabase) for a complete Next.js + Supabase + Playwright project configured for ShardStack.

## Supported Features & Current Limitations

**Supported:**
- Parallel shard orchestration (up to `shards.max`, bounded by CPU/RAM/disk/inotify limits)
- Supabase CLI 2 (`config.toml`) and CLI 3 (`config.jsonc` / `config.json`)
- Next.js (`withShardBuild`) and custom app frameworks (`app.framework: 'custom'`)
- Linux and macOS (with CPU temperature guard on Linux)

**Current limitations:**
- **Supabase + Playwright required:** ShardStack currently targets repositories using Supabase CLI and `@playwright/test`; non-Supabase databases or alternative E2E runners are not yet abstracted.
- **Native Windows:** Code paths exist, but native Windows is not yet tested — use WSL2 on Windows.
- **macOS CPU temperature guard:** No sensor reading on macOS; the temperature guard is disabled there.

## License

MIT — see [LICENSE](LICENSE).
