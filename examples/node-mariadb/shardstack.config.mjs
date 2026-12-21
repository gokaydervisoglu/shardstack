import { defineConfig } from 'shardstack';

export default defineConfig({
  app: {
    dir: '.',
    framework: 'custom',
    build: null,
    start: 'node server.mjs --port {port}',
    readyPath: '/health',
  },
  database: {
    provider: 'mariadb',
    image: 'mariadb:11.4',
    tmpfs: true,
  },
  migrate: 'node scripts/migrate.mjs',
  seed: 'node scripts/seed.mjs',
  playwright: { config: 'playwright.config.mjs' },
  env: {
    DATABASE_URL: '{db.url}',
    APP_URL: '{app.url}',
    SHARD_INDEX: '{shard.index}',
  },
});
