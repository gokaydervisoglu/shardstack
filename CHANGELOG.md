# Changelog

All notable changes to `shardstack` are documented in this file.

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
