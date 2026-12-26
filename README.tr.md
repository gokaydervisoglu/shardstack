# shardstack

[![Güncel sürüm](https://img.shields.io/github/v/release/gokaydervisoglu/shardstack?style=for-the-badge&label=Release&color=18181b)](https://github.com/gokaydervisoglu/shardstack/releases/latest)

> **Lisans:** MIT · **Node.js:** `>=22.18.0`
>
> English documentation: [README.md](README.md)

İzole veritabanı örnekleri (**Supabase**, **MariaDB** veya **MySQL**), Playwright shard'ları ve bağımsız uygulama sunucularıyla paralel E2E test orkestrasyonu.

## İçindekiler

- [ShardStack Nedir?](#shardstack-nedir)
- [Paralel Orkestrasyon Nasıl Çalışır?](#paralel-orkestrasyon-nasıl-çalışır)
- [Veritabanı Sağlayıcıları](#veritabanı-sağlayıcıları)
- [Shard İzolasyonu ve Bağımsız Build Yapısı](#shard-i̇zolasyonu-ve-bağımsız-build-yapısı)
- [Gereksinimler ve Kurulum](#gereksinimler-ve-kurulum)
- [Hızlı Başlangıç](#hızlı-başlangıç)
- [GitHub Action](#github-action)
- [Playwright Entegrasyonu](#playwright-entegrasyonu)
- [Next.js Entegrasyonu](#nextjs-entegrasyonu)
- [Özel Framework Desteği ve Build Atlama](#özel-framework-desteği-ve-build-atlama)
- [Yapılandırma (`shardstack.config.ts`)](#yapılandırma-shardstackconfigts)
- [Environment Değişkenleri ve Çok Katmanlı Güvenlik](#environment-değişkenleri-ve-çok-katmanlı-güvenlik)
- [CLI Komutları](#cli-komutları)
- [Örnek Projeler](#örnek-projeler)
- [Desteklenen Özellikler ve Mevcut Sınırlamalar](#desteklenen-özellikler-ve-mevcut-sınırlamalar)
- [Lisans](#lisans)

## ShardStack Nedir?

Veritabanına yazma yapan Playwright E2E testlerini tek bir ortak veritabanı üzerinde çalıştırmak testleri sırayla koşmaya zorlar veya birbirini etkileyen kararsız (flaky) sonuçlara yol açar. **ShardStack**, her shard için **ayrı bir geçici yerel veritabanı, ayrı bir uygulama sunucusu ve ayrı portlar** oluşturarak bu sorunu çözer. Shard'lar veritabanı veya sunucu paylaşmaz; veri değiştiren testler güvenle paralel koşar ve sonuç yeşil ilan edilmeden önce bütünlük kontrolünden geçer.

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

## Paralel Orkestrasyon Nasıl Çalışır?

1. **Test envanteri ve planlama:** Playwright test paketini listeler ve spec dosyalarını shard'lara dağıtır (önceki koşulardan `.shardstack/timings.json` içine kaydedilen sürelere göre en uzundan başlayarak). Aynı spec dosyasındaki testler aynı shard'da kalır.
2. **Paralel shard başlatma:** Her shard için eşzamanlı olarak:
   - izole bir yerel veritabanı (`supabase`, `mariadb` veya `mysql`) kendi proje kimliği (`ss_<runId>_<index>`), port(lar)ı ve yalnızca `127.0.0.1` üzerine bağlı Docker ağıyla ayağa kaldırılır;
   - çözümlenen ortam değişkenleri çok katmanlı güvenlik denetiminden geçirilir;
   - tanımlıysa `migrate` ve `seed` komutları shard veritabanına karşı çalıştırılır;
   - uygulama ayrı bir build klasörüne derlenir (`custom` modda `app.build: null` verilirse shard başına derleme atlanır);
   - uygulama shard portunda başlatılır, `app.readyPath` hazır olunca Playwright testleri çalıştırılır.
3. **Bütünlük doğrulaması:** Planlanan her testin tam bir kez koştuğunu, `test.skip()` çağrılarının gerekçeli olduğunu, plansız test koşmadığını ve koşu sırasında kaynak dosyaların değişmediğini kontrol eder.
4. **Otomatik temizlik:** Başlatılan tüm veritabanı stack/konteynerlerini, Docker ağlarını, volume'larını, build klasörlerini ve süreçleri — hata veya `Ctrl-C` durumunda bile — temizler.

**Çıkış kodları:** `0` yeşil, `1` test hatası, `2` koşu güvenilir değil (shard ayağa kalkmadı, eksik/çift test, gerekçesiz skip, koşu sırasında kaynak değişimi, kesinti veya varsayılan ayarda eksik temizlik).

## Veritabanı Sağlayıcıları

ShardStack sıfır dış bağımlılıklı birleşik bir `database` sağlayıcı arayüzü kullanır:

### Supabase (varsayılan)
```ts
import { defineConfig } from 'shardstack';

export default defineConfig({
  app: { dir: '.' },
  database: { provider: 'supabase', dir: 'supabase' }, // veya geriye dönük: supabase: { dir: 'supabase' }
  playwright: { config: 'playwright.config.ts' },
  env: {
    NEXT_PUBLIC_SUPABASE_URL: '{supabase.url}',
    NEXT_PUBLIC_SUPABASE_ANON_KEY: '{supabase.anonKey}',
    SUPABASE_SERVICE_ROLE_KEY: '{supabase.serviceRoleKey}',
    NEXT_PUBLIC_SITE_URL: '{app.url}',
  },
});
```
Mevcut `supabase: { ... }` ve `ports.supabase` yapılandırmaları değişiklik gerektirmeden desteklenmeye devam eder; daha sıkı veritabanı güvenlik kontrolleri (shard port bağlama ve gölgelenmeyen `.env*` taraması) Supabase koşularında da uygulanır.

### MariaDB ve MySQL
```ts
import { defineConfig } from 'shardstack';

export default defineConfig({
  app: {
    dir: 'server',
    framework: 'custom',
    build: null, // önceden derlenmiş veya runtime yapılandırılan uygulamalarda shard başına build atlanır
    start: 'node dist/server.js --port {port}',
    readyPath: '/health',
  },
  database: {
    provider: 'mariadb', // veya 'mysql'
    image: 'mariadb:11.4', // varsayılanlar: 'mariadb:11.4' | 'mysql:8.4'
    tmpfs: true,
    // initDir: 'db/init', // isteğe bağlı salt okunur /docker-entrypoint-initdb.d bağlama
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

Her MySQL/MariaDB shard'ı yalnızca `127.0.0.1:<port>` adresine bağlı kendi Docker konteynerinde, süreç ortamı üzerinden aktarılan (CLI argümanında görünmeyen) rastgele geçici parolalarla, isteğe bağlı `tmpfs` depolamayla, TCP hazırlık doğrulamasıyla ve `dev.shardstack.project` etiketli güvenli temizlikle çalışır.

## Shard İzolasyonu ve Bağımsız Build Yapısı

- **Portlar:** `k`. shard (1'den başlayarak) `ports.app + k` uygulama portunu (varsayılan `3101+`) ve aktif sağlayıcının tahsis ettiği veritabanı port(lar)ını alır (varsayılan Supabase `24010+` 10'luk bloklar, MariaDB/MySQL `33101+` tekil portlar).
- **Bağımsız build:** Next.js gibi framework'ler `NEXT_PUBLIC_*` değişkenlerini build sırasında gömdüğü için her shard `.shardstack-build/` altında kendi derleme klasörünü kullanır. Çalışma anında yapılandırılan Node/API sunucularında `app.framework: 'custom'` ve `app.build: null` ile gereksiz shard başı derleme atlanabilir.
- **Monorepo desteği:** `@playwright/test` paketi Playwright config klasörü, `app.dir` ve depo kökü sırasıyla çözümlenir.
- **Log ve raporlar:** Koşu logları, `plan.json`, shard bazlı JSON/blob raporları ve birleştirilmiş HTML rapor `.shardstack/runs/<runId>/` altında tutulur (son 5 koşu saklanır).

## Gereksinimler ve Kurulum

- **Node.js:** `>=22.18.0`
- **Docker:** Docker Engine, Docker Desktop veya OrbStack
- **Supabase CLI:** `>=2.0.0` (yalnızca `supabase` sağlayıcısında gereklidir)
- **Playwright:** `@playwright/test` `>=1.45`
- **İşletim Sistemi:** Linux, macOS veya Windows üzerinde WSL2

```sh
npm install --save-dev shardstack
# veya
pnpm add -D shardstack
```

## Hızlı Başlangıç

```sh
npx shardstack init                          # Supabase, Prisma MySQL/MariaDB veya Compose'u algılar
npx shardstack init --provider mariadb       # veya supabase | mariadb | mysql açıkça seçilebilir
npx shardstack doctor                        # Docker, sağlayıcı, güvenlik ve makine kapasitesini doğrular
npx shardstack run                           # testleri paralel shard'larda çalıştırır
```

`init` şu dosyaları oluşturur veya günceller:

| Dosya | Amaç |
| --- | --- |
| `shardstack.config.ts` | Dizin yolları, veritabanı sağlayıcısı ve shard bazlı environment şablonları |
| `playwright.shard.config.ts` | Mevcut Playwright yapılandırmasını `shardConfig(base)` ile sarmalar |
| `next.config.*` | Export'u `withShardBuild()` ile sarmalar (Next.js projeleri) |
| `package.json` | `test:e2e:parallel` script'ini ekler |
| `.gitignore` | `.shardstack/` ve `.shardstack-build/` klasörlerini hariç tutar |

Mevcut `playwright.config.ts`, `next dev` ve normal `next build` davranışları değişmez.

## GitHub Action

ShardStack yapılandırması hazır ve npm kilit dosyasında `shardstack@0.4.0` bulunan bir projenin workflow’una bu işi ekleyin. GitHub’ın sunduğu Linux runner’ı veya Bash ve Docker kurulu güvenilir bir self-hosted Linux runner kullanın. Projenizin tarayıcılarını ve gerekiyorsa Supabase CLI’ı kurun. KVM veya benchmark kurulumu gerekmez.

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

Action projedeki CLI’ı çalıştırır ve GitHub Job Summary’ye sonuçları yazar. Alt dizin için `working-directory` ayarlayın ve bağımlılıkları aynı dizinde kurun. Bağımlılıklar henüz kurulmadıysa `install: 'true'` ile Action’ın `npm ci` çalıştırmasını sağlayabilirsiniz. Özel `outDir` kullanıyorsanız `out-dir` değerini eşleştirin. `files` ile virgülle ayrılmış spec adları verebilirsiniz.

Çıktılar `exit-code`, `run-id`, `summary-path` ve mevcutsa `report-path` ile `shard-report` (shard metrikleri JSON dosyası) alanlarını içerir. Dosyaları ayrıca yüklemezseniz runner’da kalır. Ayrılmış Linux runner’larında `sample-host: 'true'` ile sistem genelindeki CPU ve RAM ölçümlerini `host-report` üzerinden alabilirsiniz.

Temiz CI checkout’larında doğrulanmış süre geçmişini saklamak için (#36) isteğe bağlı `timing-cache` girdisini açabilirsiniz (depo, suite, runner profili ve şema sürümüne göre ayrılır; anahtarlar her koşuda yenilenir; yalnızca doğrulanmış ölçümler kaydedilir; rapor, log ve sırlar önbelleğe alınmaz; güvenilmeyen fork / `pull_request_target` bağlamları yazamaz; önbellekte test adları yer alır):

```yaml
      - uses: gokaydervisoglu/shardstack@action-v1.0.0 # veya timing-cache içeren yeni Action sürümü
        with:
          shards: '3'
          timing-cache: 'true'
          # Self-hosted kalıcı dizin (actions/cache atlanır):
          # timing-cache-dir: /var/cache/shardstack-timings
          # İsteğe bağlı donanım profili:
          # timing-cache-profile: self-hosted-4cpu
          # Kapatmak için 'false', yalnızca okumak için 'restore-only' kullanın.
```

> **Not:** Action ve npm CLI sürümleri birbirinden bağımsız yayımlanır. Durumsuz koşular için `timing-cache-save: 'never'` veya `timing-cache: 'false'` ayarlayabilirsiniz.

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

`devDependencies` (ve `shardstack`) kurulu olmayan production derlemelerinin orijinal yapılandırmayı sorunsuz yükleyebilmesi için `shardstack/next` modülünü `process.env.SHARDSTACK_BUILD_DIR` kontrolüyle yükleyin (`shardstack init` bu kalıbı otomatik yazar):

```ts
// next.config.ts (Next.js tarafından CommonJS olarak derlenir)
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

CommonJS (`next.config.cjs`) için `process.env.SHARDSTACK_BUILD_DIR ? require('shardstack/next').withShardBuild(nextConfig) : nextConfig`, ESM (`next.config.mjs`) için `await import('shardstack/next')` kullanın. Statik üst düzey import `shardstack` kuruluyken çalışmaya devam eder ancak `shardstack doctor` uyarı verir. `shardstack run` dışında yapılandırma hiç değişmez; shard koşusunda her shard kendi `distDir` ve izole TypeScript ayarını alır.

## Özel Framework Desteği ve Build Atlama

Next.js dışındaki projelerde `app.framework: 'custom'` seçip `{buildDir}` ve `{port}` yer tutucularıyla kendi `build` / `start` komutlarınızı verebilir veya önceden derlenmiş uygulamalarda `app.build: null` ile shard başına derlemeyi atlayabilirsiniz:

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

## Yapılandırma (`shardstack.config.ts`)

`.ts`, `.mts`, `.mjs`, `.js` ve `.json` yapılandırma dosyaları desteklenir.

| Alan | Varsayılan | Açıklama |
| --- | --- | --- |
| `name` | `null` | `shardstack monitor` içinde gösterilen isteğe bağlı kararlı proje adı (yalnızca görüntüleme amaçlı; belirtilmezse dizin adı çakışmalarda üst dizinle ayrıştırılır) |
| `app.dir` | `.` | Uygulama klasörü (monorepo için örn. `server` veya `web`) |
| `app.framework` | `next` | `next` veya `custom` |
| `app.build` | `next build` | Derleme komutu (`custom` modda `{buildDir}` desteklenir; `null` ile atlanabilir) |
| `app.start` | `next start --hostname 127.0.0.1 --port {port}` | Başlatma komutu (`{port}` içermelidir) |
| `app.readyPath` | `/` | Uygulama hazır olduğunda HTTP `< 500` dönen uç |
| `database` | `{ provider: 'supabase', ... }` | Veritabanı sağlayıcı ayarı (`supabase`, `mariadb` veya `mysql`) |
| `supabase` | `{ dir: 'supabase', ... }` | `database: { provider: 'supabase', ... }` için geriye dönük kısayol |
| `preflight` | `null` | Herhangi bir shard veritabanı veya build başlamadan önce koşu başına bir kez çalışan komut (veya komut dizisi, örn. `npx tsc --noEmit`) |
| `migrate` | `null` | Veritabanı ayağa kalktıktan sonra `seed` öncesi shard başına çalışan komut |
| `seed` | `null` | Veritabanı (ve varsa `migrate`) sonrası shard başına çalışan komut |
| `ports` | `app: 3100, database: 24000 (supabase) / 33100 (mysql/mariadb), autoReplan: false` | Temel portlar, adım (`ports.supabase` alias olarak korunur) ve sabitlenmemiş port grupları için isteğe bağlı otomatik yeniden planlama |
| `network.poolCapacity` | `null` | İsteğe bağlı bilinen Docker bridge ağ havuzu kapasitesi (belirtilmezse ve Docker bildirmezse bilinmiyor olarak raporlanır) |
| `network.reuse` | `false` | Koşular arasında boşta kalan port-slot/kullanıcı bazlı loopback bridge ağlarını (`shardstack-<owner>-<port>`) yeniden kullanır; boşta olanları `shardstack clean --networks` ile silin |
| `network.subnetPool` | `null` | ShardStack’in oluşturduğu ağlar için isteğe bağlı açık IPv4 CIDR havuzu (`{ base: '10.220.0.0/16', size: 24 }`) |
| `supabase.auth` | `{ redirectMode: 'preserve', originMap: {}, adaptEmailTemplates: true }` | Redirect wildcard/origin koruma modu (`'preserve'` veya `'legacy'`), açık origin eşleme ve izole e-posta şablon/konu uyarlaması |
| `shards.max` | `8` | Maksimum shard sayısı (`doctor` makine ve bilinen Docker ağ kapasitesine göre sınırlar) |
| `shards.setupConcurrency` | `null` | Eşzamanlı shard setup aşamaları için isteğe bağlı üst sınır (`1..32` veya sınırsız için `null`) |
| `shards.reserve.networks` | `2` | Ağ kapasitesi bilindiğinde ayrılan Docker bridge ağ payı (headroom) |
| `scheduler` | `{ mode: 'independent', waitTimeoutSec: 600 }` | Aynı makinedeki eşzamanlı projeler arası koordinasyon (`independent`, `exclusive` veya `shared`) |
| `dockerTracking.allowCleanup` | `false` | `trackDockerResource(..., { mode: 'cleanup' })` ile kaydedilen test kaynaklarının temizlenmesine izin verir (varsayılan yalnızca gözlem) |
| `env` | `{}` | Placeholder destekli shard bazlı environment değişkenleri |
| `safety.allowHosts` | `127.0.0.1, localhost, ::1` | Shard env içindeki URL/DSN/host değerleri için izin verilen host'lar |
| `safety.passEnv` / `forbidEnv` | `[]` | Üst shell'den geçirilecek / yasaklanacak değişken listeleri |
| `skips` | `reason` | `reason` (gerekçeli skip) veya `file` (`shardstack.skips.json`) |
| `temperatureGuard.maxC` | `100` | Linux CPU sıcaklığı bu eşiğe ulaşırsa build bekletilir (`0` kapatır) |
| `timeoutMin` | `60` | Toplam koşu zaman aşımı (dakika) |
| `strictCleanup` | `true` | Veritabanı veya servis temizliği eksik kalırsa çıkış kodu 2 olur. `false` seçilirse uyarı verilir ve testlerin çıkış kodu korunur. |
| `failFastSetup` | `true` | İlk kritik setup hatasından sonra bekleyen/çalışan kardeş shard setup'larını durdurur (normal test hataları devam eder) |

### Portlar, Docker ağları, host koordinasyonu ve dayanıklılık

- **Aktif port ön denetimi ve geçici aralık uyarıları:** `doctor` ve `run` herhangi bir DB veya build başlamadan önce aktif uygulama, veritabanı, Supabase (`exclude` ve kapalı servisleri dikkate alarak) ve yayınlanan sidecar portlarını denetler. Yalnızca veritabanı modunda (`app.start: null`) uygulama portu denetlenmez. İşletim sisteminden okunan geçici (ephemeral) veya ayrılmış port aralıklarıyla çakışma varsa evrensel bir Linux eşiği varsaymadan uyarı verilir. Config'de sabitlenen `ports.*` değerleri her zaman korunur; sabitlenmemiş varsayılan bloklar `ports.autoReplan: true` veya `scheduler.mode: 'shared'` ile otomatik yeniden planlanabilir. Uygulama hazırlık kontrolü dinleyici süreç sahipliğini de doğrular; böylece ön denetim sonrası başka bir sunucu portu alsa bile hazır sayılmaz.
- **Docker ağ kapasitesi ve ön tahsis geri alma:** `doctor`, shard başına ağ talebini (0, 1 veya 2 bridge ağı — Supabase CLI ağları ve `network.internal` dahil), bilinen kısıtları (mevcut bridge ağları, aktif rezervasyonlar, `shards.reserve.networks` payı) ve bilinmeyen havuz kapasitesini ağ oluşturmadan ayrı ayrı raporlar. Otomatik planlar daraltma nedenini açıklar; açık `--shards` istekleri sessizce düşürülmez ve `isolateNetwork` sessizce kapatılmaz. DB başlamadan önce sahip olunan ağlar topluca ayrılır; havuz tükenirse yalnızca bu koşunun oluşturduğu ağlar geri alınır.
- **Host koordinasyonu (`scheduler`):** Varsayılan `independent` (projeler arası engelleme yok). İsteğe bağlı `exclusive` (FIFO sırada sınırlı `waitTimeoutSec` beklemeli tek koşu) veya `shared` (CPU, RAM, Docker ağı ve portların atomik tahsisi; sabitlenmemiş portları aktif rezervasyonların etrafından otomatik yeniden planlar). Koordinasyon sınırı **işletim sistemi kullanıcısı**, **geçici dizin (`TMPDIR`)** ve **Docker motoru/context'i** (veya aynı kullanıcı altında açık `scheduler.scope`) ile belirlenir. `shardstack monitor` bekleme nedenini ve etkin tahsisi salt okunur gösterir.
- **Yarışsız kilitler, ortak preflight ve iptal yayılımı:** Çıktı kilidi (`outDir`) `timings.json`, `summary.json`, `last-run.json` ve eski koşu temizliği bitene kadar tutulur; eski kilit devralma ve bırakma atomik olarak yapılır (PID yeniden kullanımı ve yarım yazılmış kayıtlar dahil). Paylaşılan `app.dir` için ayrı bir kanonik mutasyon kilidi kullanılır (farklı `outDir` kullanan koşuları korurken ayrı git worktree'leri birbirini engellemez). İsteğe bağlı `preflight` tüm veritabanı ve build'lerden önce bir kez çalışır; `failFastSetup` kritik setup hatalarında gereksiz kardeş kurulumları durdururken normal test hataları devam eder; `SIGINT`, `SIGTERM` ve zaman aşımları sağlayıcı süreçleri, hazırlık beklemeleri, build, test çalıştırıcıları ve GitHub Action üzerinden temizliği bozmadan yayılır.

### Süre ölçümü, gözlemlenebilirlik, test Docker takibi ve hata sınıflandırması

- **Hook dahil `node-test` süreleri ve kısmi süre saklama:** `node-test` raporlayıcısı doğrulanmış dosya bazlı `test:summary` süresini tercih eder (üst düzey `before`/`after` ve iç içe hook’ları çift saymadan kapsar) ve ölçüm kaynağını `.shardstack/timings-meta.json` içinde saklar. Bir shard raporunu kaybettiğinde koşu yine çıkış kodu `2` verir; ancak sağlıklı kardeş shard’ların doğrulanmış ölçümleri eksik, hatalı, kesilmiş veya filtrelenmiş anahtarlar silinmeden (`prune: false`) güncellenir. Genel iptal, kaynak değişimi, yinelenen veya yanlış atanan sonuçlar engellenir.
- **Aşama bazlı metrikler:** `summary.json`, `status.json` ve GitHub Action `shard-metrics.json` dosyaları aşama bazlı süreleri (`db`, `services`, `migrate`, `seed`, `build`, `app_start`, `test`, `cleanup`) kaydeder; CLI toplam süresini, aralık birleşimiyle hesaplanan paralel aşama süresini (`wallMs`) ve kümülatif shard iş toplamını (`sumMs`) ayrı tutar; atlanan aşamaları (`null`) `0 ms` koşulardan ayırır.
- **Monitor dosya ilerlemesi ve kararlı proje adları:** `node-test` paketlerinde `shardstack monitor`, tamamlanan/planlanan dosya sayısını gözlenen test sayılarından ayrı gösterir (birimler karıştırılmaz). `shardstack.config.*` içindeki `name` alanı iç içe çalışma dizinlerini tüm monitor görünümlerinde tutarlı etiketler; belirtilmezse aynı taban adına sahip dizinler üst dizin parçasıyla otomatik ayrıştırılır. Görünen ad kilitleri, `--cwd` filtresini veya temizlik sahipliğini etkilemez.
- **Testlerin oluşturduğu Docker kaynaklarının açık takibi:** Test kodu `'shardstack'` üzerinden `trackDockerResource({ kind, id, mode })` çağırarak (veya `SHARDSTACK_DOCKER_TRACK_FILE` dosyasına JSON satırı ekleyerek) ek konteyner, ağ veya volume kaydedebilir. Varsayılan `mode: 'observe'` kayıtları yalnızca monitor metriklerine tekilleştirilerek eklenir ve asla silinmez. Temizlik için hem `dockerTracking: { allowCleanup: true }` hem de `mode: 'cleanup'` ile birlikte canlı `docker inspect` kimlik/zaman damgası veya ShardStack etiket doğrulaması gerekir. Yabancı konteynerlerle paylaşılan ağlar, kayıtsız kaynaklar, Docker imajları/build önbellekleri, harici host süreçleri ve shard dışı host dosyaları proje temizliği sorumluluğundadır.
- **Bağlayıcı olmayan hata tanılaması:** Başarısız testler ve flaky tekrarlar muhafazakâr tanılama kategorisi (`assertion`, `timeout`, `browser`, `network`, `db`, `resource`, `setup`, `unknown`) ve önceki başarısız deneme kanıtlarını (`priorFailures`) çıkış kodunu değiştirmeden ve otomatik tekrar başlatmadan saklar. Herkese açık Action metriklerinde yalnızca izinli sayısal kategori sayıları yayımlanır; özel hata metinleri aktarılmaz.

### Test sonuçları ve temizlik

- `node-test` çalıştırıcısı planı ve süreleri **dosya** bazında tutar. İlerleme ve sonuçlar **tek tek testleri** sayar. Ad filtresi nedeniyle bile olsa planlanan bir dosyada hiç test bulunmazsa `NODE_NO_TESTS` ve çıkış kodu 2 döner. İzinli atlamalar test sayılır. TODO kayıtları ayrı gösterilir ve atlama izni gerektirmez.
- `skips: 'reason'` kullanırken aynı dosyada geçen testler olsa bile her atlama için gerekçe belirtin. `skips: 'file'` kullanırken `shardstack.skips.json` içinde her izinli anahtara boş olmayan bir metin yazın. Anahtarı çıktıdan kopyalayın. Örneğin `node-test|cart.test.mjs|case:cart › checkout#2` aynı adlı ikinci testi belirtir. Eski `node-test|cart.test.mjs|cart.test.mjs` anahtarı dosyadaki tüm atlamalara izin verir. Geçersiz kalan kayıtlar dosya filtresinden önceki tam listeye göre belirlenir. Dinamik Node test adlarında yalnızca dosyanın varlığı denetlenebilir.
- Çıkış kodu 2 olduğunda süre geçmişi korunur. Normal test hatalarında (çıkış kodu 1) geçen plan öğelerinin süreleri güncellenebilir.
- `CLEANUP_INCOMPLETE` durumunda `summary.json` içindeki `cleanupFailed` listesini inceleyin ve `npx shardstack clean` çalıştırın. Otomatik Supabase temizliği için aynı kullanıcıya, geçici kayıt dizinine ve Docker motoruna ait özel sahiplik kaydı gerekir. Sahip süreç hâlâ çalışıyorsa kaynaklar korunur. Eski sürümlerden kalanlar dahil sahipliği doğrulanamayan kaynakları elle inceleyin.

### Supabase yapılandırması

ShardStack dönüşümü veritabanını başlatmadan önce doğrular ve yalnızca shard kopyasını değiştirir. Eksik `api` ve `db` tabloları shard portlarıyla oluşturulur. `auth` bölümü varsa eksik `site_url` eklenir. TOML için tırnaksız anahtarlar, standart tablolar, tek satırlı metinler, ondalık sayılar, mantıksal değerler ve birden fazla satıra yayılan diziler desteklenir. Satır içi tablolar veya çok satırlı metinler gibi desteklenmeyen yapılar koşuyu durdurur. Desteklenen biçimi veya uyumlu bir CLI ile tek bir `config.jsonc` ya da `config.json` kullanın.

- **Redirect doğruluğu (`supabase.auth.redirectMode`):** Varsayılan `'preserve'` modu wildcard desenlerini (`*`, `**`, kaçış karakterleri), sorgu/fragment kısımlarını, boş listeleri ve ayrı yerel portları fazladan `/**` eklemeden korur. Eski genel izin davranışına ihtiyaç duyan projeler geçiş sürecinde `supabase: { auth: { redirectMode: 'legacy' } }` ayarlayabilir.
- **Açık origin eşleme ve e-posta şablonları (`supabase.auth.originMap`, `adaptEmailTemplates`):** Mümkün olduğunda yerel `{{ .SiteURL }}` ve `{{ .RedirectTo }}` değişkenlerini tercih edin. Sabit yerel adres içeren şablon ve konu alanları `<workdir>/supabase/.shardstack-templates/` altında oluşturulan özel kopyalarda uyarlanır (kaynak dosyalar değiştirilmez, sembolik bağlantı üzerinden yazılmaz ve proje kökü dışına çıkan yollar reddedilir). Çoklu origin için `originMap` (örn. `{ 'http://127.0.0.1:3001': '{service.admin.url}' }`) tanımlayın.

### Yeniden kullanılabilir shard ağları ve Docker 28+ izole ağ geçitleri

- `network: { reuse: true }` (isteğe bağlı) ayarlandığında boşta kalan, kullanıcı ve port slotu bazlı loopback bridge ağları (`shardstack-<owner>-<port>`) koşular arasında korunur; böylece ana makinedeki tarayıcılarda (örn. Linux Chrome) tekrarlanan bridge IP değişikliklerinden doğan `ERR_NETWORK_CHANGED` kopmaları önlenir. Dolu veya farklı sahiplik/bağlama ayarlı ağlar başlatmadan önce reddedilir. Koşu sonu temizliği ve düz `shardstack clean` bu ağları korur; boşta olanları silmek için `npx shardstack clean --networks` çalıştırın.
- İzole `--internal` ağlar Docker 28+ üzerinde otomatik olarak `com.docker.network.bridge.gateway_mode_ipv4=isolated` kullanır (host IP adresi eklemez) ve eski motorlarda bu seçenek olmadan geri dönüş yapar.
- Kalıcı ağlar Docker’ın varsayılan havuzunu dolduruyorsa `network: { subnetPool: { base: '10.220.0.0/16', size: 24 } }` ile çakışmayan alt ağlar tahsis edin.

## Environment Değişkenleri ve Çok Katmanlı Güvenlik

`env`, `migrate`, `seed`, `app.build` ve `app.start` alanlarında kullanılabilen placeholder'lar:
- Genel veritabanı: `{db.url}`, `{db.host}`, `{db.port}`, `{db.name}`, `{db.user}`, `{db.password}`, `{db.rootPassword}` (MySQL/MariaDB için), `{db.container}`, `{db.network}`
- İç ağ ve sidecar servisler: `{network.internal}`, `{service.<name>.container}`, `{service.<name>.port}`, `{service.<name>.url}`
- Test çalıştırıcıları: varsayılan `runner: { type: 'playwright' }`; ayrıca `{ type: 'node-test', dir, pattern, concurrency }` ve `{ type: 'command', command, dir, pattern }` desteklenir (yalnızca veritabanı testleri için `app.start: null` kullanılabilir)
- Supabase: `{supabase.url}`, `{supabase.dbUrl}`, `{supabase.anonKey}`, `{supabase.serviceRoleKey}`, `{supabase.publishableKey}`, `{supabase.secretKey}`, `{supabase.jwtSecret}`, `{supabase.mailUrl}`
- Shard, uygulama ve çıktı dizinleri: `{app.url}`, `{app.port}`, `{port}`, `{buildDir}`, `{shard.index}`, `{shard.total}`, `{run.id}`, `{run.dir}`, `{shard.dir}`, `{shard.outputDir}` (`.../shard-<n>/artifacts`, shard adımlarından önce oluşturulur ve `SHARDSTACK_RUN_DIR`, `SHARDSTACK_SHARD_DIR`, `SHARDSTACK_SHARD_OUTPUT_DIR` ortam değişkenleri olarak aktarılır; `doctor`/dry-run dizin oluşturmadan yolları çözer; kontrol dosyaları `{shard.dir}` altında ayrı korunur)

ShardStack, bir shard'ın canlı veya yerel geliştirme veritabanına yanlışlıkla bağlanmasını birden fazla bağımsız katmanla engeller:
1. **Yerel Docker doğrulaması:** Uzak `DOCKER_HOST` ve uzak Docker context'leri (`ssh://`, uzak `tcp://`) reddedilir; migration veya testler başlamadan önce shard'ın `127.0.0.1:<port>` loopback ucunun MySQL/MariaDB protokolüyle yanıt verdiği doğrulanır.
2. **Etkin çocuk ortam ve komut doğrulaması:** Üst shell değişkenleri bütünüyle aktarılmaz. Hem `config.env` hem de `safety.passEnv` üzerinden geçirilen kullanıcı değişkenleri (ek olarak çözümlenmiş `migrate`, `seed`, `app.build` ve `app.start` komutları) çalıştırma öncesinde denetlenir.
3. **Yapısal URI, DSN ve ayrık değişken çözümlemesi:** `mysql://`, `mysql2://`, `mariadb://`, `postgres://`, `postgresql://`, `jdbc:*`, `@tcp(...)` / `@unix(...)`, key=value DSN'ler, sorgu parametreleri (`?socket=`, `?host=`, `?port=`), çoklu-host adresleri ve ayrık değişkenler (`DB_HOST`, `MYSQL_HOST`, `PGHOSTADDR`, `DB_PORT`, `MYSQL_TCP_PORT`, `MYSQL_UNIX_PORT`, `PGSERVICE`) yapısal olarak denetlenir. Bozuk veritabanı URL'leri reddedilir.
4. **Shard port bağlama doğrulaması:** Yalnızca `127.0.0.1` loopback olması yeterli sayılmaz (ör. yerel MariaDB veya SSH tünellenmiş `127.0.0.1:3306` riskine karşı). Veritabanı hedeflerinin açık port içermesi ve o shard'a tahsis edilen veritabanı port(lar)ıyla eşleşmesi zorunludur; ayrık DB host değişkenleri eşlik eden bir port değişkeni gerektirir.
5. **`.env*` sızıntı denetimi:** Depo kökü, `app.dir` ve Playwright config klasörü altındaki `.env`, `.env.local`, `.env.development*`, `.env.test*` ve `.env.production*` dosyalarında `config.env` ile gölgelenmeyen veritabanı değişkenleri denetlenir; mevcut bir `.env*` dosyası okunamazsa koşu güvenli biçimde durdurulur (parola değerleri hiçbir çıktıya yazılmaz).
6. **Konteyner, ağ, kimlik ve temizlik yalıtımı:** MySQL/MariaDB konteynerleri `--init`, `--security-opt no-new-privileges:true` ve `--cap-drop ALL` (yalnızca başlangıç için gerekli asgari yeteneklerle) ile çalışır; yalnızca `127.0.0.1` üzerine yayın yaptığı başlatma sonrası `docker inspect` ile doğrulanır (doğrulama başarısız olursa otomatik geri alınır); parolalar CLI argümanı yerine süreç ortamından verilir; uygulama ve DB portlarının boş olduğu başlatmadan önce doğrulanır; koşu dizin ve kilitleri kullanıcıya özel izinlerle (`0700`/`0600`, UID bazlı kayıt dizini) tutulur ve artık temizliği yalnızca ShardStack'in `dev.shardstack.managed=true`, `dev.shardstack.owner` ve `dev.shardstack.project` etiketleriyle sınırlıdır.

> **Güven sınırı:** `migrate`, `seed`, `app.build`, `app.start`, `database.initDir` SQL betikleri ile uygulama/test kodunuz makinenizde çalışan güvenilen kodlardır. Veritabanı parolalarını komut argümanlarına gömmek yerine `env` değişkenlerinden okumanız önerilir.

## CLI Komutları

| Komut | Seçenekler / Açıklama |
| --- | --- |
| `shardstack run` | `--shards <n>`, `--files a,b`, `--workers <file>`, `--scheduler independent\|exclusive\|shared`, `--wait-timeout <sec>`, `--dry-run` (yalnızca plan), `--cwd <dir>` |
| `shardstack monitor` | Aynı kullanıcıya ait koşuları izler. Çıktı seçenekleri `--once`, `--json`, `--jsonl` |
| `shardstack doctor` | Node.js, Docker, sağlayıcı araç/dosyaları, güvenlik, Playwright, makine kapasitesi ve artıkları kontrol eder |
| `shardstack clean` | `--networks` (bu kullanıcıya ait boşta kalan yeniden kullanılabilir slot ağlarını da siler); yarım kalan koşulardan kalan tüm sağlayıcılara ait Docker stack/konteyner, ağ, volume, build klasörü ve kilitleri temizler |
| `shardstack init` | `--provider supabase\|mariadb\|mysql`, `--yes`, `--dry-run`, `--force`, `--no-next-wrap` |

### Dağıtık işçiler (MVP, `#11`)

Tek bir test paketini birden fazla güvenilen Linux makinede (ör. yerelde 4 shard + uzak VM'de 8 shard), ek npm bağımlılığı ve açık port olmadan kalıcı OpenSSH stdio kanallarıyla çalıştırın:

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

**MVP garantileri ve sınırları:**
- Global shard kimliği (`ss_<runId>_<index>`, `SHARDSTACK_SHARD_INDEX`) her makinenin yerel port/slot düzeninden (`slotIndex: 1..K_w`) ayrılır; farklı makineler aynı yerel portları çakışmadan kullanır.
- Planlamadan önce tüm işçilerde önceden hazırlanmış temiz Git checkout, `HEAD`, kilit dosyaları, ShardStack/runner sürümü (`node-test` için birebir Node.js sürümü), sağlayıcı ve etkin yapılandırma eşliği doğrulanır (`--dry-run` shard başlatmadan planı gösterir). Git temizliğinin bozulmaması için `workers.json` dosyasını depo dışında tutun, `.gitignore`'a ekleyin veya hassas olmayan bir envanteri commit edin.
- SSH üzerinden koordinatör ortam/gizli bilgi aktarımı yapılmaz: OpenSSH `-F /dev/null`, kapalı yönlendirme/multiplexing ve dar bir `sshOptions` izin listesiyle çalışır. Çözümlenebilir hostname/IP ile açık `user`, `port` ve gerekirse `identityFile` kullanın; her işçi kendi operatör kontrollü ortamını ve yerel Docker daemon'ını kullanır.
- Sıkı shard kabul katmanı tam atanan test anahtarlarını, runner şemasını, çıkış kodunu, terminal `RUN_DONE` bütünlüğünü, koordinatör ve tüm işçilerde kaynak temizliğini ve **zorunlu temizlik onayını** denetler (`strictCleanup: false` olsa bile doğrulanamayan/eksik temizlik her zaman çıkış kodu `2` üretir).
- `failFastSetup` küme genelinde kurulumu iptal eder; monotonik lease heartbeat mekanizması koordinatör düşerse yerel temizliği tetikler. Dağıtık süreler tek-makine `timings.json` geçmişini bozmadan `timings-distributed.json` dosyasına yazılır.
- Linux ↔ Linux ve `playwright` / `node-test` desteklenir (`command` runner dağıtık modda reddedilir). Dağıtık `status.json` `schemaVersion: 2` kullanır; merkezi `shardstack monitor` uzak PID/port/Docker sorgusu yapmadan işçi bazlı durumu, ilerlemeyi, portları, süreyi ve temizliği gösterir (MVP'de uzak CPU/RAM alanları `null` kalır). Otomatik kaynak eşitleme, kirli overlay, dağıtık HTML rapor birleştirme, karma işletim sistemi, herkese açık `plan`/`worker`/`merge` CLI komutları ve otomatik shard yeniden atama Faz 3C kapsamındadır.

### Canlı izleme

Depo kökünde iki ayrı terminal açın. İlk terminalde monitor’ü, ikincisinde koşuyu başlatın. Örnek için Docker ve örneğin npm bağımlılıkları gerekir.

```sh
node bin/shardstack.mjs monitor --interval 500
node bin/shardstack.mjs run --cwd examples/node-mariadb --shards 2
```

`shardstack monitor` varsayılan olarak aynı işletim sistemi kullanıcısının kayıtlı koşularını gösterir. `--cwd <dizin>` ve `--run <id>` ile filtreleyin. Aynı depoda koşu kilidi geçerlidir. Monitor yapılandırmayı çalıştırmaz, port açmaz, kayıt silmez ve koşuya sinyal göndermez. `q` ile çıkın. ↑/↓ shard seçer, Tab bir sonraki koşuya geçer, j/k kaydırır, p portları, d Docker ayrıntılarını gösterir, r yeniler.

Terminal dışında varsayılan çıktı tek tablodur (`--once`). `--json` bir anlık görüntü, `--jsonl` her yenilemede bir JSON satırı verir (şema v1, `MonitorSnapshot`). `--interval 1000` varsayılandır, alt sınır 250 ms’dir. Docker yaklaşık üç saniyede bir örneklenir. `--no-docker` bu sorguları kapatır. Bilinmeyen ölçümler JSON’da `null` olur. Linux’ta ilk CPU ölçümü ve macOS ölçümleri `ps` değeridir. Sonraki Linux ölçümleri mümkünse örnekler arası CPU tüketimini gösterir. RAM süreç ağacının RSS toplamıdır. Docker verisi varsa tabloya eklenir. Port sahipliği görünmüyorsa dinleyici `~` ile işaretlenir. Çakışma uyarısı `!` planlanan portların kesişmesini de kapsar.

Koşu dizininde `status.json` aşamaları ve temizliği, shard dizininde `progress.json` test sayılarını tutar. Playwright tekrarları tek test sayılır. Node testlerinde üst düzey sonuçlar sayılır, toplam bilinmez. Özel komutta ilerleme `null` olur. Tamamlanan koşu JSONL akışında son bir kez görünür. Etkileşimli ekranda yeni bir koşu beklenirken son gözlemlenen sonuç görünür kalır. İlerleme çubukları ve tahmini süreler için en az 96 sütun kullanın. Renkleri kapatmak için `NO_COLOR=1` ayarlayın. Kısa aşamalar iki yenileme arasında bitebilir. Kesin sonuç için `summary.json` dosyasına bakın.

## Örnek Projeler

- [`examples/next-supabase`](examples/next-supabase) — Next.js + Supabase + Playwright
- [`examples/node-mariadb`](examples/node-mariadb) — Node.js + MariaDB/MySQL + Playwright (`migrate`, `seed` ve `app.build: null` ile)

## Desteklenen Özellikler ve Mevcut Sınırlamalar

**Desteklenenler:**
- Veritabanı sağlayıcıları: **Supabase** (CLI 2 & CLI 3), **MariaDB** (Docker), **MySQL** (Docker)
- Paralel shard orkestrasyonu (`shards.max` ve CPU/RAM/disk/inotify kapasitesine göre otomatik ölçekleme)
- Next.js (`withShardBuild`) ve özel uygulama framework'leri (`app.framework: 'custom'`, isteğe bağlı `app.build: null`)
- Monorepo düzenleri (ayrı `app.dir` ve `playwright.config`)
- **Linux:** Birim testleri ve gerçek Docker E2E koşularıyla (Supabase, MariaDB, MySQL) doğrulanmıştır

**Mevcut sınırlamalar:**
- **Playwright koşucusu:** ShardStack şu an `@playwright/test` paketlerini hedefler.
- **macOS:** Birim testleri CI'da koşar ve kod yolları POSIX uyumludur; ancak Docker Desktop / OrbStack E2E davranışı yerelde doğrulanmamıştır ve macOS'ta CPU sıcaklık koruması yoktur.
- **Windows:** Windows'ta WSL2 kullanın; native Windows test edilmemiştir (POSIX dosya izinleri ve kabuk tırnaklama garantileri native Windows'ta eşdeğer değildir).

## Lisans

MIT — bkz. [LICENSE](LICENSE).
