// Playwright integration. shardConfig() turns the repository's own Playwright config into the config
// of one shard: same projects, devices, retries and workers, but each project runs only the spec files
// planned for this shard, against the shard's own app, and writes its reports where the harness reads
// them. Projects other projects depend on (setup, teardown) run in every shard, because each shard has
// its own database and app.
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';

export const ENV = Object.freeze({
  files: 'SHARDSTACK_SHARD_FILES',
  appUrl: 'SHARDSTACK_APP_URL',
  outputDir: 'SHARDSTACK_OUTPUT_DIR',
  reportJson: 'SHARDSTACK_REPORT_JSON',
  blobDir: 'SHARDSTACK_BLOB_DIR',
  runId: 'SHARDSTACK_RUN_ID',
  index: 'SHARDSTACK_SHARD_INDEX',
  total: 'SHARDSTACK_SHARD_TOTAL',
  mode: 'SHARDSTACK_MODE',
  rootDir: 'SHARDSTACK_ROOT_DIR',
});

const required = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`shardstack: ${name} is not set; this Playwright config is only meant to be run by "shardstack run"`);
  return value;
};

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A pattern that matches exactly this spec file (path relative to Playwright `config.rootDir`), on any OS.
 * When `rootDir` is supplied, anchors to the exact normalized absolute path under `rootDir` so
 * `login.spec.ts` can never match `admin/login.spec.ts`, while project-specific nested/sibling
 * `testDir` values still match Playwright's `rootDir`-relative JSON reporter paths (#11).
 */
export const fileMatcher = (file, rootDir = null) => {
  const normFile = String(file).replace(/\\/g, '/').replace(/^\.\//, '');
  if (rootDir) {
    const abs = path.resolve(rootDir, ...normFile.split('/'));
    const parts = abs.replace(/[\\/]+$/, '').split(/[\\/]+/).map((p, idx) => (idx === 0 && !p ? '' : escape(p)));
    return new RegExp(`^${parts.join('[\\\\/]')}$`);
  }
  const parts = normFile.split('/').map(escape).join('[\\\\/]');
  return new RegExp(`(^|[\\\\/])${parts}$`);
};

/** Names of projects that other projects depend on or use as teardown. */
export function supportProjects(projects = []) {
  const names = new Set();
  for (const p of projects) {
    for (const dep of p.dependencies ?? []) names.add(dep);
    if (p.teardown) names.add(p.teardown);
  }
  return names;
}

/**
 * Maps each project name to a sorted array of its transitive `dependencies` and `teardown` project
 * names (omitting projects with zero dependencies).
 */
export function supportProjectsByProject(projects = []) {
  const byName = new Map();
  for (const p of projects) {
    if (!p || typeof p !== 'object') continue;
    byName.set(p.name ?? '', p);
  }
  const result = {};
  for (const p of projects) {
    if (!p || typeof p !== 'object') continue;
    const name = p.name ?? '';
    const deps = new Set();
    const visit = (projName, seen) => {
      if (seen.has(projName)) return;
      seen.add(projName);
      const proj = byName.get(projName);
      if (!proj) return;
      for (const dep of proj.dependencies ?? []) {
        if (dep !== name) deps.add(dep);
        visit(dep, seen);
      }
      if (proj.teardown) {
        if (proj.teardown !== name) deps.add(proj.teardown);
        visit(proj.teardown, seen);
      }
    };
    visit(name, new Set());
    if (deps.size) result[name] = [...deps].sort();
  }
  return result;
}

/**
 * @param {import('@playwright/test').PlaywrightTestConfig} base the repository's own config
 * @returns {import('@playwright/test').PlaywrightTestConfig}
 */
export function shardConfig(base) {
  // List mode: the harness lists the suite through this same file, so it also learns which projects
  // are support projects (Playwright's JSON report does not say which projects depend on which).
  if (process.env[ENV.mode] === 'list') {
    const support = [...supportProjects(base.projects)];
    const supportByProject = supportProjectsByProject(base.projects);
    return { ...base, metadata: { ...(base.metadata ?? {}), shardstack: { mode: 'list', support, supportByProject } }, webServer: undefined };
  }
  const files = JSON.parse(required(ENV.files));
  const rootDir = process.env[ENV.rootDir] || null;
  const support = supportProjects(base.projects);
  const index = required(ENV.index);
  const appUrl = required(ENV.appUrl);
  return {
    ...base,
    use: { ...base.use, baseURL: appUrl },
    outputDir: required(ENV.outputDir),
    metadata: { ...(base.metadata ?? {}), shardstack: { runId: required(ENV.runId), shard: Number(index), total: Number(required(ENV.total)) } },
    reporter: [['list'], ['json', { outputFile: required(ENV.reportJson) }], ['blob', { outputDir: required(ENV.blobDir), fileName: `shard-${index}.zip` }],
      ...(process.env.SHARDSTACK_PROGRESS_FILE ? [[fileURLToPath(new URL('./runners/progress.mjs', import.meta.url))]] : [])],
    projects: (base.projects ?? [{}]).map((project) => {
      const name = project.name ?? '';
      // Override project-level use.baseURL (including support projects) so no project bypasses the shard's app.
      const use = project.use ? { ...project.use, baseURL: appUrl } : undefined;
      if (support.has(name)) return use ? { ...project, use } : project;
      return { ...project, ...(use ? { use } : {}), testMatch: (files[name] ?? []).map((f) => fileMatcher(f, rootDir)) };
    }),
    webServer: undefined,
  };
}

/**
 * Resolves `@playwright/test/package.json` across candidate directories (monorepo-aware:
 * Playwright config folder, app directory, repository root).
 * @param {string | string[]} searchDirs
 * @returns {string} absolute path to `@playwright/test/package.json`
 */
export function resolvePlaywrightPackage(searchDirs) {
  const dirs = [...new Set((Array.isArray(searchDirs) ? searchDirs : [searchDirs]).filter(Boolean).map((d) => path.resolve(d)))];
  let lastError;
  for (const dir of dirs) {
    try {
      const require = createRequire(path.join(dir, 'package.json'));
      return require.resolve('@playwright/test/package.json');
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error('@playwright/test could not be resolved');
}

/**
 * Path of Playwright's CLI as installed for the repository.
 * Accepts either a single `appDir` (legacy) or `(appDir, searchDirs)` for monorepos.
 */
export function playwrightCli(appDir, searchDirs = []) {
  const pkgPath = resolvePlaywrightPackage([...searchDirs, appDir]);
  return path.join(path.dirname(pkgPath), 'cli.js');
}
