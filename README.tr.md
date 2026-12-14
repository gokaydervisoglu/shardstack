# shardstack

> **Güncel sürüm:** `shardstack@0.1.0` · **Lisans:** MIT · **Node.js:** `>=22.18.0`  
> English documentation: [README.md](README.md)

İzole Supabase instance'ları, Playwright shard'ları ve bağımsız uygulama build'leri ile paralel E2E test orkestrasyonu.

## İçindekiler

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
- [Lisans](#lisans)

## ShardStack Nedir?

Veritabanına yazma yapan Playwright E2E testlerini tek bir ortak veritabanı üzerinde çalıştırmak testleri sırayla koşmaya zorlar veya birbirini etkileyen kararsız (flaky) sonuçlara yol açar. **ShardStack**, her shard için **ayrı bir geçici yerel Supabase yığını, ayrı bir uygulama build'i ve ayrı portlar** oluşturarak bu sorunu çözer. Shard'lar veritabanı veya sunucu paylaşmaz; veri değiştiren testler güvenle paralel koşar ve sonuç yeşil ilan edilmeden önce bütünlük kontrolünden geçer.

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

## Paralel Orkestrasyon Nasıl Çalışır?

1. **Test envanteri ve planlama:** Playwright test paketini listeler ve spec dosyalarını shard'lara dağıtır (önceki koşulardan `.shardstack/timings.json` içine kaydedilen sürelere göre en uzundan başlayarak). Aynı spec dosyasındaki testler aynı shard'da kalır.
2. **Paralel shard başlatma:** Her shard için eşzamanlı olarak:
   - Supabase CLI ile kendi proje kimliği (`ss_<runId>_<index>`), port bloğu ve Docker ağına (`127.0.0.1` bağlı) sahip yerel bir Supabase stack'i ayağa kaldırır; deponun gerçek `supabase/` migration ve seed dosyalarını uygular;
   - uygulamayı o shard'ın environment değerleriyle ayrı bir build klasörüne derler;
   - uygulamayı shard portunda başlatır, `app.readyPath` hazır olunca Playwright testlerini çalıştırır.
3. **Bütünlük doğrulaması:** Planlanan her testin tam bir kez koştuğunu, `test.skip()` çağrılarının gerekçeli olduğunu, plansız test koşmadığını ve koşu sırasında kaynak dosyaların değişmediğini kontrol eder.
4. **Otomatik temizlik:** Başlatılan tüm Supabase stack'lerini, Docker ağlarını, build klasörlerini ve süreçleri — hata veya `Ctrl-C` durumunda bile — temizler.

**Çıkış kodları:** `0` yeşil, `1` test hatası, `2` koşu güvenilir değil (shard ayağa kalkmadı, eksik/çift test, gerekçesiz skip, koşu sırasında kaynak değişimi veya kesinti).

## Shard İzolasyonu ve Bağımsız Build Yapısı

- **Portlar:** `k`. shard (1'den başlayarak) `ports.app + k` uygulama portunu (varsayılan `3101+`) ve `ports.supabase + k * ports.step` 10'luk Supabase port bloğunu (varsayılan `24010+`) alır.
- **Bağımsız Supabase instance'ları:** Her shard, `supabase/config.toml` veya `supabase/config.jsonc` / `config.json` (Supabase CLI 3) dosyasının kendi `project_id`, portları, `site_url` ve yerel redirect adresleriyle yeniden yazılmış geçici bir kopyasını kullanır; gerçek `migrations/` ve `seed.sql` dosyalarını bağlar.
- **Bağımsız build:** Next.js gibi framework'ler `NEXT_PUBLIC_*` değişkenlerini build sırasında gömdüğü için her shard `.shardstack-build/` altında kendi derleme klasörünü kullanır.
- **Log ve raporlar:** Koşu logları, `plan.json`, shard bazlı JSON/blob raporları ve birleştirilmiş HTML rapor `.shardstack/runs/<runId>/` altında tutulur (son 5 koşu saklanır).

## Gereksinimler ve Kurulum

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

## Hızlı Başlangıç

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

## Playwright Entegrasyonu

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

## Next.js Entegrasyonu

`next.config.*` dosyanızdaki export'u `shardstack/next` üzerinden `withShardBuild()` ile sarmalayın:

```ts
import { withShardBuild } from 'shardstack/next';

export default withShardBuild(nextConfig);
```

`shardstack run` dışında `withShardBuild()` hiçbir şeyi değiştirmez (`next dev` ve `next build` eskisi gibi çalışır). Shard koşusunda her shard için ayrı `distDir` ve izole TypeScript yapılandırması ayarlar.

## Özel Framework Desteği (Next.js Dışı)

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

## Yapılandırma (`shardstack.config.ts`)

`.ts`, `.mts`, `.mjs`, `.js` ve `.json` yapılandırma dosyaları desteklenir.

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

## Environment Değişkenleri ve Güvenlik

`env` alanında kullanılabilen placeholder'lar:
- `{supabase.url}`, `{supabase.dbUrl}`, `{supabase.anonKey}`, `{supabase.serviceRoleKey}`, `{supabase.publishableKey}`, `{supabase.secretKey}`, `{supabase.jwtSecret}`, `{supabase.mailUrl}`
- `{app.url}`, `{app.port}`, `{port}`, `{shard.index}`, `{shard.total}`, `{run.id}`

Bilinmeyen placeholder'lar koşu başlamadan hata verir. Üst shell'deki ortam değişkenleri shard'lara **aktarılmaz** (yalnızca `PATH`, `HOME`, Docker/proxy değişkenleri ve `safety.passEnv`), böylece yerel shell'deki production anahtarları test sunucularına sızmaz. `safety.allowHosts` dışındaki URL'ler reddedilir.

## CLI Komutları

| Komut | Seçenekler / Açıklama |
| --- | --- |
| `shardstack run` | `--shards <n>`, `--files a,b`, `--dry-run` (yalnızca plan), `--cwd <dir>` |
| `shardstack doctor` | Node.js, Docker, Supabase CLI, Playwright, yapılandırma, makine kapasitesi ve artıkları kontrol eder |
| `shardstack clean` | Yarım kalan koşulardan kalan Docker stack, ağ, build klasörü ve kilitleri temizler |
| `shardstack init` | `--yes`, `--dry-run`, `--force`, `--no-next-wrap` |

## Örnek Proje

ShardStack için yapılandırılmış eksiksiz bir Next.js + Supabase + Playwright örneği için [`examples/next-supabase`](examples/next-supabase) klasörüne bakın.

## Desteklenen Özellikler ve Mevcut Sınırlamalar

**Desteklenenler:**
- Paralel shard orkestrasyonu (`shards.max` ve CPU/RAM/disk/inotify kapasitesine göre otomatik ölçekleme)
- Supabase CLI 2 (`config.toml`) ve CLI 3 (`config.jsonc` / `config.json`)
- Next.js (`withShardBuild`) ve özel uygulama framework'leri (`app.framework: 'custom'`)
- Linux ve macOS (Linux'ta CPU sıcaklık koruması ile)

**Mevcut sınırlamalar:**
- **Supabase + Playwright gereklidir:** ShardStack şu an Supabase CLI ve `@playwright/test` kullanan repoları hedefler; Supabase dışı veritabanları veya farklı E2E runner'lar henüz soyutlanmamıştır.
- **Native Windows:** Kod yolları bulunsa da native Windows henüz test edilmemiştir — Windows'ta WSL2 kullanın.
- **macOS sıcaklık koruması:** macOS'ta CPU sıcaklık sensörü okunamadığı için sıcaklık koruması kapalıdır.

## Lisans

MIT — bkz. [LICENSE](LICENSE).
