// The environments shard processes start with, and the checks that keep a run on this machine.
// A shard server gets the config's `env` with {placeholders} filled in for that shard; the parent
// process environment is never passed through whole, only the names the config allows.

/** Names every child process needs to work at all; always passed through. */
const BASE_PASS = ['PATH', 'Path', 'PATHEXT', 'HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'ComSpec', 'LANG', 'LC_ALL', 'TZ', 'TERM',
  'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'XDG_RUNTIME_DIR', 'CI', 'PLAYWRIGHT_BROWSERS_PATH', 'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'APPDATA', 'LOCALAPPDATA', 'ProgramFiles', 'ProgramData', 'npm_config_cache', 'NEXT_TELEMETRY_DISABLED'];

/** The allow-listed part of `parent`. */
export function passThrough(parent, extra = []) {
  const names = new Set([...BASE_PASS, ...extra]);
  return Object.fromEntries(Object.entries(parent).filter(([name, value]) => names.has(name) && value !== undefined));
}

/**
 * Values a shard's env templates can use.
 * @param {{ index: number, web: number }} shard
 * @param {{ url: string, dbUrl: string, anonKey: string, serviceRoleKey: string, publishableKey: string, secretKey: string, jwtSecret: string, mailUrl: string }} stack
 * @param {{ runId: string, total: number }} run
 */
export function placeholders(shard, stack, run) {
  const app = `http://127.0.0.1:${shard.web}`;
  return {
    'app.url': app, 'app.port': String(shard.web), port: String(shard.web),
    'supabase.url': stack.url, 'supabase.dbUrl': stack.dbUrl, 'supabase.anonKey': stack.anonKey,
    'supabase.serviceRoleKey': stack.serviceRoleKey, 'supabase.publishableKey': stack.publishableKey,
    'supabase.secretKey': stack.secretKey, 'supabase.jwtSecret': stack.jwtSecret, 'supabase.mailUrl': stack.mailUrl,
    'shard.index': String(shard.index), 'shard.total': String(run.total), 'run.id': run.runId,
  };
}

/** Fills {name} placeholders; an unknown name is an error, so a typo never reaches a server as text. */
export function fill(template, values) {
  return template.replace(/\{([a-zA-Z.]+)\}/g, (whole, name) => {
    if (!(name in values)) throw new Error(`unknown placeholder ${whole} (known: ${Object.keys(values).map((k) => `{${k}}`).join(', ')})`);
    return values[name];
  });
}

export const fillEnv = (env, values) => Object.fromEntries(Object.entries(env).map(([name, template]) => [name, fill(template, values)]));

/** Every URL-looking value inside `text` (http, https, postgres, ws). */
const URL_IN_TEXT = /\b(?:https?|wss?|postgres(?:ql)?):\/\/[^\s"'`,;)]+/gi;

/**
 * Problems that would let a shard reach something other than this machine: a URL whose host is not
 * allowed, or a forbidden variable that has a value.
 * @param {Record<string, string>} env
 * @param {{ allowHosts: string[], forbidEnv: string[] }} safety
 */
export function envProblems(env, safety) {
  const allowed = new Set(safety.allowHosts.map((h) => h.toLowerCase().replace(/^\[|\]$/g, '')));
  const problems = [];
  for (const [name, value] of Object.entries(env)) {
    if (safety.forbidEnv.includes(name) && value) problems.push(`${name} is set, but the config forbids it in a shard`);
    for (const match of String(value).matchAll(URL_IN_TEXT)) {
      let host;
      try { host = new URL(match[0]).hostname.toLowerCase().replace(/^\[|\]$/g, ''); } catch { continue; }
      if (!allowed.has(host)) problems.push(`${name} points to ${host}, which is not in safety.allowHosts`);
    }
  }
  return problems;
}

/**
 * Literal local app or Supabase addresses inside test sources. A shard has its own ports, so such a
 * spec would talk to the developer's own app or stack instead.
 * @param {Record<string, string>} files relative path → source
 */
export function hardcodedAddresses(files) {
  const found = [];
  const pattern = /\b(?:https?|wss?|postgres(?:ql)?):\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::\d+)?[^\s"'`)]*/g;
  for (const [file, source] of Object.entries(files)) {
    source.split('\n').forEach((line, i) => {
      if (/^\s*(\/\/|\*)/.test(line)) return;
      for (const m of line.matchAll(pattern)) found.push({ file, line: i + 1, literal: m[0] });
    });
  }
  return found;
}

/**
 * The environment every child process of a run starts from: the allow-listed parent variables, with
 * the repository's and the app's node_modules/.bin first on PATH (so `next`, `supabase` and other
 * locally installed tools are found the way npm scripts find them).
 * @param {NodeJS.ProcessEnv} parent
 * @param {{ root: string, appDir: string, passEnv: string[] }} options
 */
export function baseEnv(parent, { root, appDir, passEnv }) {
  const env = passThrough(parent, passEnv);
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const sep = process.platform === 'win32' ? ';' : ':';
  const bins = [...new Set([`${appDir}/node_modules/.bin`, `${root}/node_modules/.bin`])];
  env[key] = [...bins, env[key]].filter(Boolean).join(sep);
  return env;
}

/** Placeholder values for checks made before any stack exists (doctor, listing the suite). */
export function dryPlaceholders(ports) {
  const shard = { index: 1, web: ports.app + 1 };
  const api = ports.supabase + ports.step + 1;
  const stack = {
    url: `http://127.0.0.1:${api}`, dbUrl: `postgresql://postgres:postgres@127.0.0.1:${api + 1}/postgres`,
    anonKey: 'shardstack-dry-run', serviceRoleKey: 'shardstack-dry-run', publishableKey: 'shardstack-dry-run',
    secretKey: 'shardstack-dry-run', jwtSecret: 'shardstack-dry-run', mailUrl: `http://127.0.0.1:${api + 5}`,
  };
  return placeholders(shard, stack, { runId: 'dryrun00', total: 1 });
}
