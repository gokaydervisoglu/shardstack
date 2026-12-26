# shardstack

[![Latest release](https://img.shields.io/github/v/release/gokaydervisoglu/shardstack?style=for-the-badge&label=Release&color=18181b)](https://github.com/gokaydervisoglu/shardstack/releases/latest)

> **License:** MIT · **Node.js:** `>=22.18.0`
>
> Türkçe dokümantasyon için [README.tr.md](README.tr.md)

Parallel E2E test orchestration with isolated per-shard databases (**Supabase**, **MariaDB**, or **MySQL**), Playwright shards, and independent app servers.

## Table of Contents

- [What is ShardStack?](#what-is-shardstack)
- [How Parallel Orchestration Works](#how-parallel-orchestration-works)
- [Database Providers](#database-providers)
- [Shard Isolation & Independent Builds](#shard-isolation--independent-builds)
- [Requirements & Installation](#requirements--installation)
- [Quick Start](#quick-start)
- [GitHub Action](#github-action)
- [Playwright Integration](#playwright-integration)
- [Next.js Integration](#nextjs-integration)
- [Custom Frameworks & Skipping Per-Shard Builds](#custom-frameworks--skipping-per-shard-builds)
- [Configuration (`shardstack.config.ts`)](#configuration-shardstackconfigts)
- [Environment Variables & Multi-Layer Safety](#environment-variables--multi-layer-safety)
- [CLI Commands](#cli-commands)
- [Example Projects](#example-projects)
- [Supported Features & Current Limitations](#supported-features--current-limitations)
- [License](#license)

## What is ShardStack?

Running write-heavy Playwright E2E suites against a single shared database forces serial execution or causes flaky cross-test interference. **ShardStack** solves this by giving every shard its **own throwaway local database instance, its own app server, and its own isolated ports**. Shards never share a database or server, so tests that mutate data can safely run side by side, and every run is verified before being reported green.

```text
$ npx shardstack run
shardstack run 3a2h8cnl: 19 tests in 6 spec files, 3 shards
  shard 1: 7 tests, ~1m 45s, ports app 3101 / mariadb 33101
  shard 2: 6 tests, ~1m 30s, ports app 3102 / mariadb 33102
  shard 3: 6 tests, ~1m 30s, ports app 3103 / mariadb 33103
[shard 1] database up 6s
[shard 1] migrated 1s
[shard 1] seeded 0s
[shard 1] app up 1s
...
✓ Green: 18 passed, 0 failed, 0 flaky, 1 skipped in 42s
```

## How Parallel Orchestration Works

1. **Inventory & planning:** Lists the Playwright suite and distributes spec files across shards (longest first, using timings recorded in `.shardstack/timings.json`). Tests in the same spec file stay in the same shard.
2. **Parallel shard startup:** For each shard concurrently:
   - starts an isolated local database (`supabase`, `mariadb`, or `mysql`) with its own project ID (`ss_<runId>_<index>`), allocated port(s), and loopback-only Docker network (`127.0.0.1`);
   - verifies resolved shard environment variables against multi-layer database safety checks;
   - optionally runs `migrate` and `seed` commands against that shard's database;
   - builds the app into a dedicated build directory (or skips per-shard builds when `app.build: null` in `custom` mode);
   - starts the app on the shard's port, waits for `app.readyPath`, and runs Playwright against it.
3. **Integrity verification:** Confirms every planned test ran once, skips have a reason, no unplanned tests ran, and no source file changed during the run.
4. **Automatic cleanup:** Removes every database stack/container, Docker network, volume, build folder, and process it started — including after failures or `Ctrl-C`.

**Exit codes:** `0` green, `1` test failures, `2` untrustworthy run (shard failed to start, missing/duplicate tests, unreasoned skip, source modified during run, abort, or incomplete cleanup by default).

## Database Providers

ShardStack uses a unified `database` provider interface (zero external runtime dependencies):

### Supabase (default)
```ts
import { defineConfig } from 'shardstack';

export default defineConfig({
  app: { dir: '.' },
  database: { provider: 'supabase', dir: 'supabase' }, // or legacy: supabase: { dir: 'supabase' }
  playwright: { config: 'playwright.config.ts' },
  env: {
    NEXT_PUBLIC_SUPABASE_URL: '{supabase.url}',
    NEXT_PUBLIC_SUPABASE_ANON_KEY: '{supabase.anonKey}',
    SUPABASE_SERVICE_ROLE_KEY: '{supabase.serviceRoleKey}',
    NEXT_PUBLIC_SITE_URL: '{app.url}',
  },
});
```
Existing `supabase: { ... }` and `ports.supabase` configs remain supported without migration; note that the stricter database safety checks (such as shard port binding and unshadowed `.env*` scanning) also apply to Supabase runs.

### MariaDB & MySQL
```ts
import { defineConfig } from 'shardstack';

export default defineConfig({
  app: {
    dir: 'server',
    framework: 'custom',
    build: null, // skip per-shard builds when app is prebuilt or runtime-configured
    start: 'node dist/server.js --port {port}',
    readyPath: '/health',
  },
  database: {
    provider: 'mariadb', // or 'mysql'
    image: 'mariadb:11.4', // defaults: 'mariadb:11.4' | 'mysql:8.4'
    tmpfs: true,
    // initDir: 'db/init', // optional read-only /docker-entrypoint-initdb.d mount
  },
  migrate: 'npx prisma migrate deploy',
  seed: 'node scripts/seed.mjs',
  playwright: { config: 'tests/playwright.config.ts' },
  env: {
    DATABASE_URL: '{db.url}',
    APP_URL: '{app.url}',
  },
});
```

Each MySQL/MariaDB shard runs in its own Docker container bound strictly to `127.0.0.1:<port>`, with ephemeral cryptographically random credentials passed via container process environment (never CLI arguments), optional `tmpfs` storage, TCP readiness verification, and label-scoped cleanup (`dev.shardstack.project`).

## Shard Isolation & Independent Builds

- **Ports:** Shard `k` (1-based) gets app port `ports.app + k` (default `3101+`) and database port(s) allocated by the active provider (default `24010+` 10-port blocks for Supabase, `33101+` single ports for MariaDB/MySQL).
- **Independent builds:** Frameworks like Next.js inline `NEXT_PUBLIC_*` at build time, so each shard builds into its own directory under `.shardstack-build/`. For runtime-configured Node/API servers, set `app.framework: 'custom'` and `app.build: null` to skip redundant per-shard builds.
- **Monorepo support:** `@playwright/test` is resolved across the Playwright config directory, `app.dir`, and the repository root.
- **Logs & reports:** Run logs, `plan.json`, per-shard Playwright JSON/blob reports, and a merged HTML report are saved under `.shardstack/runs/<runId>/` (last 5 runs kept).

## Requirements & Installation

- **Node.js:** `>=22.18.0`
- **Docker:** Docker Engine, Docker Desktop, or OrbStack
- **Supabase CLI:** `>=2.0.0` (only when using the `supabase` provider)
- **Playwright:** `@playwright/test` `>=1.45`
- **OS:** Linux, macOS, or Windows via WSL2

```sh
npm install --save-dev shardstack
# or
pnpm add -D shardstack
```

## Quick Start

```sh
npx shardstack init                          # auto-detects Supabase, Prisma MySQL/MariaDB or Compose
npx shardstack init --provider mariadb       # or explicitly pick supabase | mariadb | mysql
npx shardstack doctor                        # verifies Docker, provider setup, safety, and machine capacity
npx shardstack run                           # runs the suite in parallel shards
```

`init` creates or updates:

| File | Purpose |
| --- | --- |
| `shardstack.config.ts` | Paths, database provider, and per-shard environment variable templates |
| `playwright.shard.config.ts` | Wraps your base Playwright config with `shardConfig(base)` |
| `next.config.*` | Wraps your export with `withShardBuild()` (Next.js apps) |
| `package.json` | Adds a `test:e2e:parallel` script |
| `.gitignore` | Ignores `.shardstack/` and `.shardstack-build/` |

Your existing `playwright.config.ts`, `next dev`, and normal `next build` continue working unchanged.

## GitHub Action

Add this job to an existing workflow for a configured project with `shardstack@0.4.0` in its npm lockfile. Use a GitHub-hosted Linux runner or a trusted self-hosted Linux runner with Bash and Docker. Install the browsers your project uses and the Supabase CLI if needed. No KVM or benchmark setup is required.

```yaml
jobs:
  e2e:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '24'
      - run: npm ci
      - run: npx playwright install --with-deps chromium
      - uses: gokaydervisoglu/shardstack@action-v1.0.0
        id: tests
        with:
          shards: '3'
```

The Action runs the local CLI and writes a GitHub Job Summary. For a subdirectory, set `working-directory` and run dependency setup there too. Use `install: 'true'` to let the Action run `npm ci` if dependencies are not already installed. Set `out-dir` to match a custom `outDir`. The optional `files` input takes comma-separated spec names.

Outputs include `exit-code`, `run-id`, `summary-path`, and, when available, `report-path` and `shard-report` (shard metrics JSON). Files stay on the runner unless uploaded separately. On dedicated Linux runners, `sample-host: 'true'` adds `host-report` with system-wide CPU and memory measurements.

To persist validated timing history across clean CI checkouts (#36), enable the opt-in `timing-cache` input (scopes entries by repository, suite, runner profile and schema version; rotates keys; saves only verified measurements; never caches reports, logs or secrets; blocks untrusted fork / `pull_request_target` writes; test names appear in cached timing keys):

```yaml
      - uses: gokaydervisoglu/shardstack@action-v1.0.0 # or newer Action release containing timing-cache
        with:
          shards: '3'
          timing-cache: 'true'
          # Self-hosted persistent directory (skips actions/cache):
          # timing-cache-dir: /var/cache/shardstack-timings
          # Optional capacity profile override:
          # timing-cache-profile: self-hosted-4cpu
          # Set timing-cache: 'false' to disable, or 'restore-only' to read without saving.
```

> **Note:** Action releases are versioned independently from npm CLI releases. Set `timing-cache-save: 'never'` or `timing-cache: 'false'` if you prefer stateless runs.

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

Guard `shardstack/next` behind `process.env.SHARDSTACK_BUILD_DIR` so production builds without `devDependencies` (and without `shardstack` installed) load your original config unchanged (`shardstack init` writes this automatically):

```ts
// next.config.ts (compiled to CommonJS by Next.js)
import type { NextConfig } from 'next';

const nextConfig: NextConfig = { reactStrictMode: true };

export default process.env.SHARDSTACK_BUILD_DIR
  ? async (phase: string, ctx: unknown) => {
      const pkg = 'shardstack/next';
      const { withShardBuild } = await import(pkg);
      const wrapped = withShardBuild(nextConfig);
      return typeof wrapped === 'function' ? wrapped(phase, ctx) : wrapped;
    }
  : nextConfig;
```

For CommonJS (`next.config.cjs`), use `process.env.SHARDSTACK_BUILD_DIR ? require('shardstack/next').withShardBuild(nextConfig) : nextConfig`. For ESM (`next.config.mjs`), use the same async function with `await import('shardstack/next')`. Static top-level imports still work when `shardstack` is installed, though `shardstack doctor` warns that production builds without devDependencies may fail. Outside of `shardstack run`, the config is completely unchanged; during a shard run, each shard gets its own `distDir` and isolated TypeScript config.

## Custom Frameworks & Skipping Per-Shard Builds

For non-Next.js apps, set `app.framework: 'custom'` and provide your own `build` and `start` commands with `{buildDir}` and `{port}` placeholders, or set `app.build: null` if your server is prebuilt or needs no per-shard build:

```ts
import { defineConfig } from 'shardstack';

export default defineConfig({
  app: {
    dir: '.',
    framework: 'custom',
    build: null,
    start: 'node server.mjs --port {port}',
    readyPath: '/health',
  },
  database: { provider: 'mariadb' },
  migrate: 'node scripts/migrate.mjs',
  seed: 'node scripts/seed.mjs',
  playwright: { config: 'playwright.config.ts' },
  env: {
    DATABASE_URL: '{db.url}',
    APP_URL: '{app.url}',
  },
});
```

## Configuration (`shardstack.config.ts`)

`.ts`, `.mts`, `.mjs`, `.js`, and `.json` config files are supported.

| Field | Default | Description |
| --- | --- | --- |
| `name` | `null` | Optional stable project display name shown in `shardstack monitor` (inert metadata; falls back to directory basename with parent disambiguation) |
| `app.dir` | `.` | Application directory (supports monorepos, e.g. `server` or `web`) |
| `app.framework` | `next` | `next` or `custom` |
| `app.build` | `next build` | Build command (`{buildDir}` supported in `custom` mode), or `null` in `custom` mode to skip per-shard builds |
| `app.start` | `next start --hostname 127.0.0.1 --port {port}` | Start command (must contain `{port}`) |
| `app.readyPath` | `/` | Path returning HTTP `< 500` when the app is ready |
| `database` | `{ provider: 'supabase', ... }` | Database provider config (`supabase`, `mariadb`, or `mysql`) |
| `supabase` | `{ dir: 'supabase', ... }` | Backwards-compatible shorthand for `database: { provider: 'supabase', ... }` |
| `preflight` | `null` | Optional once-per-run command (or array of commands) run before starting any shard database or build (e.g. `npx tsc --noEmit`) |
| `migrate` | `null` | Optional command run once per shard after database startup and before `seed` |
| `seed` | `null` | Optional command run once per shard after database (and `migrate`) startup |
| `ports` | `app: 3100, database: 24000 (supabase) / 33100 (mysql/mariadb), autoReplan: false` | Base ports, step (`ports.supabase` kept as alias), and optional automatic replanning for unpinned port groups |
| `network.poolCapacity` | `null` | Optional known Docker bridge network pool size (otherwise reported as unknown unless exposed by Docker) |
| `network.reuse` | `false` | Opt-in reusable per-slot, per-OS-user loopback-bound bridge networks (`shardstack-<owner>-<port>`) to avoid host IP address churn across runs; remove idle ones with `shardstack clean --networks` |
| `network.subnetPool` | `null` | Optional explicit IPv4 CIDR pool (`{ base: '10.220.0.0/16', size: 24 }`) for ShardStack-created networks |
| `supabase.auth` | `{ redirectMode: 'preserve', originMap: {}, adaptEmailTemplates: true }` | Redirect wildcard/origin fidelity (`'preserve'` or `'legacy'`), explicit origin mappings, and isolated email template/subject adaptation |
| `shards.max` | `8` | Upper shard limit (bounded by machine capacity and known Docker network capacity in `doctor`) |
| `shards.setupConcurrency` | `null` | Optional cap on concurrent shard setup phases (`1..32`, or `null` for unlimited) |
| `shards.reserve.networks` | `2` | Docker bridge network headroom reserved when pool capacity is known |
| `scheduler` | `{ mode: 'independent', waitTimeoutSec: 600 }` | Host coordination across concurrent repositories (`independent`, `exclusive`, or `shared`) |
| `dockerTracking.allowCleanup` | `false` | Opt-in cleanup of test-created Docker resources registered via `trackDockerResource(..., { mode: 'cleanup' })` (default is observe-only) |
| `env` | `{}` | Per-shard environment variables with placeholders |
| `safety.allowHosts` | `127.0.0.1, localhost, ::1` | Allowed hosts for URL/DSN/host values in shard env |
| `safety.passEnv` / `forbidEnv` | `[]` | Parent env allow-list / forbid-list |
| `skips` | `reason` | `reason` (every skip needs a reason) or `file` (`shardstack.skips.json`) |
| `temperatureGuard.maxC` | `100` | Pause builds if Linux CPU sensor reaches this temperature (`0` disables) |
| `timeoutMin` | `60` | Total run timeout in minutes |
| `strictCleanup` | `true` | Incomplete database or service cleanup returns exit code 2. Set to `false` to keep the test exit code and warn instead. |
| `failFastSetup` | `true` | Stop queued/in-flight sibling shard setups after the first fatal setup error (ordinary test assertion failures continue) |

### Ports, Docker networks, host scheduling and reliability

- **Active port preflight & range overlap warnings:** Both `doctor` and `run` probe all active app, database, Supabase (accounting for `exclude` and disabled services) and published sidecar ports before any DB or build starts. DB-only mode (`app.start: null`) skips app port checks. Ports overlapping the host's probed ephemeral or reserved ranges produce a warning without assuming a universal Linux threshold. Pinned `ports.*` values are always honored; unpinned default blocks can automatically replan when `ports.autoReplan: true` or `scheduler.mode: 'shared'`. App readiness also verifies listener process-tree ownership so a post-preflight bind race with an unrelated server cannot pass readiness.
- **Docker network capacity & pre-allocation rollback:** `doctor` reports per-shard network demand (0, 1 or 2 bridge networks per shard, including Supabase CLI networks and `network.internal`), known constraints (existing bridge networks, active reservations, `shards.reserve.networks` headroom) and unknown pool capacity separately without creating networks. Automatic shard plans explain capacity reductions; explicit `--shards` requests are never silently reduced and `isolateNetwork` is never silently disabled. Before DB startup, ShardStack pre-allocates owned networks and rolls back only its own networks if address pool exhaustion occurs partway through.
- **Host coordination (`scheduler`):** Defaults to `independent` (no cross-repo blocking). Opt in to `exclusive` (one coordinated run at a time in FIFO order with bounded `waitTimeoutSec`) or `shared` (atomic admission of CPU, RAM, Docker networks and ports, automatically replanning unpinned ports around active runs). Coordination is scoped by **OS user**, **temporary directory (`TMPDIR`)**, and **Docker engine/context** (or an explicit `scheduler.scope` under the same OS user). `shardstack monitor` displays waiting reasons and effective allocations read-only.
- **Race-safe locks, shared preflight & cancellation:** Output locks (`outDir`) stay held until after `timings.json`, `summary.json`, `last-run.json` and pruning complete, with atomic stale-lock takeover (handling PID reuse and partial writes) and a separate canonical `app.dir` mutation lock (serializing custom `outDir`s sharing one app directory while keeping distinct worktrees independent). Optional `preflight` runs once before any DB/build; `failFastSetup` stops redundant sibling setup on fatal setup errors while ordinary test failures continue; `SIGINT`, `SIGTERM` and timeouts propagate cleanly through provider commands, readiness waits, builds, test runners and the GitHub Action while preserving teardown.

### Timing, observability, tracked Docker resources and diagnostics

- **Hook-inclusive `node-test` timings & partial timing retention:** The `node-test` reporter prefers verified per-file `test:summary` durations (capturing top-level `before`/`after` and nested hooks without double counting) and stores measurement semantics in `.shardstack/timings-meta.json` alongside legacy-compatible `timings.json`. When one shard loses its report or fails integrity checks, the run still exits `2`, while verified passing measurements from healthy sibling shards can update history without pruning absent, failed, interrupted or filtered keys. Global aborts, source drift, duplicate keys and misattributed shards remain blocked.
- **Per-phase metrics:** `summary.json`, `status.json`, and GitHub Action `shard-metrics.json` persist per-phase timings (`db`, `services`, `migrate`, `seed`, `build`, `app_start`, `test`, `cleanup`), keeping CLI wall time, parallel phase wall time (interval union) and cumulative summed shard work separate, marking provider-combined steps (`combined: true` for Supabase DB startup) and distinguishing skipped stages (`null`) from `0 ms` runs.
- **Monitor file progress & stable project names:** For `node-test` suites, `shardstack monitor` displays completed files over planned files (`filesCompleted/filesPlanned`) separately from observed test counts without mixing units. Set `name` in `shardstack.config.*` to label nested workspaces consistently across interactive, `--once`, `--json`, and `--jsonl` views (unset names automatically disambiguate colliding basenames using parent segments). Display names are strictly inert and never affect locks, `--cwd` filtering, or cleanup.
- **Explicit tracking of test-created Docker resources:** Test code can register extra containers, networks or volumes using `trackDockerResource({ kind, id, mode })` from `'shardstack'` (or by appending JSON lines to `process.env.SHARDSTACK_DOCKER_TRACK_FILE`). Observe-only entries (`mode: 'observe'`, default) contribute deduplicated resource metrics in `shardstack monitor` and are never deleted. Opt-in teardown/crash cleanup requires BOTH `dockerTracking: { allowCleanup: true }` and `mode: 'cleanup'`, plus live `docker inspect` verification of immutable ID/timestamp or ShardStack ownership labels. Shared networks attached to foreign containers, unregistered resources, Docker images/build caches, external host processes and host files outside shard directories remain the project's responsibility to clean up.
- **Non-binding failure diagnostics:** Failed tests and flaky retries attach conservative diagnostic metadata (`assertion`, `timeout`, `browser`, `network`, `db`, `resource`, `setup`, `unknown`) and retain earlier failed retry evidence (`priorFailures`) without hiding failures, changing exit codes, or auto-retrying. Public Action metrics export only aggregate numeric category counts — never raw error messages.

### Test results and cleanup

- The `node-test` runner plans and times **files**. The verdict and progress count **individual tests**. A planned file with no tests, including one excluded by a name filter, yields `NODE_NO_TESTS` and exit code 2. Authorized skips count as tests. TODOs are reported separately and need no skip approval.
- With `skips: 'reason'`, supply a reason for each skip, including in files with passing tests. With `skips: 'file'`, map each approved key to a nonblank string in `shardstack.skips.json`. Copy the key from the output, for example `node-test|cart.test.mjs|case:cart › checkout#2` for the second occurrence. The legacy `node-test|cart.test.mjs|cart.test.mjs` approves every skip in that file. Stale entries are checked against the full inventory before file selection. Dynamic Node titles can only be checked for file existence.
- Exit code 2 leaves timing history unchanged. With ordinary test failures (exit code 1), passed plan entries can still update their timings.
- For `CLEANUP_INCOMPLETE`, inspect `cleanupFailed` in `summary.json` and run `npx shardstack clean`. Automatic Supabase cleanup needs a private ownership record for the same user, temporary registry and Docker engine, with no live owner. Inspect unverified resources, including leftovers from older releases, manually.

### Supabase configuration

ShardStack validates the rewrite before starting a database and edits only the shard copy. Missing `api` and `db` tables get shard-specific ports. An existing `auth` section gets a `site_url` if missing. TOML supports bare keys, ordinary tables, single-line strings, decimal numbers, booleans and arrays spanning multiple lines. Unsupported syntax such as inline tables or multiline strings stops the run. Use a supported subset or a single `config.jsonc` or `config.json` with a compatible CLI.

- **Redirect fidelity (`supabase.auth.redirectMode`):** Defaults to `'preserve'`, keeping wildcard syntax (`*`, `**`, escapes), queries, fragments, empty lists and distinct unmapped local ports intact without appending `/**`. Use `supabase: { auth: { redirectMode: 'legacy' } }` if migrating consumers that depended on the old catch-all.
- **Explicit origin mapping & email templates (`supabase.auth.originMap`, `adaptEmailTemplates`):** Prefer native Go template variables (`{{ .SiteURL }}`, `{{ .RedirectTo }}`) when possible. When templates or subjects compare against or link to fixed local origins, ShardStack rewrites configured origins in private copies under `<workdir>/supabase/.shardstack-templates/` (never modifying sources or writing through symlinks, and rejecting paths/symlinks escaping the project root). Use `originMap` (e.g. `{ 'http://127.0.0.1:3001': '{service.admin.url}' }`) for multi-origin apps.

### Reusable shard networks & Docker 28+ isolated gateways

- Set `network: { reuse: true }` (opt-in) to reuse idle, owner-scoped, loopback-bound bridge networks (`shardstack-<owner>-<port>`) across runs so host browsers (e.g. Chrome on Linux) do not drop connections from repeated bridge IP churn (`ERR_NETWORK_CHANGED`). Occupied networks or networks with mismatched ownership/binding are refused before provisioning. Teardown and plain `shardstack clean` keep reusable networks; run `npx shardstack clean --networks` to remove idle ones.
- Air-gapped `--internal` networks automatically set `com.docker.network.bridge.gateway_mode_ipv4=isolated` on Docker 28+ (no host IP address added), falling back cleanly on older engines.
- Use `network: { subnetPool: { base: '10.220.0.0/16', size: 24 } }` to allocate non-overlapping subnets explicitly when persistent networks exhaust Docker's default pool.

## Environment Variables & Multi-Layer Safety

Available placeholders in `env`, `migrate`, `seed`, `app.build`, and `app.start`:
- Generic database: `{db.url}`, `{db.host}`, `{db.port}`, `{db.name}`, `{db.user}`, `{db.password}`, `{db.rootPassword}` (for MySQL/MariaDB), `{db.container}`, `{db.network}`
- Internal network & sidecars: `{network.internal}`, `{service.<name>.container}`, `{service.<name>.port}`, `{service.<name>.url}`
- Test runners: defaults to `runner: { type: 'playwright' }`; also supports `{ type: 'node-test', dir, pattern, concurrency }` and `{ type: 'command', command, dir, pattern }` (with optional `app.start: null` for DB-only suites)
- Supabase: `{supabase.url}`, `{supabase.dbUrl}`, `{supabase.anonKey}`, `{supabase.serviceRoleKey}`, `{supabase.publishableKey}`, `{supabase.secretKey}`, `{supabase.jwtSecret}`, `{supabase.mailUrl}`
- Shard, app & output paths: `{app.url}`, `{app.port}`, `{port}`, `{buildDir}`, `{shard.index}`, `{shard.total}`, `{run.id}`, `{run.dir}`, `{shard.dir}`, `{shard.outputDir}` (`.../shard-<n>/artifacts`, created before shard steps and also exported as `SHARDSTACK_RUN_DIR`, `SHARDSTACK_SHARD_DIR`, `SHARDSTACK_SHARD_OUTPUT_DIR`; dry checks resolve paths without creating directories; control files remain separate in `{shard.dir}`)

ShardStack enforces multiple independent safety layers to prevent accidental connections to a live or developer database:
1. **Local Docker engine verification:** Rejects non-local `DOCKER_HOST` and remote Docker contexts (`ssh://`, remote `tcp://`), and confirms the shard's `127.0.0.1:<port>` loopback endpoint speaks the MySQL/MariaDB protocol before running migrations or tests.
2. **Effective child environment & command validation:** Parent shell variables are never forwarded whole. Both `config.env` and any user-forwarded `safety.passEnv` values (plus expanded `migrate`, `seed`, `app.build`, and `app.start` commands) are validated before running.
3. **Structural URI, DSN, and split-variable parsing:** Parses `mysql://`, `mysql2://`, `mariadb://`, `postgres://`, `postgresql://`, `jdbc:*`, `@tcp(...)` / `@unix(...)`, key=value DSNs, query parameters (`?socket=`, `?host=`, `?port=`), multi-host authorities, and split variables (`DB_HOST`, `MYSQL_HOST`, `PGHOSTADDR`, `DB_PORT`, `MYSQL_TCP_PORT`, `MYSQL_UNIX_PORT`, `PGSERVICE`). Malformed database URLs fail closed.
4. **Shard port binding verification:** Loopback alone (`127.0.0.1`) is not enough (e.g., local MariaDB or an SSH tunnel on `127.0.0.1:3306`). Database targets must specify an explicit port matching that shard's allocated database port(s), and split DB host variables require an explicit companion port variable.
5. **`.env*` leakage guard:** Scans `.env`, `.env.local`, `.env.development*`, `.env.test*`, and `.env.production*` across the repository root, `app.dir`, and Playwright config directory for unshadowed database variables, failing closed if an existing `.env*` file is unreadable (without printing secret values).
6. **Container, network, credential, and cleanup isolation:** MySQL/MariaDB containers run with `--init`, `--security-opt no-new-privileges:true`, `--cap-drop ALL` (with minimal required entrypoint capabilities), bind strictly to `127.0.0.1` (verified via `docker inspect` after startup with fail-safe rollback), receive per-shard random passwords via process env (not CLI argv), verify app/DB ports are free before starting, store run state with owner-only permissions (`0700`/`0600`, per-UID registry), and scope stale cleanup by ShardStack's `dev.shardstack.managed=true`, `dev.shardstack.owner`, and `dev.shardstack.project` labels.

> **Trust boundary:** `migrate`, `seed`, `app.build`, `app.start`, `database.initDir` SQL scripts, and your application/test code are trusted code executed on your machine. Prefer reading database credentials from `env` variables rather than embedding them in command arguments.

## CLI Commands

| Command | Options / Description |
| --- | --- |
| `shardstack run` | `--shards <n>`, `--files a,b`, `--workers <file>`, `--scheduler independent\|exclusive\|shared`, `--wait-timeout <sec>`, `--dry-run` (plan only), `--cwd <dir>` |
| `shardstack monitor` | Observe runs for the current OS user. Output options `--once`, `--json`, `--jsonl` |
| `shardstack doctor` | Checks Node.js, Docker, provider tools/files, safety, Playwright, machine capacity, and leftovers |
| `shardstack clean` | `--networks` (also remove idle reusable slot networks owned by this user); removes leftover Docker stacks/containers, networks, volumes, build folders, and locks from interrupted runs across all providers |
| `shardstack init` | `--provider supabase\|mariadb\|mysql`, `--yes`, `--dry-run`, `--force`, `--no-next-wrap` |

### Distributed workers (MVP, `#11`)

Run a single suite across multiple trusted Linux hosts (for example, 4 shards locally and 8 shards on a remote VM) over persistent OpenSSH stdio streams with zero additional npm dependencies and zero exposed ports:

```json
{
  "workers": [
    { "id": "local", "transport": "local", "maxShards": 4 },
    { "id": "remote", "transport": "ssh", "host": "test-vm", "workspace": "/srv/project", "maxShards": 8 }
  ]
}
```

```sh
npx shardstack run --workers workers.json
```

**MVP guarantees & boundaries:**
- Global shard identity (`ss_<runId>_<index>`, `SHARDSTACK_SHARD_INDEX`) is decoupled from each host's local port/slot layout (`slotIndex: 1..K_w`), so distinct hosts can use the same local ports without conflict.
- Pre-provisioned clean Git checkouts matching `HEAD`, dependency lockfiles, ShardStack version, runner version (`node-test` matches the exact Node.js version), provider, and effective config are verified before planning (`--dry-run` probes and prints the distributed plan without starting shards). Keep `workers.json` outside the checkout, add it to `.gitignore`, or commit a non-sensitive inventory so Git cleanliness stays valid.
- Zero coordinator env/secret forwarding over SSH: SSH runs with `-F /dev/null`, disabled forwarding/multiplexing, and a strict `sshOptions` allowlist. Use a resolvable hostname/IP plus explicit `user`, `port`, and optional `identityFile` as needed; each worker uses its own operator-provisioned environment and local Docker daemon.
- Strict per-shard acceptance validates exact assigned test keys, runner schema, termination status, terminal `RUN_DONE` integrity, source cleanliness on coordinator and every worker, and **mandatory confirmed cleanup** (unconfirmed or incomplete cleanup ALWAYS yields exit code `2`, even when `strictCleanup: false`).
- Cluster-wide `failFastSetup` cancels queued/in-progress setup across all workers while healthy tests finish; monotonic lease heartbeats trigger local teardown if the coordinator disappears. Distributed timing updates write to `timings-distributed.json` without overwriting single-host `timings.json`.
- Linux ↔ Linux with `playwright` or `node-test` (`command` runner is rejected in distributed mode). Distributed `status.json` uses `schemaVersion: 2` so central `shardstack monitor` shows worker attribution, remote state, progress, ports, elapsed time, and cleanup without probing remote PIDs/ports/Docker locally (remote host/Docker CPU & RAM fields remain `null` in MVP). Automatic source sync, dirty overlays, distributed HTML merging, cross-OS workers, public `plan`/`worker`/`merge` CLI commands, and automatic shard reassignment are deferred to Phase 3C.

### Live monitoring

Open two terminals at the repository root. Start the monitor in the first, then the run in the second. The example requires Docker and its npm dependencies.

```sh
node bin/shardstack.mjs monitor --interval 500
node bin/shardstack.mjs run --cwd examples/node-mariadb --shards 2
```

`shardstack monitor` shows registered runs for the current OS user by default. Filter with `--cwd <dir>` or `--run <id>`. The single-run repository lock still applies. Monitoring never loads project config, binds ports, deletes entries or signals a run. Press q to quit, ↑/↓ to move between shards, Tab to jump to the next run, j/k to scroll, p for ports, d for Docker and r to refresh.

Outside a terminal the default is a single table (`--once`). Use `--json` for a snapshot or `--jsonl` for one JSON object per refresh (schema v1, `MonitorSnapshot`). The default is `--interval 1000` with a minimum of 250 ms. Docker samples refresh about every three seconds. Use `--no-docker` to disable them. Unknown metrics are `null` in JSON. Host CPU uses `ps` on macOS and for the first Linux sample, then interval usage on Linux where available. Host RAM sums process-tree RSS. The table adds Docker usage when available. A listener with unconfirmed ownership is marked `~`. Conflicts (`!`) include overlapping planned ports.

The run directory holds `status.json` for lifecycle and cleanup. Each supported shard writes test counts in `progress.json`. Playwright retries count once. Node counts top-level results with an unknown total. Custom commands have `null` progress. The JSONL stream includes one final refresh after a run unregisters. The interactive view keeps the last observed result on screen while waiting for another run. Use a terminal at least 96 columns wide for progress bars and estimated times. Set `NO_COLOR=1` to disable color. Short phases can finish between samples. Use `summary.json` for the final verdict.

## Example Projects

- [`examples/next-supabase`](examples/next-supabase) — Next.js + Supabase + Playwright
- [`examples/node-mariadb`](examples/node-mariadb) — Node.js + MariaDB/MySQL + Playwright (with `migrate`, `seed`, and `app.build: null`)

## Supported Features & Current Limitations

**Supported:**
- Database providers: **Supabase** (CLI 2 & CLI 3), **MariaDB** (Docker), **MySQL** (Docker)
- Parallel shard orchestration (up to `shards.max`, bounded by CPU/RAM/disk/inotify limits)
- Next.js (`withShardBuild`) and custom frameworks (`app.framework: 'custom'`, with optional `app.build: null`)
- Monorepo layouts (separate `app.dir` and `playwright.config`)
- **Linux:** verified with unit tests and real Docker E2E runs (Supabase, MariaDB, MySQL)

**Current limitations:**
- **Playwright runner:** ShardStack currently targets `@playwright/test` suites.
- **macOS:** Unit tests run in CI and code paths are POSIX-compatible, but Docker Desktop / OrbStack E2E behavior has not been verified locally; macOS has no CPU temperature sensor guard.
- **Windows:** Use WSL2 on Windows; native Windows is untested (POSIX file permission modes and shell quoting do not provide equivalent guarantees on native Windows).

## License

MIT — see [LICENSE](LICENSE).
