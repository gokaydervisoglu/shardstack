# Changelog

All notable changes to `shardstack` are documented in this file.

## [0.8.0] - 2026-12-26

### Added
- **Distributed ShardStack workers MVP — Phase 3A & 3B (#11):** Added opt-in `shardstack run --workers workers.json` with a transport-agnostic plan/execute/accept core and persistent OpenSSH stdio worker transport (`_worker`), keeping zero additional npm runtime dependencies (OpenSSH is an optional runtime prerequisite for SSH workers).
  - Decouples global shard identity (`shard.index` `1..99`, `ss_<runId>_<index>`) from host-local slot/port layout (`slotIndex` `1..32`) across `layoutShards`, `planDistributedShards`, `ports.mjs`, `scheduler.mjs`, and `monitor-state.mjs`.
  - Strict parity checks (`src/distributed/parity.mjs`) verifying Linux ↔ Linux, clean matching Git `HEAD`, dependency lockfiles, ShardStack/runner versions, provider, effective config hash, and unique Docker engine IDs before execution (rejecting `command` runner in distributed mode and requiring zero coordinator secret forwarding).
  - Strict P0 distributed result acceptance boundary (`acceptDistributedResults` in `src/distributed/protocol.mjs`) rejecting swapped assignments, duplicate/missing/foreign shard results, omitted `nodeCases`, Playwright top-level `errors`, missing exit codes, source drift, and unconfirmed/incomplete cleanup (ALWAYS exit code `2`, overriding `strictCleanup: false`).
  - Cluster-wide `failFastSetup` (`CANCEL_SETUP`), monotonic lease heartbeats with dead-man local teardown, partial timing retention into separate `timings-distributed.json` (never poisoning single-host `timings.json`), and clock-skew-safe phase metrics aggregation.
  - Central monitor `schemaVersion: 2` (`src/monitor-state.mjs`, `src/monitor.mjs`, `src/commands/monitor.mjs`, `src/monitor-screen.mjs`) scoping port-conflict detection per worker and reading streamed remote metrics without probing remote PIDs, ports, or Docker containers locally.

### Fixed
- **Duplicate shard cleanup registration & `runnerDir` dotenv parity (#11):** Keyed active shard lifecycle records by `shard.index` in a single `Map` (eliminating duplicate `cleanupStacks` teardown and preserving `shard` object identity for Supabase `WeakMap` claims), and included `config.paths.runnerDir` in `runShard()` `dotEnvProblems()` scanning.
- **Playwright file matcher anchoring, per-shard blob dirs & per-project support dependencies (#11):** Anchored `fileMatcher(file, rootDir)` against Playwright `config.rootDir` (preserving nested/sibling project `testDir` matching and preventing `login.spec.ts` from matching `admin/login.spec.ts`), added `supportProjectsByProject()`, isolated Playwright blob reporter output to per-shard `blob/` folders, and updated `mergeRunnerReports()` to gather all shard zips before merging.

## [0.7.0] - 2026-12-25

### Changed
- **Supabase redirect preservation default (#32):** `supabase.auth.redirectMode` now defaults to `'preserve'`, preserving wildcard patterns (`*`, `**`, escapes), queries, fragments, empty lists and distinct local ports without silently appending `/**` or collapsing multiple local origins. Set `supabase: { auth: { redirectMode: 'legacy' } }` to keep the old catch-all behavior during migration.

### Added
- **Supabase explicit origin mapping & isolated email template adaptation (#32, #33):** Added `supabase.auth.originMap` (supports `{app.url}` and `{service.<name>.url}`) and `supabase.auth.adaptEmailTemplates` (default `true`). Rewrites configured origins in Auth email `subject` fields and isolated copies of `content_path` templates under the shard workdir (`./supabase/.shardstack-templates/`) without touching source files or following symlinks outside the project root.
- **Stable per-run and per-shard output paths (#34):** Exposed `{run.dir}`, `{shard.dir}` and `{shard.outputDir}` (`.../shard-<n>/artifacts`, created cleanly before shard steps and kept separate from control files) plus `SHARDSTACK_RUN_DIR`, `SHARDSTACK_SHARD_DIR` and `SHARDSTACK_SHARD_OUTPUT_DIR` env vars across `env`, `migrate`, `seed`, `app.build`, `app.start`, runners, and `doctor` dry checks.
- **Opt-in GitHub Action timing history cache (#36):** Added `timing-cache` (`'false'` | `'true'` | `'restore-only'`), `timing-cache-dir`, `timing-cache-key-prefix`, `timing-cache-profile`, and `timing-cache-save` inputs (plus `timing-cache-hit` / `timing-cache-saved` outputs) backed by `action/timing-cache.mjs`. Restores validated timings before planning, rotates cache keys, persists only verified measurements (never reports, logs or secrets), blocks untrusted fork/`pull_request_target` writes, and degrades gracefully without affecting test verdicts.
- **Reusable shard networks & Docker 28+ isolated internal gateways (#38):** Added opt-in `network.reuse` (default `false`) to keep idle per-slot, per-OS-user loopback-bound bridge networks (`shardstack-<owner>-<port>`) across runs, configurable `network.subnetPool` IPv4 CIDR allocation, explicit occupied/ownership checks, and `shardstack clean --networks` to remove idle reusable networks. Air-gapped `--internal` networks automatically use `com.docker.network.bridge.gateway_mode_ipv4=isolated` on Docker 28+ with fallback on older engines.

### Fixed
- **Production-safe Next.js config loading without devDependencies (#35):** `shardstack init` now wraps `next.config.*` exports (TS/ESM/CJS) behind `process.env.SHARDSTACK_BUILD_DIR` using lazy dynamic `import()`/`require()` so production builds without `shardstack` installed load the original config unchanged. `shardstack doctor` warns on unconditional static imports/requires and rejects multiple default/module exports safely with manual guidance.

## [0.6.0] - 2026-12-25

### Added
- **Partial timing retention across healthy shards (#26):** When a shard loses its report or fails integrity checks, the run still exits `2` while independently trustworthy passing measurements from healthy sibling shards update `timings.json` without pruning absent, failed, interrupted or filtered keys. Global aborts, source drift, duplicates and misattributed shards remain blocked; `summary.json` records `timingStats` (`accepted`, `rejected`, `pruned`, `reason`).
- **Per-phase timing metrics & interval-union wall times (#27):** Persists per-shard and run-level phase timings (`db`, `services`, `migrate`, `seed`, `build`, `app_start`, `test`, `cleanup`) in `summary.json`, `status.json`, and sanitized GitHub Action `shard-metrics.json`. Separates CLI wall time, parallel phase wall time (`intervalUnionMs`) and summed shard work (`sumMs`), marks combined provider phases (`combined: true` for Supabase), distinguishes skipped stages (`null`) from `0 ms`, and exposes matching `testElapsedMs` scope in `shardstack monitor`.
- **Separate file progress and observed test counts in monitor (#28):** Tracks `filesPlanned` and `filesCompleted` separately from observed `node-test` case outcomes (`total: null`) across `progress.json`, interactive TUI, `--once`, `--json` and `--jsonl` without mixing units or double-counting files.
- **Stable project display names for nested workspaces (#29):** Added optional inert `name` config field and automatic parent-segment disambiguation for roots sharing the same basename, sanitized across all monitor views without affecting locks, `--cwd` filtering, or cleanup ownership.
- **Explicit tracking of test-created Docker resources (#30):** Exported `trackDockerResource` and `SHARDSTACK_DOCKER_TRACK_FILE` for registering test-created containers, networks and volumes with strict observe-only (`mode: 'observe'`, default) vs opt-in cleanup (`dockerTracking.allowCleanup: true` + `mode: 'cleanup'`) boundaries, live immutable ID/timestamp and ownership verification, shared-network protection, deduplicated monitor metrics, and opt-in crash recovery in `shardstack clean`.
- **Non-binding failure diagnostics (#31):** Classifies test and setup failures conservatively (`assertion`, `timeout`, `browser`, `network`, `db`, `resource`, `setup`, `unknown`) without hiding failures, changing exit codes, or triggering retries; retains sanitized earlier failure evidence (`priorFailures`) on flaky retries; exports only allow-listed numeric category counts in public GitHub Action metrics.

### Fixed
- **Hook-inclusive `node-test` file timings (#25):** Prefer verified per-file `test:summary` durations (capturing top-level `before`/`after` and nested hooks without double counting aggregate runner summaries), safely fall back when file summaries are absent, filter invalid timing entries, and track measurement semantics in `timings-meta.json`.

## [0.5.0] - 2026-12-25

### Added
- **Active port preflight, range-overlap warnings & automatic replanning (#19):** Shared effective port planning across `doctor`, `run`, and the host scheduler. Probes active app, database, Supabase (accounting for excluded/disabled services), and published sidecar ports before DB or build startup; skips app checks in DB-only mode (`app.start: null`); warns when planned ports overlap host-probed ephemeral/reserved ranges; honors pinned `ports.*` while optionally replanning unpinned defaults (`ports.autoReplan: true` or `scheduler.mode: 'shared'`); verifies listener process-tree ownership in `waitForApp` so a post-preflight bind race with an unrelated server cannot pass readiness.
- **Docker network demand, capacity confidence & pre-allocation rollback (#20):** Models per-provider network demand (isolated MySQL/MariaDB, isolation off, Supabase CLI networks, and `network.internal`), reports demand, known constraints (`shards.reserve.networks`, existing bridges, active reservations) and unknown pool capacity separately in `doctor` without creating networks, explains automatic plan reductions, prevents silent changes to explicit `--shards` when known capacity (`network.poolCapacity` / Docker address pools) is insufficient, and pre-allocates owned networks before DB startup with rollback of only this run's networks on pool exhaustion.
- **Host-level concurrent project scheduler (#21):** Opt-in `scheduler: { mode: 'independent' | 'exclusive' | 'shared', waitTimeoutSec, pollIntervalMs, scope }` and `--scheduler` / `--wait-timeout` CLI flags for FIFO bounded waiting, exclusive host access, or atomic shared admission across CPU, RAM, Docker networks and ports. Scoped by OS user, temporary directory and Docker engine/context, with automatic crash recovery and read-only waiting/allocation visibility in `shardstack monitor`.
- **Once-per-run shared preflight & setup fail-fast (#23):** Added optional `preflight` command(s) executed once before starting any shard database or build (exit 2 with sanitized `PREFLIGHT_FAILED` diagnostics), `failFastSetup` (default `true`: stops queued/in-flight sibling shard setups after the first fatal setup error, retains the root cause, and distinguishes `SHARD_SETUP_CANCELLED` siblings while ordinary test assertion failures continue), and optional `shards.setupConcurrency` (default `null`).

### Fixed
- **Race-safe locking & final result publication (#22):** Replaced non-atomic stale lock unlink/takeover with atomic directory locking (`lock.d` + `lock.json` compatibility) verified via exclusive `reap-<token>` markers and PID start-time reuse detection (`cleanStaleLock` uses the same protocol). Added separate canonical `app.dir` mutation locking (protecting shared app directories across distinct `outDir`s without blocking distinct worktrees), held the output lock until after `timings.json`, `summary.json`, `last-run.json`, and run pruning complete, and guarded `saveTimings` / `publishLastRun` against late-writer clobbering.
- **Unified cancellation propagation & teardown (#24):** Propagated `AbortSignal` through `proc.run` (with detached process-tree termination and exit awaiting), Supabase `startStack`/`stackCredentials`, MySQL/MariaDB readiness, sidecar provisioning, `waitForApp`, and `coolDown`, keeping teardown available after cancellation. Hardened GitHub Action (`action/run.mjs`) signal forwarding across repeated `SIGINT`/`SIGTERM` signals and graceful reporting after hard kills.

## [0.4.1] - 2026-12-23

### Changed
- Incomplete provider or sidecar cleanup now returns exit code 2 by default. The CLI, JSON summary and GitHub Action identify affected shards. Set `strictCleanup: false` for warning-only behavior (#18).
- Supabase cleanup skips resources without a verified local ownership record, including leftovers from older versions (#16).

### Fixed
- Count individual Node tests, preserve skips and TODOs alongside passing and failing tests, and reject planned files with zero tests (#12, #13).
- Validate Supabase configuration before provisioning, preserve unrelated values during TOML and JSONC rewrites and reject unsupported TOML syntax without adding dependencies (#14).
- Validate skip reasons and warn about obsolete entries using the full inventory even on filtered runs (#15).
- Keep rejected runs out of timing history while retaining valid measurements alongside ordinary test failures (#17).

## [0.4.0] - 2026-12-21

### Added
- Live terminal monitor for concurrent ShardStack runs, with shard progress, process and Docker resource usage, port conflicts, and cleanup status.
- Keyboard navigation with a visible shard selection, automatic scrolling, and a layout that adapts to terminal width.
- Versioned JSON snapshots and JSONL streaming for automation, with optional Docker sampling.

### Documentation
- Added monitor usage and keyboard controls in English and Turkish.
- Added a dynamic latest-release badge to both READMEs.

## [0.3.0] - 2026-12-21

### Added
- **Built-in air-gapped internal Docker network & per-shard sidecar services (#3, PR #8):**
  - Opt-in `network: { internal: true, dbAlias: 'db' }` creates a per-shard `--internal` (zero-internet) Docker bridge network, attaches the shard database container under `dbAlias`, and exposes `{network.internal}`.
  - Declarative `services.<name>` sidecar definitions supporting `network: 'bridge' | 'internal' | 'both'`, DNS `aliases`, repo-bounded `volumes`, `tmpfs`, `readOnly`, explicit safe `capAdd` allow-list (`SAFE_SIDECAR_CAPS`), HTTP/exec `ready` probes, and strict `127.0.0.1` loopback publishing (`ports.services`, `{service.<name>.container|port|url}`).
  - Hardened by default (`--init`, `no-new-privileges:true`, `--cap-drop ALL`), short-lived `0600` `--env-file` delivery (never exposing secrets in CLI `argv` or host Docker CLI env), and pre-/post-start `docker inspect` verification.
- **Database container & network placeholders (#4, PR #7):**
  - Exposed `{db.container}` and `{db.network}` across `mariadb`, `mysql`, and `supabase` providers (live runs and `doctor`/`--dry-run`).
  - Strict shard container target allow-listing in `envProblems()` and `commandProblems()`, blocking conflicting `?host=`/`?hostaddr=` overrides and cross-family split DB port bypasses.
- **Pluggable non-Playwright test runners (#5, PR #9):**
  - Added `runner: { type: 'node-test', dir, pattern, concurrency, args }` (direct argument-array execution without a shell, built-in zero-dependency `node-test-reporter.mjs` preserving per-file completeness, skip-reason enforcement, and `timings.json` balancing) and `runner: { type: 'command', command, dir, pattern }` (with `{files}` and `SHARDSTACK_FILES_FILE`).
  - Added `app.start: null` support for `app.framework: 'custom'` database-only suites without an HTTP server.
  - Added `SHARD_NONZERO_EXIT` verdict integrity check so an unexplained non-zero runner exit can never produce a green verdict.

### Fixed
- **Cross-provider stale Docker cleanup (#2, PR #6):** Deduplicated stale containers, volumes, and networks across providers (`deduplicateStale`), scoped Supabase network discovery by `dev.shardstack.provider`, switched `removeAllStale()` to 3 global phases (containers → volumes → networks) for one-pass sidecar crash recovery, and propagated discovery/removal errors cleanly.

### Notes on Compatibility & Platform Support
- Zero external runtime dependencies maintained; existing `v0.1.0` and `v0.2.0` configs (including `supabase: {}` and default Playwright runner) continue to work unchanged.
- Verified with 88 unit/integration tests on Linux & macOS (Node 22.18 & 24), strict TypeScript checks, and real Docker E2E runs on Linux (Supabase, MariaDB 11.4, MySQL 8.4, air-gapped sidecars, `node-test`, `command`, and crash-recovery cleanup). Native Windows remains untested (use WSL2).

## [0.2.0] - 2026-12-21

### Added
- **Unified database provider architecture (`src/providers/`):** Added built-in `mariadb` (default `mariadb:11.4`) and `mysql` (default `mysql:8.4`) Docker providers alongside `supabase` (default), keeping zero external runtime dependencies.
- **Generic database placeholders:** `{db.url}`, `{db.host}`, `{db.port}`, `{db.name}`, `{db.user}`, `{db.password}`, and `{db.rootPassword}` (with `{db.*}` aliases also exposed for Supabase).
- **Migration step (`migrate`):** Optional command run per shard after database startup and before `seed`.
- **Skip per-shard builds (`app.build: null`):** Supported in `app.framework: 'custom'` for prebuilt or runtime-configured servers.
- **Monorepo `@playwright/test` resolution:** Resolves `@playwright/test` across the Playwright config directory, `app.dir`, and repository root (`resolvePlaywrightPackage`).
- **CLI & config enhancements:** `shardstack init --provider supabase|mariadb|mysql` with Prisma/Compose auto-detection, explicit `shardstack.config.json` parsing, and project-level Playwright `use.baseURL` override (including support projects).
- **Multi-layer database safety & container hardening:**
  - Local Docker endpoint verification (`DOCKER_HOST` / active Docker context) and host loopback MySQL protocol handshake verification.
  - Effective child environment (`config.env` + forwarded `safety.passEnv`) and expanded `migrate`/`seed`/`app.build`/`app.start` command validation.
  - Structural URI, DSN (`@tcp`, `@unix`, `key=value`), query parameter (`?socket=`, `?host=`, `?port=`), multi-host authority, and split DB variable (`DB_HOST`, `PGHOSTADDR`, `MYSQL_TCP_PORT`, `PGSERVICE`, etc.) checks.
  - Shard port binding enforcement (blocks local/tunneled `127.0.0.1:3306` and omitted ports).
  - Fail-closed `.env*` scanning (`.env`, `.env.local`, `.env.development*`, `.env.test*`, `.env.production*`) across root, `app.dir`, and Playwright config directory without printing secret values.
  - Hardened MySQL/MariaDB containers (`--init`, `--security-opt no-new-privileges:true`, `--cap-drop ALL` + minimal entrypoint capabilities), post-start `docker inspect` loopback binding verification with fail-safe rollback, pre-start port availability checks, owner-scoped cleanup (`dev.shardstack.managed=true`, `dev.shardstack.owner`, `dev.shardstack.project`), and `0700`/`0600` per-UID run state.
- **Example & CI:** Added `examples/node-mariadb` and `mariadb`/`mysql` E2E matrix jobs in `.github/workflows/ci.yml`.

### Notes on Compatibility & Platform Support
- Existing `supabase: {}`, `ports.supabase`, `{supabase.*}`, and `src/supabase.mjs` interfaces remain supported without config migration; the stricter safety checks (shard port binding and `.env*` scanning) also apply to Supabase runs.
- Verified with unit tests on Linux and macOS (Node 22.18 & 24) and real Docker E2E runs on Linux (Supabase, MariaDB 11.4, MySQL 8.4). Native Windows remains untested (use WSL2).

## [0.1.0] - 2026-12-14

### Added
- Initial public release of `shardstack` with parallel Playwright shard orchestration, isolated local Supabase stacks (CLI 2 `config.toml` and CLI 3 `config.jsonc` / `config.json`), Next.js `withShardBuild()`, custom framework support, `init`, `doctor`, `run`, and `clean` commands.
