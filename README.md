# shardstack

> **Current release:** `shardstack@0.1.0` · **License:** MIT · **Node.js:** `>=22.18.0`  
> **Language:** [English](#english) · [Türkçe](#türkçe-dokümantasyon)

Parallel E2E test orchestration with isolated Supabase instances, Playwright shards, and independent app builds.

---

## English

### Table of Contents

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

### What is ShardStack?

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

### How Parallel Orchestration Works

1. **Inventory & planning:** Lists the Playwright suite and distributes spec files across shards (longest first, using timings recorded in `.shardstack/timings.json`). Tests in the same spec file stay in the same shard.
2. **Parallel shard startup:** For each shard concurrently:
   - starts an isolated local Supabase stack via the Supabase CLI with its own project ID (`ss_<runId>_<index>`), port block, and Docker network (bound to `127.0.0.1`), running your repository's real `supabase/` migrations and seed;
   - builds the app with that shard's environment values into a dedicated build directory;
   - starts the app on the shard's port, waits for `app.readyPath`, and runs Playwright against it.
3. **Integrity verification:** Confirms every planned test ran once, skips have a reason, no unplanned tests ran, and no source file changed during the run.
4. **Automatic cleanup:** Removes every Supabase stack, Docker network, build folder, and process it started — including after failures or `Ctrl-C`.

**Exit codes:** `0` green, `1` test failures, `2` untrustworthy run (shard failed to start, missing/duplicate tests, unreasoned skip, source modified during run, or aborted).

### Shard Isolation & Independent Builds

- **Ports:** Shard `k` (1-based) gets app port `ports.app + k` (default `3101+`) and a dedicated 10-port Supabase block `ports.supabase + k * ports.step` (default `24010+`).
- **Supabase instances:** Each shard rewrites a throwaway copy of `supabase/config.toml` or `supabase/config.jsonc` / `config.json` (Supabase CLI 3) with its own `project_id`, ports, `site_url`, and local redirect URLs, while linking your real `migrations/` and `seed.sql`.
- **Independent builds:** Frameworks like Next.js inline `NEXT_PUBLIC_*` at build time, so each shard builds into its own directory under `.shardstack-build/`.
- **Logs & reports:** Run logs, `plan.json`, per-shard Playwright JSON/blob reports, and a merged HTML report are saved under `.shardstack/runs/<runId>/` (last 5 runs kept).

### Requirements & Installation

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

### Quick Start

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

### Playwright Integration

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

### Next.js Integration

Wrap your Next.js config export with `withShardBuild()` from `shardstack/next`:

```ts
import { withShardBuild } from 'shardstack/next';

export default withShardBuild(nextConfig);
```

Outside of `shardstack run`, `withShardBuild()` is a no-op so `next dev` and `next build` behave normally. During a shard run, it sets a per-shard `distDir` and isolated TypeScript config so parallel builds never collide.

### Custom Frameworks (Non-Next.js)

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

### Configuration (`shardstack.config.ts`)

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

### Environment Variables & Safety

Available placeholders in `env`:
- `{supabase.url}`, `{supabase.dbUrl}`, `{supabase.anonKey}`, `{supabase.serviceRoleKey}`, `{supabase.publishableKey}`, `{supabase.secretKey}`, `{supabase.jwtSecret}`, `{supabase.mailUrl}`
- `{app.url}`, `{app.port}`, `{port}`, `{shard.index}`, `{shard.total}`, `{run.id}`

Unknown placeholders fail fast before any shard starts. Parent shell environment variables are **not** forwarded to shards (only `PATH`, `HOME`, Docker/proxy vars, and `safety.passEnv`), preventing production keys in your shell from reaching test servers. Any URL in shard env pointing outside `safety.allowHosts` is rejected.

### CLI Commands

| Command | Options / Description |
| --- | --- |
| `shardstack run` | `--shards <n>`, `--files a,b`, `--dry-run` (plan only), `--cwd <dir>` |
| `shardstack doctor` | Checks Node.js, Docker, Supabase CLI, Playwright, config, machine capacity, and leftovers |
| `shardstack clean` | Removes leftover Docker stacks, networks, build folders, and locks from interrupted runs |
| `shardstack init` | `--yes`, `--dry-run`, `--force`, `--no-next-wrap` |

### Example Project

See [`examples/next-supabase`](examples/next-supabase) for a complete Next.js + Supabase + Playwright project configured for ShardStack.

### Supported Features & Current Limitations

**Supported:**
- Parallel shard orchestration (up to `shards.max`, bounded by CPU/RAM/disk/inotify limits)
- Supabase CLI 2 (`config.toml`) and CLI 3 (`config.jsonc` / `config.json`)
- Next.js (`withShardBuild`) and custom app frameworks (`app.framework: 'custom'`)
- Linux and macOS (with CPU temperature guard on Linux)

**Current limitations:**
- **Supabase + Playwright required:** ShardStack currently targets repositories using Supabase CLI and `@playwright/test`; non-Supabase databases or alternative E2E runners are not yet abstracted.
- **Native Windows:** Code paths exist, but native Windows is not yet tested — use WSL2 on Windows.
- **macOS CPU temperature guard:** No sensor reading on macOS; the temperature guard is disabled there.

---

## Türkçe Dokümantasyon

### İçindekiler

- [ShardStack Nedir?](#shardstack-nedir)
- [Paralel Orkestrasyon Nasıl Çalışır?](#paralel-orkestrasyon-nasıl-çalışır)
- [Shard İzolasyonu ve Bağımsız Build Yapısı](#shard-i̇zolasyonu-ve-bağımsız-build-yapısı)
- [Gereksinimler ve Kurulum](#gereksinimler-ve-kurulum)
- [Hızlı Başlangıç](#hızlı-başlangıç)
- [Playwright Entegrasyonu](#playwright-entegrasyonu)
- [Next.js Entegrasyonu](#nextjs-entegrasyonu)
- [Özel Framework Desteği (Next.js Dışı)](#özel-framework-desteği-nextjs-dışı)
- [Yapılandırma (`shardstack.config.ts`)](#yapılandırma-shardstackconfigts)
- [Environment Değişkenleri ve Güvenlik](#environment-değişkenleri-ve-güvenlik)
- [CLI Komutları](#cli-komutları)
- [Örnek Proje](#örnek-proje)
- [Desteklenen Özellikler ve Mevcut Sınırlamalar](#desteklenen-özellikler-ve-mevcut-sınırlamalar)

### ShardStack Nedir?

Veritabanına yazma yapan Playwright E2E testlerini tek bir ortak veritabanı üzerinde çalıştırmak testleri sırayla koşmaya zorlar veya birbirini etkileyen kararsız (flaky) sonuçlara yol açar. **ShardStack**, her shard için **ayrı bir geçici yerel Supabase yığını, ayrı bir uygulama build'i ve ayrı portlar** oluşturarak bu sorunu çözer. Shard'lar veritabanı veya sunucu paylaşmaz; veri değiştiren testler güvenle paralel koşar ve sonuç yeşil ilan edilmeden önce bütünlük kontrolünden geçer.

### Paralel Orkestrasyon Nasıl Çalışır?

1. **Test envanteri ve planlama:** Playwright test paketini listeler ve spec dosyalarını shard'lara dağıtır (önceki koşulardan `.shardstack/timings.json` içine kaydedilen sürelere göre en uzundan başlayarak). Aynı spec dosyasındaki testler aynı shard'da kalır.
2. **Paralel shard başlatma:** Her shard için eşzamanlı olarak:
   - Supabase CLI ile kendi proje kimliği (`ss_<runId>_<index>`), port bloğu ve Docker ağına (`127.0.0.1` bağlı) sahip yerel bir Supabase stack'i ayağa kaldırır; deponun gerçek `supabase/` migration ve seed dosyalarını uygular;
   - uygulamayı o shard'ın environment değerleriyle ayrı bir build klasörüne derler;
   - uygulamayı shard portunda başlatır, `app.readyPath` hazır olunca Playwright testlerini çalıştırır.
3. **Bütünlük doğrulaması:** Planlanan her testin tam bir kez koştuğunu, `test.skip()` çağrılarının gerekçeli olduğunu, plansız test koşmadığını ve koşu sırasında kaynak dosyaların değişmediğini kontrol eder.
4. **Otomatik temizlik:** Başlatılan tüm Supabase stack'lerini, Docker ağlarını, build klasörlerini ve süreçleri — hata veya `Ctrl-C` durumunda bile — temizler.

**Çıkış kodları:** `0` yeşil, `1` test hatası, `2` koşu güvenilir değil (shard ayağa kalkmadı, eksik/çift test, gerekçesiz skip, koşu sırasında kaynak değişimi veya kesinti).

### Shard İzolasyonu ve Bağımsız Build Yapısı

- **Portlar:** `k`. shard (1'den başlayarak) `ports.app + k` uygulama portunu (varsayılan `3101+`) ve `ports.supabase + k * ports.step` 10'luk Supabase port bloğunu (varsayılan `24010+`) alır.
- **Bağımsız Supabase instance'ları:** Her shard, `supabase/config.toml` veya `supabase/config.jsonc` / `config.json` (Supabase CLI 3) dosyasının kendi `project_id`, portları, `site_url` ve yerel redirect adresleriyle yeniden yazılmış geçici bir kopyasını kullanır; gerçek `migrations/` ve `seed.sql` dosyalarını bağlar.
- **Bağımsız build:** Next.js gibi framework'ler `NEXT_PUBLIC_*` değişkenlerini build sırasında gömdüğü için her shard `.shardstack-build/` altında kendi derleme klasörünü kullanır.
- **Log ve raporlar:** Koşu logları, `plan.json`, shard bazlı JSON/blob raporları ve birleştirilmiş HTML rapor `.shardstack/runs/<runId>/` altında tutulur (son 5 koşu saklanır).

### Gereksinimler ve Kurulum

- **Node.js:** `>=22.18.0`
- **Docker:** Docker Engine, Docker Desktop veya OrbStack
- **Supabase CLI:** `>=2.0.0` (CLI 2 `config.toml` ve CLI 3 `config.jsonc` / `config.json` desteklenir)
- **Playwright:** `@playwright/test` `>=1.45`
- **İşletim Sistemi:** Linux, macOS veya Windows üzerinde WSL2

```sh
npm install --save-dev shardstack
# veya
pnpm add -D shardstack
```

### Hızlı Başlangıç

```sh
npx shardstack init      # uygulamayı, supabase/ klasörünü ve Playwright yapılandırmasını algılar
npx shardstack doctor    # Docker, Supabase CLI, yapılandırma ve makine kapasitesini doğrular
npx shardstack run       # testleri paralel shard'larda çalıştırır
```

`init` şu dosyaları oluşturur veya günceller:

| Dosya | Amaç |
| --- | --- |
| `shardstack.config.ts` | Dizin yolları ve shard bazlı environment şablonları |
| `playwright.shard.config.ts` | Mevcut Playwright yapılandırmasını `shardConfig(base)` ile sarmalar |
| `next.config.*` | Export'u `withShardBuild()` ile sarmalar (Next.js projeleri) |
| `package.json` | `test:e2e:parallel` script'ini ekler |
| `.gitignore` | `.shardstack/` ve `.shardstack-build/` klasörlerini hariç tutar |

Mevcut `playwright.config.ts`, `next dev` ve normal `next build` davranışları değişmez.

### Playwright Entegrasyonu

`playwright.shard.config.ts`, mevcut Playwright yapılandırmanızı `shardConfig(base)` ile sarmalar:

```ts
import base from './playwright.config';
import { shardConfig } from 'shardstack/playwright';

export default shardConfig(base);
```

- Testlerde `http://localhost:3000` gibi sabit adresler yerine `baseURL` (`page.goto('/login')`) ve env değerlerini kullanın.
- Diğer projelerin bağımlı olduğu destek projeleri (`setup`, `teardown`) her shard kendi veritabanına sahip olduğu için tüm shard'larda çalışır.
- `setup` projesi `storageState` dosyası yazıyorsa paralel shard'ların birbirinin oturumunu ezmemesi için yolu `process.env.SHARDSTACK_OUTPUT_DIR` altına yönlendirin.
- Her `test.skip(...)` çağrısına mutlaka gerekçe metni verin.

### Next.js Entegrasyonu

`next.config.*` dosyanızdaki export'u `shardstack/next` üzerinden `withShardBuild()` ile sarmalayın:

```ts
import { withShardBuild } from 'shardstack/next';

export default withShardBuild(nextConfig);
```

`shardstack run` dışında `withShardBuild()` hiçbir şeyi değiştirmez (`next dev` ve `next build` eskisi gibi çalışır). Shard koşusunda her shard için ayrı `distDir` ve izole TypeScript yapılandırması ayarlar.

### Özel Framework Desteği (Next.js Dışı)

Next.js dışındaki projelerde `app.framework: 'custom'` seçip `{buildDir}` ve `{port}` yer tutucularıyla kendi `build` / `start` komutlarınızı verebilirsiniz:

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

### Yapılandırma (`shardstack.config.ts`)

`.ts`, `.mts`, `.mjs`, `.js` ve `.json` yapılandırma dosyaları desteklenir.

| Alan | Varsayılan | Açıklama |
| --- | --- | --- |
| `app.dir` | `.` | Uygulama klasörü (monorepo için örn. `web`) |
| `app.framework` | `next` | `next` veya `custom` |
| `app.build` | `next build` | Derleme komutu (`custom` modda `{buildDir}` desteklenir) |
| `app.start` | `next start --hostname 127.0.0.1 --port {port}` | Başlatma komutu (`{port}` içermelidir) |
| `app.readyPath` | `/` | Uygulama hazır olduğunda HTTP `< 500` dönen uç |
| `supabase.dir` | `supabase` | `config.toml` veya `config.jsonc`, migration ve seed klasörü |
| `supabase.exclude` | `studio, imgproxy, edge-runtime, logflare, vector, realtime` | Shard'larda başlatılmayan Supabase servisleri |
| `seed` | `null` | Veritabanı ayağa kalktıktan sonra shard başına bir kez çalışan isteğe bağlı komut |
| `ports` | `app: 3100, supabase: 24000, step: 10` | Shard temel portları ve port blok adımı |
| `shards.max` | `8` | Maksimum shard sayısı (`doctor` makine kapasitesine göre sınırlar) |
| `env` | `{}` | Placeholder destekli shard bazlı environment değişkenleri |
| `safety.allowHosts` | `127.0.0.1, localhost, ::1` | Shard env içindeki URL'ler için izin verilen host'lar |
| `safety.passEnv` / `forbidEnv` | `[]` | Üst shell'den geçirilecek / yasaklanacak değişken listeleri |
| `skips` | `reason` | `reason` (gerekçeli skip) veya `file` (`shardstack.skips.json`) |
| `temperatureGuard.maxC` | `100` | Linux CPU sıcaklığı bu eşiğe ulaşırsa build bekletilir (`0` kapatır) |
| `timeoutMin` | `60` | Toplam koşu zaman aşımı (dakika) |

### Environment Değişkenleri ve Güvenlik

`env` alanında kullanılabilen placeholder'lar:
- `{supabase.url}`, `{supabase.dbUrl}`, `{supabase.anonKey}`, `{supabase.serviceRoleKey}`, `{supabase.publishableKey}`, `{supabase.secretKey}`, `{supabase.jwtSecret}`, `{supabase.mailUrl}`
- `{app.url}`, `{app.port}`, `{port}`, `{shard.index}`, `{shard.total}`, `{run.id}`

Bilinmeyen placeholder'lar koşu başlamadan hata verir. Üst shell'deki ortam değişkenleri shard'lara **aktarılmaz** (yalnızca `PATH`, `HOME`, Docker/proxy değişkenleri ve `safety.passEnv`), böylece yerel shell'deki production anahtarları test sunucularına sızmaz. `safety.allowHosts` dışındaki URL'ler reddedilir.

### CLI Komutları

| Komut | Seçenekler / Açıklama |
| --- | --- |
| `shardstack run` | `--shards <n>`, `--files a,b`, `--dry-run` (yalnızca plan), `--cwd <dir>` |
| `shardstack doctor` | Node.js, Docker, Supabase CLI, Playwright, yapılandırma, makine kapasitesi ve artıkları kontrol eder |
| `shardstack clean` | Yarım kalan koşulardan kalan Docker stack, ağ, build klasörü ve kilitleri temizler |
| `shardstack init` | `--yes`, `--dry-run`, `--force`, `--no-next-wrap` |

### Örnek Proje

ShardStack için yapılandırılmış eksiksiz bir Next.js + Supabase + Playwright örneği için [`examples/next-supabase`](examples/next-supabase) klasörüne bakın.

### Desteklenen Özellikler ve Mevcut Sınırlamalar

**Desteklenenler:**
- Paralel shard orkestrasyonu (`shards.max` ve CPU/RAM/disk/inotify kapasitesine göre otomatik ölçekleme)
- Supabase CLI 2 (`config.toml`) ve CLI 3 (`config.jsonc` / `config.json`)
- Next.js (`withShardBuild`) ve özel uygulama framework'leri (`app.framework: 'custom'`)
- Linux ve macOS (Linux'ta CPU sıcaklık koruması ile)

**Mevcut sınırlamalar:**
- **Supabase + Playwright gereklidir:** ShardStack şu an Supabase CLI ve `@playwright/test` kullanan repoları hedefler; Supabase dışı veritabanları veya farklı E2E runner'lar henüz soyutlanmamıştır.
- **Native Windows:** Kod yolları bulunsa da native Windows henüz test edilmemiştir — Windows'ta WSL2 kullanın.
- **macOS sıcaklık koruması:** macOS'ta CPU sıcaklık sensörü okunamadığı için sıcaklık koruması kapalıdır.

---

## License

MIT — see [LICENSE](LICENSE).
