// `shardstack init`: finds the app, database setup and Playwright config of a repository, and writes
// what a run needs: the shardstack config, the Playwright shard config, withShardBuild() in
// next.config (for Next.js), a package.json script and .gitignore entries. Shows every change first;
// changes to existing files need --yes (or a "y" at the prompt).
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { CONFIG_FILES, ConfigError, defaultShardConfig } from '../config.mjs';
import { PROVIDER_NAMES } from '../providers/index.mjs';
import { bold, dim, green, say, yellow } from '../ui.mjs';

const SKIP_DIRS = new Set(['node_modules', '.git', '.next', '.shardstack', '.shardstack-build', 'dist', 'build', 'out', 'coverage', '.turbo', '.vercel']);
const NEXT_CONFIGS = ['next.config.ts', 'next.config.mts', 'next.config.mjs', 'next.config.js', 'next.config.cjs'];
const PW_CONFIGS = ['playwright.config.ts', 'playwright.config.mts', 'playwright.config.mjs', 'playwright.config.js', 'playwright.config.cjs'];

/** Files named `names` within `depth` folder levels below `root`, nearest first. */
export function findUp(root, names, depth = 3) {
  const found = [];
  const walk = (dir, level) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const name of names) if (entries.some((e) => e.isFile() && e.name === name)) found.push(path.join(dir, name));
    if (level < depth) for (const e of entries) if (e.isDirectory() && !SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) walk(path.join(dir, e.name), level + 1);
  };
  walk(root, 0);
  return found.sort((a, b) => a.split(path.sep).length - b.split(path.sep).length);
}

/** Detects whether the repository uses Supabase, MariaDB or MySQL when `--provider` is omitted. */
export function detectProvider(root, supabaseDir) {
  if (supabaseDir) return 'supabase';
  for (const compose of findUp(root, ['compose.yml', 'compose.yaml', 'docker-compose.yml', 'docker-compose.yaml'], 2)) {
    const text = safeRead(compose);
    if (/\bimage\s*:\s*["']?(?:[\w.-]+\/)?mariadb(?::|\s|$)/i.test(text)) return 'mariadb';
    if (/\bimage\s*:\s*["']?(?:[\w.-]+\/)?mysql(?::|\s|$)/i.test(text)) return 'mysql';
  }
  for (const schema of findUp(root, ['schema.prisma'], 3)) {
    if (/provider\s*=\s*"mysql"/.test(safeRead(schema))) return 'mariadb';
  }
  return null;
}

const safeRead = (file) => { try { return readFileSync(file, 'utf8'); } catch { return ''; } };

/** Where things are in the repository. */
export function detect(root) {
  const supabaseToml = findUp(root, ['config.toml', 'config.jsonc', 'config.json'], 3).find((f) => path.basename(path.dirname(f)) === 'supabase');
  const nextConfig = findUp(root, NEXT_CONFIGS, 3)[0] ?? null;
  const pwConfig = findUp(root, PW_CONFIGS, 3)[0] ?? null;
  const prismaSchema = findUp(root, ['schema.prisma'], 3)[0] ?? null;
  const supabaseDir = supabaseToml ? path.dirname(supabaseToml) : null;
  const appDir = nextConfig ? path.dirname(nextConfig) : pwConfig ? path.dirname(pwConfig) : root;
  const provider = detectProvider(root, supabaseDir);
  return { appDir, nextConfig, pwConfig, supabaseDir, prismaSchema, provider };
}

/** Variables of the app's env files that point at the database or app, mapped to shard placeholders. */
export function guessEnv(appDir, provider = 'supabase') {
  const names = new Set();
  for (const file of ['.env.example', '.env.local.example', '.env.sample', '.env.local', '.env', '.env.test', '.env.development']) {
    const p = path.join(appDir, file);
    if (!existsSync(p)) continue;
    for (const line of readFileSync(p, 'utf8').split('\n')) {
      const m = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/.exec(line);
      if (m) names.add(m[1]);
    }
  }
  const env = {};
  for (const name of [...names].sort()) {
    const value = placeholderFor(name, provider);
    if (value) env[name] = value;
  }
  return env;
}

export function placeholderFor(name, provider = 'supabase') {
  if (provider === 'mariadb' || provider === 'mysql') {
    if (/(?:^|_)(?:DATABASE|DB|MYSQL|MARIADB)_?URL$/.test(name)) return '{db.url}';
    if (/(?:^|_)(?:DATABASE|DB|MYSQL|MARIADB)_?HOST(?:NAME)?$/.test(name)) return '{db.host}';
    if (/(?:^|_)(?:DATABASE|DB|MYSQL|MARIADB)_?PORT$/.test(name)) return '{db.port}';
    if (/(?:^|_)(?:DATABASE|DB|MYSQL|MARIADB)_?(?:NAME|DATABASE)$/.test(name)) return '{db.name}';
    if (/(?:^|_)(?:DATABASE|DB|MYSQL|MARIADB)_?USER(?:NAME)?$/.test(name)) return '{db.user}';
    if (/(?:^|_)(?:DATABASE|DB|MYSQL|MARIADB)_?PASS(?:WORD)?$/.test(name)) return '{db.password}';
    if (/(SITE|APP|BASE)_URL$/.test(name)) return '{app.url}';
    return null;
  }
  if (!/SUPABASE|SITE_URL|APP_URL|BASE_URL|DATABASE_URL|POSTGRES_URL/.test(name)) return null;
  if (/SERVICE_ROLE/.test(name)) return '{supabase.serviceRoleKey}';
  if (/SECRET_KEY/.test(name) && /SUPABASE/.test(name)) return '{supabase.secretKey}';
  if (/PUBLISHABLE|PUB_KEY/.test(name)) return '{supabase.publishableKey}';
  if (/ANON/.test(name)) return '{supabase.anonKey}';
  if (/JWT_SECRET/.test(name)) return '{supabase.jwtSecret}';
  if (/DB_URL|DATABASE_URL|POSTGRES_URL/.test(name)) return '{supabase.dbUrl}';
  if (/SUPABASE_URL$/.test(name)) return '{supabase.url}';
  if (/(SITE|APP|BASE)_URL$/.test(name)) return '{app.url}';
  return null;
}

const rel = (root, p) => (path.relative(root, p) || '.').split(path.sep).join('/');

export function configSource({ root, appDir, supabaseDir, pwConfig, framework, env, provider = 'supabase', prismaSchema = null }) {
  const lines = [];
  lines.push("import { defineConfig } from 'shardstack';");
  lines.push('');
  lines.push('export default defineConfig({');
  const app = rel(root, appDir);
  if (framework === 'next') lines.push(`  app: { dir: '${app}' },`);
  else lines.push(`  app: { dir: '${app}', framework: 'custom', build: 'npm run build', start: 'npm run start -- --port {port}' },`);
  if (provider === 'supabase') {
    lines.push(`  supabase: { dir: '${rel(root, supabaseDir)}' },`);
  } else {
    lines.push(`  database: { provider: '${provider}' },`);
    if (prismaSchema) lines.push("  // migrate: 'npx prisma migrate deploy',");
  }
  lines.push(`  playwright: { config: '${rel(root, pwConfig)}' },`);
  lines.push('  // Each shard server and test process gets these, filled in for that shard.');
  lines.push('  env: {');
  for (const [name, value] of Object.entries(env)) lines.push(`    ${name}: '${value}',`);
  if (!Object.keys(env).length) {
    lines.push(provider === 'supabase'
      ? "    // NEXT_PUBLIC_SUPABASE_URL: '{supabase.url}',"
      : "    DATABASE_URL: '{db.url}',");
  }
  lines.push('  },');
  lines.push('});');
  return `${lines.join('\n')}\n`;
}

export function shardConfigSource(pwConfig) {
  // TypeScript configs import without the extension; plain ES modules need it.
  const name = path.basename(pwConfig);
  const base = `./${/\.m?ts$/.test(name) ? name.replace(/\.m?ts$/, '') : name}`;
  return `// Written by "shardstack init". shardstack runs each shard with this file; run your suite as usual with\n// ${path.basename(pwConfig)}.\nimport base from '${base}';\nimport { shardConfig } from 'shardstack/playwright';\n\nexport default shardConfig(base);\n`;
}

/**
 * Wraps the exported Next config in a conditional `withShardBuild()` loader so production builds
 * without `devDependencies` (and `shardstack` uninstalled) load the original config unchanged (#35).
 * Returns null when the file has no single export this can rewrite safely.
 */
export function wrapNextConfig(source, file) {
  if (source.includes('withShardBuild')) return source;
  const trimmed = source.trimEnd();
  const cjs = file.endsWith('.cjs') || (/module\.exports\s*=/.test(trimmed) && !/export\s+default/.test(trimmed));
  if (cjs) {
    const cjsMatches = [...trimmed.matchAll(/\bmodule\.exports\s*=/g)];
    if (cjsMatches.length !== 1) return null;
    const m = /module\.exports\s*=\s*([\s\S]*?);?\s*$/.exec(trimmed);
    if (!m) return null;
    const expr = m[1].trim().replace(/;$/, '');
    return `${trimmed.slice(0, m.index)}const __shardstackConfig = ${expr};\nmodule.exports = process.env.SHARDSTACK_BUILD_DIR\n  ? require('shardstack/next').withShardBuild(__shardstackConfig)\n  : __shardstackConfig;\n`;
  }
  if (/\bexport\s*\{[^}]*\bas\s+default\b/.test(trimmed)) return null;
  const esmMatches = [...trimmed.matchAll(/\bexport\s+default\b/g)];
  if (esmMatches.length !== 1) return null;
  const m = /export\s+default\s+([\s\S]*?);?\s*$/.exec(trimmed);
  if (!m) return null;
  const expr = m[1].trim().replace(/;$/, '');
  const isTs = /\.m?ts$/.test(file);
  const sig = isTs ? '(phase: string, ctx: unknown)' : '(phase, ctx)';
  const pkgLine = isTs ? "      const pkg = 'shardstack/next';\n      const { withShardBuild } = await import(pkg);\n" : "      const { withShardBuild } = await import('shardstack/next');\n";
  return `${trimmed.slice(0, m.index)}const __shardstackConfig = ${expr};\nexport default process.env.SHARDSTACK_BUILD_DIR\n  ? async ${sig} => {\n${pkgLine}      const wrapped = withShardBuild(__shardstackConfig);\n      return typeof wrapped === 'function' ? wrapped(phase, ctx) : wrapped;\n    }\n  : __shardstackConfig;\n`;
}

export async function initCommand({ root, provider: requestedProvider, yes = false, dryRun = false, force = false, nextWrap = true }) {
  if (requestedProvider !== undefined && !PROVIDER_NAMES.includes(requestedProvider)) {
    throw new ConfigError(`--provider must be one of: ${PROVIDER_NAMES.join(', ')}`);
  }
  const found = detect(root);
  const provider = requestedProvider ?? found.provider;
  const problems = [];
  if (!provider) {
    problems.push(`no database setup detected (supabase/config.toml, Prisma mysql schema or compose file); pass --provider <${PROVIDER_NAMES.join('|')}>`);
  } else if (provider === 'supabase' && !found.supabaseDir) {
    problems.push('no Supabase project found (supabase/config.toml or config.jsonc; run "supabase init" first, or pass --provider mariadb|mysql)');
  }
  if (!found.pwConfig) problems.push('no playwright.config found (run "npm init playwright" first)');
  if (problems.length) { for (const p of problems) say(yellow(`! ${p}`)); return 1; }

  const framework = found.nextConfig ? 'next' : 'custom';
  const typescript = existsSync(path.join(root, 'tsconfig.json')) || existsSync(path.join(found.appDir, 'tsconfig.json'));
  const detectedEnv = guessEnv(found.appDir, provider);
  const changes = [];
  const existingConfig = CONFIG_FILES.map((n) => path.join(root, n)).find(existsSync);
  const configFile = existingConfig && !force ? null : existingConfig ?? path.join(root, typescript ? 'shardstack.config.ts' : 'shardstack.config.mjs');
  if (configFile) {
    changes.push({
      file: configFile,
      kind: existsSync(configFile) ? 'replace' : 'create',
      content: configSource({
        root, appDir: found.appDir, supabaseDir: found.supabaseDir, pwConfig: found.pwConfig,
        framework, env: detectedEnv, provider, prismaSchema: found.prismaSchema,
      }),
    });
  }
  const shardFile = path.join(root, defaultShardConfig(path.relative(root, found.pwConfig)));
  if (!existsSync(shardFile) || force) changes.push({ file: shardFile, kind: existsSync(shardFile) ? 'replace' : 'create', content: shardConfigSource(found.pwConfig) });
  let manualNext = null;
  if (framework === 'next' && nextWrap) {
    const source = readFileSync(found.nextConfig, 'utf8');
    const wrapped = wrapNextConfig(source, found.nextConfig);
    if (wrapped === null) manualNext = found.nextConfig;
    else if (wrapped !== source) changes.push({ file: found.nextConfig, kind: 'edit', content: wrapped, note: 'wrap the export in withShardBuild()' });
  }
  const pkgFile = path.join(root, 'package.json');
  if (existsSync(pkgFile)) {
    const text = readFileSync(pkgFile, 'utf8');
    const pkg = JSON.parse(text);
    if (!Object.values(pkg.scripts ?? {}).some((s) => /shardstack run/.test(s))) {
      const name = pkg.scripts?.['test:e2e:parallel'] ? 'test:e2e:shards' : 'test:e2e:parallel';
      pkg.scripts = { ...(pkg.scripts ?? {}), [name]: 'shardstack run' };
      const indent = /^(\s+)"/m.exec(text)?.[1] ?? '  ';
      changes.push({ file: pkgFile, kind: 'edit', content: `${JSON.stringify(pkg, null, indent)}\n`, note: `add the "${name}" script` });
    }
  }
  const gitignore = path.join(root, '.gitignore');
  const ignoreText = existsSync(gitignore) ? readFileSync(gitignore, 'utf8') : '';
  const missing = ['.shardstack/', '.shardstack-build/'].filter((entry) => !ignoreText.split(/\r?\n/).some((l) => l.trim().replace(/^\//, '') === entry || l.trim().replace(/^\//, '') === entry.slice(0, -1)));
  if (missing.length) changes.push({ file: gitignore, kind: ignoreText ? 'edit' : 'create', content: `${ignoreText}${ignoreText && !ignoreText.endsWith('\n') ? '\n' : ''}${ignoreText ? '\n' : ''}# shardstack\n${missing.join('\n')}\n`, note: `ignore ${missing.join(' and ')}` });

  const providerNote = !requestedProvider && provider === 'mariadb' && found.prismaSchema
    ? ' (detected from Prisma mysql datasource; pass --provider mysql for MySQL)'
    : '';
  say(bold('shardstack init\n'));
  say(`  app:        ${rel(root, found.appDir)}${framework === 'next' ? ' (Next.js)' : ''}`);
  say(`  database:   ${provider}${provider === 'supabase' ? ` (${rel(root, found.supabaseDir)})` : providerNote}`);
  say(`  playwright: ${rel(root, found.pwConfig)}\n`);
  if (!changes.length) say(green('Nothing to change; this repository is set up.'));
  for (const c of changes) say(`  ${c.kind === 'create' ? green('+ create') : yellow('~ ' + c.kind)} ${rel(root, c.file)}${c.note ? dim(`  (${c.note})`) : ''}`);
  if (manualNext) {
    say(yellow(`\n! ${rel(root, manualNext)}: could not safely rewrite a single default/module export; guard "shardstack/next" with process.env.SHARDSTACK_BUILD_DIR manually so production loads without devDependencies.`));
  }
  if (!changes.length || dryRun) return manualNext ? 1 : 0;
  const edits = changes.some((c) => c.kind !== 'create');
  if (edits && !yes) {
    if (!process.stdin.isTTY) { say(yellow('\nThis changes existing files; run again with --yes to apply.')); return 1; }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question('\nApply these changes? [y/N] ');
    rl.close();
    if (!/^y(es)?$/i.test(answer.trim())) { say('Nothing changed.'); return 1; }
  }
  for (const c of changes) writeFileSync(c.file, c.content);
  say(green(`\nDone. Next: "npx shardstack doctor", then "npx shardstack run".`));
  if (Object.keys(detectedEnv).length === 0) say(dim(`No ${provider} variables found in the env files; add the ones your app reads to the env section of the config.`));
  return manualNext ? 1 : 0;
}
