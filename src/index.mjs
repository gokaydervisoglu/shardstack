// Public API of the main entry: config helper and optional test-created Docker resource tracker.
export { defineConfig, DEFAULTS } from './config.mjs';
export { trackDockerResource, TRACK_FILE_ENV } from './docker-tracking.mjs';
