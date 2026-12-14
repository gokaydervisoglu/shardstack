// One throwaway Supabase stack per shard. Each shard gets a CLI workdir under the run directory with a
// copy of supabase/config.toml rewritten to the shard's project id, ports and app address; everything
// else (migrations, seed, templates, functions) is linked from the repository, so the stack runs the
// repository's real schema.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { linkOrCopy } from './platform.mjs';
import { OWN_PROJECT_ID, runIdOfProject } from './plan.mjs';
import { run } from './proc.mjs';

const PROJECT_LABEL = 'com.supabase.cli.project';
const NETWORK_LABEL = 'dev.shardstack.root';
const BINDING_OPTION = 'com.docker.network.bridge.host_binding_ipv4';
/** Entries of the repository's supabase/ directory that are local state, never shared with a shard. */
const NOT_LINKED = new Set(['config.toml', '.temp', '.branches', '.gitignore']);

/** section → key → shard port name */
const PORT_KEYS = {
  api: { port: 'api' },
  db: { port: 'db', shadow_port: 'shadow' },
  'db.pooler': { port: 'pooler' },
  studio: { port: 'studio' },
  inbucket: { port: 'inbucket', smtp_port: 'smtp', pop3_port: 'pop3' },
  analytics: { port: 'analytics' },
  edge_runtime: { inspector_port: 'inspector' },
};

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])$/;

/**
 * Rewrites a config.toml for one shard: project id, every published port, the auth site URL, and
 * local redirect URLs moved onto the shard's app. Comments and every other setting stay as written.
 * @param {string} toml
 * @param {{ projectId: string, supabase: Record<string, number> }} shard
 * @param {string} appUrl e.g. http://127.0.0.1:3101
 */
export function shardConfigToml(toml, shard, appUrl) {
  const lines = toml.split(/\r?\n/);
  const out = [];
  let section = '';
  let sawProjectId = false;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    const header = /^\s*\[([^\]]+)\]\s*(#.*)?$/.exec(line);
    if (header) { section = header[1].trim(); out.push(line); continue; }
    const kv = /^(\s*)([A-Za-z0-9_]+)(\s*=\s*)(.*)$/.exec(line);
    if (!kv) { out.push(line); continue; }
    const [, indent, key, eq] = kv;
    let value = kv[4];
    // Multi-line arrays: gather the value up to its closing bracket.
    if (value.trimStart().startsWith('[') && !balanced(value)) {
      while (i + 1 < lines.length && !balanced(value)) value += `\n${lines[++i]}`;
    }
    if (section === '' && key === 'project_id') {
      sawProjectId = true;
      line = `${indent}${key}${eq}"${shard.projectId}"`;
    } else if (PORT_KEYS[section]?.[key]) {
      line = `${indent}${key}${eq}${shard.supabase[PORT_KEYS[section][key]]}`;
    } else if (section === 'auth' && key === 'site_url') {
      line = `${indent}${key}${eq}"${appUrl}"`;
    } else if (section === 'auth' && key === 'additional_redirect_urls') {
      line = `${indent}${key}${eq}${JSON.stringify(redirectUrls(parseStringArray(value), appUrl))}`;
    } else {
      line = `${indent}${key}${eq}${value}`;
    }
    out.push(line);
  }
  if (!sawProjectId) out.unshift(`project_id = "${shard.projectId}"`);
  return out.join('\n');
}

/** Local redirect URLs move onto the shard's app (path kept); others stay; the app's own origin is always allowed. */
export function redirectUrls(urls, appUrl) {
  const app = new URL(appUrl);
  const out = urls.map((raw) => {
    try {
      const url = new URL(raw.replace(/\*\*?/g, '__glob__'));
      if (!LOCAL_HOST.test(url.hostname)) return raw;
      return `${app.origin}${url.pathname}${url.search}`.replace(/__glob__/g, '**');
    } catch { return raw; }
  });
  out.push(`${app.origin}/**`);
  return [...new Set(out)];
}

function balanced(text) {
  let depth = 0;
  let quote = null;
  for (const ch of text) {
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#') break;
    else if (ch === '[') depth++;
    else if (ch === ']') depth--;
  }
  return depth <= 0;
}

function parseStringArray(value) {
  return [...value.replace(/#[^\n]*/g, '').matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2]);
}

/** Creates the CLI workdir of a shard and returns it. */
export function createWorkdir(shard, { supabaseDir, workdir, appUrl }) {
  const dir = path.join(workdir, 'supabase');
  rmSync(workdir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'config.toml'), shardConfigToml(readFileSync(path.join(supabaseDir, 'config.toml'), 'utf8'), shard, appUrl));
  for (const entry of readdirSync(supabaseDir)) {
    if (!NOT_LINKED.has(entry)) linkOrCopy(path.join(supabaseDir, entry), path.join(dir, entry));
  }
  return workdir;
}

const docker = (args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const tail = (text, n = 15) => String(text).trim().split('\n').slice(-n).join('\n');

/**
 * Starts a shard's stack. With `isolateNetwork` the shard gets its own Docker network that publishes
 * ports on 127.0.0.1 only.
 */
export async function startStack(shard, { root, workdir, exclude, isolateNetwork, env }) {
  if (!OWN_PROJECT_ID.test(shard.projectId)) throw new Error(`refusing to start a stack with a foreign project id: ${shard.projectId}`);
  const args = ['start', '--workdir', workdir];
  if (isolateNetwork) {
    docker(['network', 'create', '--driver', 'bridge', '--opt', `${BINDING_OPTION}=127.0.0.1`, '--label', `${NETWORK_LABEL}=${root}`, networkOf(shard)]);
    args.push('--network-id', networkOf(shard));
  }
  if (exclude.length) args.push('--exclude', exclude.join(','));
  const r = await run('supabase', args, { cwd: workdir, env });
  if (r.code !== 0) throw new Error(`supabase start failed for shard ${shard.index} (exit ${r.code}):\n${tail(r.err || r.out)}`);
}

const networkOf = (shard) => `${shard.projectId}_net`;

/** URLs and keys of a running shard stack, read from `supabase status`. */
export async function stackCredentials(shard, { workdir, env }) {
  const r = await run('supabase', ['status', '--workdir', workdir, '-o', 'env'], { cwd: workdir, env });
  if (r.code !== 0) throw new Error(`supabase status failed for shard ${shard.index}:\n${tail(r.err)}`);
  const v = parseStatusEnv(r.out);
  const url = v.API_URL ?? `http://127.0.0.1:${shard.supabase.api}`;
  return {
    url,
    dbUrl: v.DB_URL ?? `postgresql://postgres:postgres@127.0.0.1:${shard.supabase.db}/postgres`,
    anonKey: v.ANON_KEY ?? v.PUBLISHABLE_KEY ?? '',
    serviceRoleKey: v.SERVICE_ROLE_KEY ?? v.SECRET_KEY ?? '',
    publishableKey: v.PUBLISHABLE_KEY ?? v.ANON_KEY ?? '',
    secretKey: v.SECRET_KEY ?? v.SERVICE_ROLE_KEY ?? '',
    jwtSecret: v.JWT_SECRET ?? '',
    mailUrl: v.INBUCKET_URL ?? v.MAILPIT_URL ?? `http://127.0.0.1:${shard.supabase.inbucket}`,
  };
}

/** `supabase status -o env` prints NAME="value" lines; the first value of each name wins. */
export function parseStatusEnv(text) {
  const values = {};
  for (const line of String(text).split('\n')) {
    const m = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*"?(.*?)"?\s*$/.exec(line);
    if (m && !(m[1] in values)) values[m[1]] = m[2];
  }
  return values;
}

/** Stops a shard stack and removes whatever it left: containers, volumes and its network. */
export async function removeStack(shard, { workdir, env }) {
  const problems = [];
  const r = await run('supabase', ['stop', '--workdir', workdir, '--no-backup'], { cwd: workdir, env });
  if (r.code !== 0) problems.push(`supabase stop: ${tail(r.err, 3)}`);
  try {
    const ids = docker(['ps', '-aq', '--filter', `label=${PROJECT_LABEL}=${shard.projectId}`]).split(/\s+/).filter(Boolean);
    if (ids.length) docker(['rm', '-f', ...ids]);
    const volumes = docker(['volume', 'ls', '-q', '--filter', `label=${PROJECT_LABEL}=${shard.projectId}`]).split(/\s+/).filter(Boolean);
    if (volumes.length) docker(['volume', 'rm', '-f', ...volumes]);
    const nets = docker(['network', 'ls', '-q', '--filter', `name=^${networkOf(shard)}$`]).split(/\s+/).filter(Boolean);
    if (nets.length) docker(['network', 'rm', ...nets]);
  } catch (error) { problems.push(`docker cleanup: ${tail(error.stderr ?? error.message, 3)}`); }
  rmSync(workdir, { recursive: true, force: true });
  if (problems.length) throw new Error(problems.join('; '));
}

/**
 * Containers, volumes and networks this package created for runs that are no longer alive.
 * Only names that match the package's own project id pattern are ever considered.
 * @param {Set<string>} liveRunIds
 */
export function findStale(liveRunIds) {
  const lines = (args) => { try { return docker(args).split('\n').map((l) => l.trim()).filter(Boolean); } catch { return []; } };
  const stale = (projectId) => OWN_PROJECT_ID.test(projectId) && !liveRunIds.has(runIdOfProject(projectId));
  const containers = lines(['ps', '-a', '--filter', `label=${PROJECT_LABEL}`, '--format', `{{.ID}}\t{{.Label "${PROJECT_LABEL}"}}`])
    .map((l) => l.split('\t')).filter(([, project]) => stale(project)).map(([id]) => id);
  const volumes = lines(['volume', 'ls', '--filter', `label=${PROJECT_LABEL}`, '--format', `{{.Name}}\t{{.Label "${PROJECT_LABEL}"}}`])
    .map((l) => l.split('\t')).filter(([, project]) => stale(project)).map(([name]) => name);
  const networks = lines(['network', 'ls', '--filter', `label=${NETWORK_LABEL}`, '--format', '{{.Name}}'])
    .filter((name) => stale(name.replace(/_net$/, '')));
  return { containers, volumes, networks };
}

/** Removes what findStale() returned; returns the counts removed. */
export function removeStale({ containers, volumes, networks }) {
  const attempt = (args) => { try { docker(args); return true; } catch { return false; } };
  return {
    containers: containers.length && attempt(['rm', '-f', ...containers]) ? containers.length : 0,
    volumes: volumes.length && attempt(['volume', 'rm', '-f', ...volumes]) ? volumes.length : 0,
    networks: networks.filter((n) => attempt(['network', 'rm', n])).length,
  };
}
