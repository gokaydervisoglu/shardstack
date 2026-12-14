import { defineConfig } from 'shardstack';

export default defineConfig({
  app: { dir: '.' },
  supabase: { dir: 'supabase' },
  playwright: { config: 'playwright.config.ts' },
  // Each shard server and test process gets these, filled in for that shard.
  env: {
    NEXT_PUBLIC_SUPABASE_URL: '{supabase.url}',
    NEXT_PUBLIC_SUPABASE_ANON_KEY: '{supabase.anonKey}',
    SUPABASE_SERVICE_ROLE_KEY: '{supabase.serviceRoleKey}',
    NEXT_PUBLIC_SITE_URL: '{app.url}',
  },
});
