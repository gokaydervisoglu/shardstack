/** Placeholders a template in `env`, `app.build`, `app.start` or `seed` can use; each is filled per shard. */
export type Placeholder =
  | '{app.url}' | '{app.port}' | '{port}' | '{buildDir}'
  | '{supabase.url}' | '{supabase.dbUrl}' | '{supabase.anonKey}' | '{supabase.serviceRoleKey}'
  | '{supabase.publishableKey}' | '{supabase.secretKey}' | '{supabase.jwtSecret}' | '{supabase.mailUrl}'
  | '{shard.index}' | '{shard.total}' | '{run.id}';

export interface ShardstackConfig {
  app?: {
    /** Folder of the app, relative to the repository root. Default "." */
    dir?: string;
    /** "next" builds each shard into its own folder through withShardBuild(); "custom" runs your commands as they are. */
    framework?: 'next' | 'custom';
    /** Build command, run in app.dir. Default "next build" */
    build?: string;
    /** Start command; must contain {port}. Default "next start --hostname 127.0.0.1 --port {port}" */
    start?: string;
    /** Path that answers once the app is up. Default "/" */
    readyPath?: string;
    readyTimeoutSec?: number;
  };
  supabase?: {
    /** Folder holding config.toml, migrations and seed. Default "supabase" */
    dir?: string;
    /** Supabase services not started in shards. */
    exclude?: string[];
    /** Give every shard its own Docker network bound to 127.0.0.1. Default true */
    isolateNetwork?: boolean;
  };
  playwright?: {
    /** Your Playwright config. Default "playwright.config.ts" */
    config?: string;
    /** The shard config "shardstack init" writes. Default: playwright.shard.config.* next to `config` */
    shardConfig?: string | null;
  };
  /** Command run once per shard after its database is up, e.g. "node scripts/seed-e2e.mjs". */
  seed?: string | null;
  ports?: { app?: number; supabase?: number; step?: number };
  shards?: {
    max?: number;
    perShard?: { ramGiB?: number; cpuThreads?: number; diskGiB?: number };
    reserve?: { ramGiB?: number; diskGiB?: number };
  };
  /** Variables every shard's app and tests get, with placeholders filled in for that shard. */
  env?: Record<string, string>;
  safety?: {
    /** Hosts a URL in a shard's env may point to. Default 127.0.0.1, localhost, ::1 */
    allowHosts?: string[];
    /** Extra parent variables passed to shard processes. */
    passEnv?: string[];
    /** Variables that must not be set in a shard. */
    forbidEnv?: string[];
  };
  /** "reason": a skip needs a reason in test.skip(); "file": allowed skips are listed in shardstack.skips.json. */
  skips?: 'reason' | 'file';
  /** Wait before building while the CPU is at or above maxC °C (0 turns it off). Linux only. */
  temperatureGuard?: { maxC?: number };
  timeoutMin?: number;
  outDir?: string;
}

export declare function defineConfig(config: ShardstackConfig): ShardstackConfig;
export declare const DEFAULTS: Readonly<Required<ShardstackConfig>>;
