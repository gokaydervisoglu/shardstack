import { defineConfig } from '@playwright/test';

// The suite as you run it yourself: one app on port 3000 against your local Supabase.
export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  retries: 0,
  use: { baseURL: 'http://127.0.0.1:3000' },
  projects: [
    { name: 'setup', testMatch: /.*\.setup\.ts/ },
    { name: 'api', dependencies: ['setup'] },
  ],
  webServer: { command: 'npm run build && npm run start -- --port 3000', url: 'http://127.0.0.1:3000', reuseExistingServer: true },
});
