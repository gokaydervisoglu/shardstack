// One throwaway Supabase stack per shard. Each shard gets a CLI workdir under the run directory with a
// copy of the project's config (config.toml, or config.jsonc / config.json from CLI 3 on) rewritten to
// the shard's project id, ports and app address; everything else (migrations, seed, templates,
// functions) is linked from the repository, so the stack runs the repository's real schema.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { liveRunIds as currentRuns, registryDir, ownerId, readJson } from './state.mjs';
import { isAlive, linkOrCopy } from './platform.mjs';
import { OWN_PROJECT_ID, runIdOfProject } from './plan.mjs';
import { ensureReusableNetwork, REUSABLE_LABEL, reusableNetworkName } from './networks.mjs';
import { run } from './proc.mjs';

const PROJECT_LABEL = 'com.supabase.cli.project';
const NETWORK_LABEL = 'dev.shardstack.root';
const PROVIDER_LABEL = 'dev.shardstack.provider';
const BINDING_OPTION = 'com.docker.network.bridge.host_binding_ipv4';
/** Entries of the repository's supabase/ directory that are local state, never shared with a shard. */
const NOT_LINKED = new Set(['config.toml', 'config.jsonc', 'config.json', '.temp', '.branches', '.gitignore']);
export const CONFIG_NAMES = ['config.toml', 'config.jsonc', 'config.json'];

/** The Supabase config file of `supabaseDir`, or null. Two of them at once is an error: the CLI would read one, and it is unclear which. */
export function supabaseConfigFile(supabaseDir) {
  const found = CONFIG_NAMES.map((name) => path.join(supabaseDir, name)).filter((file) => existsSync(file));
  if (found.length > 1) throw new Error(`${supabaseDir} has more than one Supabase config (${found.map((f) => path.basename(f)).join(', ')}); keep one`);
  return found[0] ?? null;
}

/** section → key → shard port name. The mail server is `inbucket` up to CLI 2 and `local_smtp` from CLI 3. */
const PORT_KEYS = {
  api: { port: 'api' },
  db: { port: 'db', shadow_port: 'shadow' },
  'db.pooler': { port: 'pooler' },
  studio: { port: 'studio' },
  inbucket: { port: 'inbucket', smtp_port: 'smtp', pop3_port: 'pop3' },
  local_smtp: { port: 'inbucket', smtp_port: 'smtp', pop3_port: 'pop3' },
  analytics: { port: 'analytics' },
  edge_runtime: { inspector_port: 'inspector' },
};
/** Keys added to a section that leaves them out, so a shard never falls back to the CLI's default port. */
const REQUIRED_KEYS = { api: ['port'], db: ['port', 'shadow_port'], 'db.pooler': ['port'], studio: ['port'], inbucket: ['port'], local_smtp: ['port'], analytics: ['port'], edge_runtime: ['inspector_port'] };

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])$/i;
const EMAIL_TEMPLATE_SECTION_RE = /^auth\.email\.(?:template|notification)\.[a-zA-Z0-9_-]+$/;
const HTTP_ORIGIN_RE = /^(https?):\/\/(\[[^\]]+\]|[^/:?#\\\s]+)(?::(\d+))?(.*)$/i;
const ORIGIN_IN_TEXT_RE = /https?:\/\/(\[[^\]]+\]|[^/:?#\\\s"'<>)}]+)(?::(\d+))?(?=$|[/?#"'\s<>)}&])/gi;
const REDIRECT_MODES = new Set(['preserve', 'legacy']);

/**
 * Splits an http(s) URL string into origin parts and verbatim trailing suffix (`rest`), preserving
 * wildcards (`*`, `**`), escapes (`\*`), percent-encoding, queries and fragments without WHATWG
 * URL normalization altering pattern characters.
 */
export function splitHttpOrigin(raw) {
  if (typeof raw !== 'string') return null;
  const m = HTTP_ORIGIN_RE.exec(raw);
  if (!m) return null;
  const scheme = m[1].toLowerCase();
  const host = m[2].toLowerCase();
  const port = m[3] ?? null;
  const rest = m[4] ?? '';
  if (port !== null) {
    const n = Number(port);
    if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
  }
  const effectivePort = port !== null ? Number(port) : (scheme === 'https' ? 443 : 80);
  const origin = `${scheme}://${host}${port !== null ? `:${port}` : ''}`;
  return { scheme, host, port, effectivePort, origin, rest, isLocal: LOCAL_HOST.test(host) };
}

/** True when `raw` is a bare `http(s)://host[:port]` origin (no path, query, hash or whitespace). */
export function isExactHttpOrigin(raw) {
  const parsed = splitHttpOrigin(raw);
  return Boolean(parsed && parsed.rest === '');
}

function normalizeOriginKey(raw) {
  const parsed = splitHttpOrigin(raw);
  if (!parsed || parsed.rest !== '') return null;
  return {
    exact: parsed.origin,
    canonical: `${parsed.scheme}://${parsed.host}:${parsed.effectivePort}`,
  };
}

/**
 * Builds an origin rewriter for Supabase Auth redirect URLs and email templates/subjects (#32, #33).
 * - Explicit `originMap` entries always take precedence.
 * - In `'preserve'` mode (default): rewrites only loopback origins matching the primary site origin
 *   (or the single unique loopback `(scheme, effectivePort)` in `redirectList` when `siteUrl` is
 *   absent/non-loopback); foreign hosts and distinct unmapped local ports remain untouched.
 * - In `'legacy'` mode: rewrites every loopback host to `appUrl`'s origin.
 */
export function createOriginRewriter(appUrl, {
  siteUrl = null,
  redirectList = [],
  originMap = {},
  redirectMode = 'preserve',
} = {}) {
  const mode = REDIRECT_MODES.has(redirectMode) ? redirectMode : 'preserve';
  const app = splitHttpOrigin(appUrl);
  if (!app || app.rest !== '') throw new Error(`Invalid shard appUrl origin: ${appUrl}`);

  const exactMap = new Map();
  const canonicalMap = new Map();
  for (const [from, to] of Object.entries(originMap ?? {})) {
    const src = normalizeOriginKey(from);
    const dst = splitHttpOrigin(to);
    if (!src) throw new Error(`Invalid supabase.auth.originMap key "${from}" (expected http(s)://host[:port])`);
    if (!dst || dst.rest !== '') throw new Error(`Invalid supabase.auth.originMap target "${to}" (expected http(s)://host[:port])`);
    exactMap.set(src.exact, dst.origin);
    canonicalMap.set(src.canonical, dst.origin);
  }

  let primaryLoopback = null;
  if (mode === 'preserve') {
    const site = splitHttpOrigin(siteUrl);
    if (site?.isLocal) {
      primaryLoopback = `${site.scheme}:${site.effectivePort}`;
    } else {
      const locals = new Set();
      for (const raw of redirectList ?? []) {
        const parsed = splitHttpOrigin(raw);
        if (!parsed || !parsed.isLocal) continue;
        const canonical = `${parsed.scheme}://${parsed.host}:${parsed.effectivePort}`;
        if (exactMap.has(parsed.origin) || canonicalMap.has(canonical)) continue;
        locals.add(`${parsed.scheme}:${parsed.effectivePort}`);
      }
      if (locals.size === 1) [primaryLoopback] = locals;
    }
  }

  const rewriteOrigin = (rawOrigin) => {
    const parsed = splitHttpOrigin(rawOrigin);
    if (!parsed) return rawOrigin;
    const canonical = `${parsed.scheme}://${parsed.host}:${parsed.effectivePort}`;
    if (exactMap.has(parsed.origin)) return exactMap.get(parsed.origin);
    if (canonicalMap.has(canonical)) return canonicalMap.get(canonical);
    if (!parsed.isLocal) return rawOrigin;
    if (mode === 'legacy') return app.origin;
    if (primaryLoopback && `${parsed.scheme}:${parsed.effectivePort}` === primaryLoopback) return app.origin;
    return rawOrigin;
  };

  return { mode, appOrigin: app.origin, rewriteOrigin };
}

/**
 * Rewrites configured origins inside email template HTML/text or subjects (#33) while preserving
 * external links, unrelated local ports, Go template expressions (`{{ .SiteURL }}`), and query values.
 */
export function rewriteConfiguredOriginsInText(text, rewriter) {
  if (typeof text !== 'string' || !text.includes('://')) return text;
  const fn = typeof rewriter === 'function' ? rewriter : rewriter.rewriteOrigin;
  return text.replace(ORIGIN_IN_TEXT_RE, (match, _host, _port, offset, source) => {
    // Skip URLs embedded inside query parameter values (e.g. `?next=http://localhost:3000/x`),
    // while still rewriting HTML attributes (`href="http://..."`, `href=http://...`) and Go `eq`.
    let scan = offset - 1;
    while (scan >= 0) {
      if (source[scan] === '}' && source[scan - 1] === '}') {
        const open = source.lastIndexOf('{{', scan - 2);
        if (open !== -1) { scan = open - 1; continue; }
      }
      if (/[\s"'<>]/.test(source[scan])) break;
      if (source[scan] === '?') return match;
      scan--;
    }
    return fn(match);
  });
}

function extractTomlAuthMeta(toml) {
  const lines = toml.split(/\r?\n/);
  let section = '';
  let siteUrl = null;
  let redirects = [];
  const templates = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(#|$)/.test(line)) continue;
    const table = /^\s*\[\s*([\w-]+(?:\.[\w-]+)*)\s*\]\s*(?:#.*)?$/.exec(line);
    if (table) { section = table[1]; continue; }
    const kv = /^(\s*([\w-]+)\s*=\s*)(.*)$/.exec(line);
    if (!kv) continue;
    const parsed = tomlValue(lines, i, kv[3]);
    i = parsed.end;
    const key = kv[2];
    if (section === 'auth' && key === 'site_url' && typeof parsed.value === 'string') siteUrl = parsed.value;
    else if (section === 'auth' && key === 'additional_redirect_urls' && Array.isArray(parsed.value)) redirects = parsed.value;
    else if (EMAIL_TEMPLATE_SECTION_RE.test(section) && key === 'content_path' && typeof parsed.value === 'string') {
      templates.push({ section, contentPath: parsed.value });
    }
  }
  return { siteUrl, redirectUrls: redirects, templates };
}

function extractJsonAuthMeta(config) {
  const siteUrl = typeof config?.auth?.site_url === 'string' ? config.auth.site_url : null;
  const redirects = Array.isArray(config?.auth?.additional_redirect_urls) ? config.auth.additional_redirect_urls : [];
  const templates = [];
  for (const group of ['template', 'notification']) {
    const bucket = config?.auth?.email?.[group];
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue;
    for (const [name, entry] of Object.entries(bucket)) {
      if (entry && typeof entry === 'object' && typeof entry.content_path === 'string') {
        templates.push({ section: `auth.email.${group}.${name}`, contentPath: entry.content_path });
      }
    }
  }
  return { siteUrl, redirectUrls: redirects, templates };
}

/** Extracts Auth site_url, redirect URLs, and configured email template paths from TOML or JSON/JSONC. */
export function extractSupabaseAuthMeta(file, text) {
  if (file.endsWith('.toml')) return extractTomlAuthMeta(text);
  const config = JSON.parse(stripJsonComments(text));
  return extractJsonAuthMeta(config);
}

/**
 * Rewrites a config.toml for one shard: project id, every published port, the auth site URL,
 * local redirect URLs (preserving wildcard patterns and distinct local ports by default — #32),
 * and configured origins inside Auth email subjects / isolated template paths (#33).
 * @param {string} toml
 * @param {{ projectId: string, supabase: Record<string, number> }} shard
 * @param {string} appUrl e.g. http://127.0.0.1:3101
 * @param {{ redirectMode?: 'preserve' | 'legacy', originMap?: Record<string, string>, adaptEmailTemplates?: boolean, templatePathOverrides?: Map<string, string> | Record<string, string> | null }} [options]
 */
export function shardConfigToml(toml, shard, appUrl, options = {}) {
  const {
    redirectMode = 'preserve',
    originMap = {},
    adaptEmailTemplates = true,
    templatePathOverrides = null,
  } = options ?? {};
  const overrideMap = templatePathOverrides instanceof Map
    ? templatePathOverrides
    : new Map(Object.entries(templatePathOverrides ?? {}));
  const newline = toml.includes('\r\n') ? '\r\n' : '\n';
  const lines = toml.split(/\r?\n/);
  const preMeta = (() => {
    try { return extractTomlAuthMeta(toml); } catch { return { siteUrl: null, redirectUrls: [], templates: [] }; }
  })();
  const rewriter = createOriginRewriter(appUrl, {
    siteUrl: preMeta.siteUrl,
    redirectList: preMeta.redirectUrls,
    originMap,
    redirectMode,
  });
  const out = [];
  const sections = new Set();
  const values = new Set();
  const tables = new Set();
  let section = '';
  let keys = new Set();
  let header = -1;
  function insertRequired() {
    const required = Object.hasOwn(REQUIRED_KEYS, section) ? REQUIRED_KEYS[section] : [];
    const missing = required.filter(key => !keys.has(key)).map(key => `${key} = ${shard.supabase[PORT_KEYS[section][key]]}`);
    if (!section && !keys.has('project_id')) missing.push(`project_id = "${shard.projectId}"`);
    if (section === 'auth' && !keys.has('site_url')) missing.push(`site_url = ${JSON.stringify(appUrl)}`);
    for (const key of [...keys, ...missing.map(line => line.split(' ')[0])]) {
      const name = section ? section + '.' + key : key;
      if (tables.has(name)) throw invalidToml(header);
      values.add(name);
    }
    out.splice(header + 1, 0, ...missing);
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(#|$)/.test(line)) { out.push(line); continue; }
    const table = /^\s*\[\s*([\w-]+(?:\.[\w-]+)*)\s*\]\s*(?:#.*)?$/.exec(line);
    if (table) {
      insertRequired();
      section = table[1];
      if (sections.has(section)) throw invalidToml(i);
      sections.add(section);
      let prefix = '';
      for (const part of section.split('.')) {
        prefix = prefix ? prefix + '.' + part : part;
        if (values.has(prefix)) throw invalidToml(i);
        tables.add(prefix);
      }
      keys = new Set();
      header = out.length;
      out.push(line);
      continue;
    }
    const kv = /^(\s*([\w-]+)\s*=\s*)(.*)$/.exec(line);
    if (!kv || keys.has(kv[2])) throw invalidToml(i);
    const [, prefix, key, raw] = kv;
    keys.add(key);
    const start = i;
    const parsed = tomlValue(lines, i, raw);
    i = parsed.end;
    const value = parsed.value;
    const ports = Object.hasOwn(PORT_KEYS, section) ? PORT_KEYS[section] : {};
    let replacement;
    if (!section && key === 'project_id') replacement = shard.projectId;
    else if (Object.hasOwn(ports, key)) {
      if (!Number.isInteger(value)) throw invalidToml(start);
      replacement = shard.supabase[ports[key]];
    }
    else if (section === 'auth' && key === 'site_url') replacement = appUrl;
    else if (section === 'auth' && key === 'additional_redirect_urls') {
      if (!Array.isArray(value) || value.some(v => typeof v !== 'string')) throw invalidToml(start);
      replacement = redirectUrls(value, appUrl, { siteUrl: preMeta.siteUrl, originMap, redirectMode });
    } else if (EMAIL_TEMPLATE_SECTION_RE.test(section) && key === 'subject' && adaptEmailTemplates !== false && typeof value === 'string') {
      replacement = rewriteConfiguredOriginsInText(value, rewriter);
    } else if (EMAIL_TEMPLATE_SECTION_RE.test(section) && key === 'content_path' && overrideMap.has(section)) {
      if (typeof value !== 'string') throw invalidToml(start);
      replacement = overrideMap.get(section);
    } else {
      out.push(...lines.slice(start, i + 1));
      continue;
    }
    if (typeof value !== typeof replacement || replacement === undefined) throw invalidToml(start);
    out.push(prefix + JSON.stringify(replacement) + parsed.comment);
  }
  insertRequired();
  // Omitted primary tables would bind the CLI's shared default ports.
  for (const name of ['api', 'db']) {
    if (sections.has(name)) continue;
    if (values.has(name)) throw invalidToml(0);
    section = name;
    keys = new Set();
    header = out.length;
    out.push(`[${name}]`);
    insertRequired();
  }
  return out.join(newline);
}

const invalidToml = i => new Error(`Invalid or unsupported Supabase TOML at line ${i + 1}`);

// Conservative TOML subset: bare keys, tables, strings, numbers, booleans and arrays.
// Tokenize per line so comments cannot consume a closing bracket on a later line.
// Parse the normalized value only, preserving unrelated original source verbatim.
function tomlValue(lines, start, raw) {
  let depth = 0;
  let json = '';
  for (let end = start; end < lines.length; end++) {
    const line = end === start ? raw : lines[end];
    let comment = '';
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (ch === '#') { comment = ' ' + line.slice(j); break; }
      if (ch === '"' || ch === "'") {
        const begin = j;
        while (++j < line.length && line[j] !== ch) {
          if (ch === '"' && line[j] === '\\') j++;
        }
        if (j >= line.length) throw invalidToml(end);
        json += ch === "'" ? JSON.stringify(line.slice(begin + 1, j)) : line.slice(begin, j + 1);
        continue;
      }
      if (ch === '[') depth++;
      if (ch === ']') {
        if (--depth < 0) throw invalidToml(end);
        if (/\[\s*,\s*$/.test(json)) throw invalidToml(end);
        json = json.replace(/,\s*$/, '');
      }
      if (ch === '{' || ch === '}') throw invalidToml(end);
      json += ch;
    }
    if (!depth) {
      try {
        const value = JSON.parse(json, (_, v) => {
          if (v === null || (typeof v === 'number' && !Number.isFinite(v))) throw invalidToml(start);
          return v;
        });
        return { value, end, comment };
      } catch { throw invalidToml(start); }
    }
    json += '\n';
  }
  throw invalidToml(start);
}

/**
 * The same rewrite for config.jsonc / config.json (CLI 3). Comments are dropped: the shard's copy is
 * thrown away after the run.
 */
export function shardConfigJson(text, shard, appUrl, options = {}) {
  const {
    redirectMode = 'preserve',
    originMap = {},
    adaptEmailTemplates = true,
    templatePathOverrides = null,
  } = options ?? {};
  const overrideMap = templatePathOverrides instanceof Map
    ? templatePathOverrides
    : new Map(Object.entries(templatePathOverrides ?? {}));
  let config;
  try { config = JSON.parse(stripJsonComments(text)); }
  catch { throw new Error('Invalid Supabase JSON/JSONC configuration'); }
  const object = v => v && typeof v === 'object' && !Array.isArray(v);
  if (!object(config) || ('project_id' in config && typeof config.project_id !== 'string') ||
      ('auth' in config && (!object(config.auth) || ('site_url' in config.auth && typeof config.auth.site_url !== 'string')))) {
    throw new Error('Invalid Supabase configuration');
  }
  const redirects = config.auth?.additional_redirect_urls;
  if (redirects !== undefined && (!Array.isArray(redirects) || redirects.some(v => typeof v !== 'string'))) {
    throw new Error('Invalid Supabase redirect list');
  }
  const originalSiteUrl = typeof config.auth?.site_url === 'string' ? config.auth.site_url : null;
  const rewriter = createOriginRewriter(appUrl, {
    siteUrl: originalSiteUrl,
    redirectList: redirects ?? [],
    originMap,
    redirectMode,
  });
  config.project_id = shard.projectId;
  if (!('api' in config)) config.api = {};
  if (!('db' in config)) config.db = {};
  for (const [name, keys] of Object.entries(PORT_KEYS)) {
    const [top, sub] = name.split('.');
    const target = sub ? config[top]?.[sub] : config[top];
    if (target === undefined) continue;
    if (!object(target)) throw new Error(`Invalid Supabase section: ${name}`);
    for (const [key, port] of Object.entries(keys)) {
      if (key in target && !Number.isInteger(target[key])) throw new Error(`Invalid Supabase port: ${name}.${key}`);
      if (key in target || REQUIRED_KEYS[name]?.includes(key)) target[key] = shard.supabase[port];
    }
  }
  if (config.auth) {
    config.auth.site_url = appUrl;
    if (redirects !== undefined || redirectMode === 'legacy') {
      config.auth.additional_redirect_urls = redirectUrls(redirects ?? [], appUrl, {
        siteUrl: originalSiteUrl,
        originMap,
        redirectMode,
      });
    }
    for (const group of ['template', 'notification']) {
      const bucket = config.auth.email?.[group];
      if (!object(bucket)) continue;
      for (const [name, entry] of Object.entries(bucket)) {
        if (!object(entry)) continue;
        const section = `auth.email.${group}.${name}`;
        if (adaptEmailTemplates !== false && typeof entry.subject === 'string') {
          entry.subject = rewriteConfiguredOriginsInText(entry.subject, rewriter);
        }
        if (overrideMap.has(section)) {
          if (typeof entry.content_path !== 'string') throw new Error(`Invalid Supabase template path: ${section}.content_path`);
          entry.content_path = overrideMap.get(section);
        }
      }
    }
  }
  return `${JSON.stringify(config, null, 2)}\n`;
}

/** JSON with comments and trailing commas → JSON. Strings are left alone. */
export function stripJsonComments(text) {
  let out = '';
  // JSON.parse silently discards earlier definitions, including escaped spellings.
  const objects = [];
  let token;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      token = text.slice(i, j + 1);
      out += token;
      i = j;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) throw new Error('Unterminated JSONC comment');
      out += ' ';
      i = end + 1;
    } else {
      if (ch === '{') objects.push(new Set());
      if (ch === '}') objects.pop();
      if (ch === ':' && objects.length) {
        const keys = objects.at(-1);
        const key = JSON.parse(token);
        if (keys.has(key)) throw new Error('Duplicate JSONC key');
        keys.add(key);
      }
      if (ch === ']' || ch === '}') {
        if (/[\[{]\s*,\s*$/.test(out)) throw new Error('Invalid JSONC comma');
        out = out.replace(/,\s*$/, '');
      }
      out += ch;
    }
  }
  return out;
}

/** Rewrites whichever config format the project uses. */
export function shardConfigText(file, text, shard, appUrl, options = {}) {
  const rewrite = file.endsWith('.toml') ? shardConfigToml : shardConfigJson;
  const result = rewrite(text, shard, appUrl, options);
  // Parse the generated copy again. Every binding must already be in place.
  if (rewrite(result, shard, appUrl, options) !== result) throw new Error('Unstable Supabase config rewrite');
  return result;
}

/**
 * Rewrites Auth `additional_redirect_urls` onto the shard's origin while preserving wildcard
 * semantics, escapes, queries, fragments, empty lists and distinct unmapped local ports in
 * `'preserve'` mode (default — #32). Pass `{ redirectMode: 'legacy' }` for the old `/**` catch-all.
 */
export function redirectUrls(urls, appUrl, options = {}) {
  const rewriter = createOriginRewriter(appUrl, {
    siteUrl: options?.siteUrl ?? null,
    redirectList: urls,
    originMap: options?.originMap ?? {},
    redirectMode: options?.redirectMode ?? 'preserve',
  });
  const out = urls.map((raw) => {
    const parsed = splitHttpOrigin(raw);
    if (!parsed) return raw;
    return `${rewriter.rewriteOrigin(parsed.origin)}${parsed.rest}`;
  });
  if (rewriter.mode === 'legacy') out.push(`${rewriter.appOrigin}/**`);
  return [...new Set(out)];
}

/**
 * Resolves and validates configured Supabase Auth template `content_path` entries against the
 * project root. Rejects absolute paths, NUL bytes, missing files, path escapes and symlinks
 * pointing outside the project root or to non-regular files (#33).
 */
export function validateTemplatePaths(supabaseDir, root, templates = []) {
  const projectRoot = realpathSync(path.resolve(root ?? path.dirname(supabaseDir)));
  const resolved = [];
  for (const tpl of templates) {
    const raw = tpl?.contentPath;
    if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0')) {
      throw new Error(`Invalid Supabase template path in ${tpl?.section ?? 'auth.email'}`);
    }
    if (path.isAbsolute(raw)) {
      throw new Error(`Supabase template path in ${tpl.section} must be relative to project root`);
    }
    const abs = path.resolve(projectRoot, raw);
    const relLogical = path.relative(projectRoot, abs);
    if (!relLogical || relLogical === '..' || relLogical.startsWith(`..${path.sep}`) || path.isAbsolute(relLogical)) {
      throw new Error(`Supabase template path in ${tpl.section} escapes project root`);
    }
    if (!existsSync(abs)) {
      throw new Error(`Supabase template file not found for ${tpl.section}: ${raw}`);
    }
    const real = realpathSync(abs);
    const relReal = path.relative(projectRoot, real);
    if (!relReal || relReal === '..' || relReal.startsWith(`..${path.sep}`) || path.isAbsolute(relReal)) {
      throw new Error(`Supabase template path in ${tpl.section} resolves outside project root via symlink`);
    }
    const st = lstatSync(real);
    if (!st.isFile()) {
      throw new Error(`Supabase template path in ${tpl.section} must be a regular file`);
    }
    resolved.push({ section: tpl.section, contentPath: raw, realPath: real });
  }
  return resolved;
}

/** Creates the CLI workdir of a shard and returns it. */
export function createWorkdir(shard, { supabaseDir, workdir, appUrl, root = null, auth = {} }) {
  const dir = path.join(workdir, 'supabase');
  rmSync(workdir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  const source = supabaseConfigFile(supabaseDir);
  if (!source) throw new Error(`no Supabase config (${CONFIG_NAMES.join(', ')}) in ${supabaseDir}`);
  const sourceText = readFileSync(source, 'utf8');
  const redirectMode = auth?.redirectMode ?? 'preserve';
  const originMap = auth?.originMap ?? {};
  const adaptEmailTemplates = auth?.adaptEmailTemplates !== false;

  const templatePathOverrides = new Map();
  const meta = extractSupabaseAuthMeta(source, sourceText);
  if (meta.templates.length) {
    const validated = validateTemplatePaths(supabaseDir, root, meta.templates);
    if (adaptEmailTemplates) {
      const rewriter = createOriginRewriter(appUrl, {
        siteUrl: meta.siteUrl,
        redirectList: meta.redirectUrls,
        originMap,
        redirectMode,
      });
      // Ensure private real directory (never follow a symlinked directory when writing adapted templates).
      const realWorkdir = realpathSync(workdir);
      const dirStat = lstatSync(dir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        throw new Error('Shard supabase directory must not be a symlink');
      }
      const tplDir = path.join(dir, '.shardstack-templates');
      mkdirSync(tplDir, { mode: 0o755 });
      const tplDirStat = lstatSync(tplDir);
      if (tplDirStat.isSymbolicLink() || !tplDirStat.isDirectory()) {
        throw new Error('Shard template directory must not be a symlink');
      }
      const realTplDir = realpathSync(tplDir);
      for (const tpl of validated) {
        const content = readFileSync(tpl.realPath, 'utf8');
        const adapted = rewriteConfiguredOriginsInText(content, rewriter);
        const base = path.basename(tpl.realPath).replace(/[^a-zA-Z0-9_.-]/g, '_');
        const safeName = `${tpl.section.replace(/[^a-zA-Z0-9_.-]/g, '_')}-${base}`;
        const dest = path.join(realTplDir, safeName);
        const relCheck = path.relative(realWorkdir, dest);
        if (!relCheck || relCheck === '..' || relCheck.startsWith(`..${path.sep}`) || path.isAbsolute(relCheck)) {
          throw new Error(`Refusing to write adapted template outside shard workdir for ${tpl.section}`);
        }
        writeFileSync(dest, adapted, { flag: 'wx', mode: 0o644 });
        templatePathOverrides.set(tpl.section, `./supabase/.shardstack-templates/${safeName}`);
      }
    }
  }

  const rewritten = shardConfigText(source, sourceText, shard, appUrl, {
    redirectMode,
    originMap,
    adaptEmailTemplates,
    templatePathOverrides,
  });
  writeFileSync(path.join(dir, path.basename(source)), rewritten, { mode: 0o600 });
  for (const entry of readdirSync(supabaseDir)) {
    if (!NOT_LINKED.has(entry)) linkOrCopy(path.join(supabaseDir, entry), path.join(dir, entry));
  }
  return workdir;
}

const docker = (args, timeout = 15000) => execFileSync('docker', args, { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });
const tail = (text, n = 15) => String(text).trim().split('\n').slice(-n).join('\n');

/**
 * Starts a shard's stack. With `isolateNetwork` the shard gets its own Docker network that publishes
 * ports on 127.0.0.1 only. Honors `signal` / `isAborted` so cancellation stops provisioning promptly.
 */
export async function startStack(shard, { root, workdir, exclude, isolateNetwork, env, signal = null, isAborted = null, preallocatedNetworks = null, networkName = null, reuseNetwork = false, subnetPool = null }) {
  if (!OWN_PROJECT_ID.test(shard.projectId)) throw new Error(`refusing to start a stack with a foreign project id: ${shard.projectId}`);
  if (signal?.aborted || isAborted?.()) throw new Error('run stopped');
  if (!claims.has(shard)) {
    const claim = claimStack(shard.projectId);
    claims.set(shard, claim);
  }
  const args = ['start', '--workdir', workdir];
  if (isolateNetwork) {
    const netName = networkName || (reuseNetwork ? reusableNetworkName(shard.db?.port ?? shard.supabase?.db, ownerId()) : networkOf(shard));
    if (!preallocatedNetworks?.has(netName)) {
      if (reuseNetwork) {
        await ensureReusableNetwork(netName, shard.db?.port ?? shard.supabase?.db, {
          env,
          owner: ownerId(),
          subnetPool,
          signal,
        });
      } else {
        const created = await run('docker', [
          'network', 'create', '--driver', 'bridge',
          '--opt', `${BINDING_OPTION}=127.0.0.1`,
          '--label', `${NETWORK_LABEL}=${root}`,
          '--label', `${PROVIDER_LABEL}=supabase`,
          netName,
        ], { env, timeoutMs: 20000, signal });
        if (created.aborted || signal?.aborted || isAborted?.()) throw new Error('run stopped');
        if (created.code !== 0) throw new Error(`docker network create (${netName}) failed: ${tail(created.err || created.out, 5)}`);
      }
    }
    args.push('--network-id', netName);
  }
  if (exclude.length) args.push('--exclude', exclude.join(','));
  const r = await run('supabase', args, { cwd: workdir, env, signal });
  if (r.aborted || signal?.aborted || isAborted?.()) throw new Error('run stopped');
  if (r.code !== 0) throw new Error(`supabase start failed: ${tail(r.err || r.out) || `exit ${r.code}`}`);
}

export const networkOf = (shard) => `${shard.projectId}_net`;

/** Records a pre-created ownership claim on `shard` (used by network preallocation before stack start). */
export function attachStackClaim(shard, claimFile) {
  claims.set(shard, claimFile);
}

/** Releases an ownership claim for a stack whose preallocated network was rolled back before start. */
export function discardStackClaim(shard) {
  const claim = claims.get(shard);
  if (!claim) return;
  try { rmSync(claim, { force: true }); } catch { /* best-effort */ }
  claims.delete(shard);
}

/** URLs and keys of a running shard stack, read from `supabase status`. */
export async function stackCredentials(shard, { workdir, env, signal = null, isAborted = null }) {
  if (signal?.aborted || isAborted?.()) throw new Error('run stopped');
  const r = await run('supabase', ['status', '--workdir', workdir, '-o', 'env'], { cwd: workdir, env, signal });
  if (r.aborted || signal?.aborted || isAborted?.()) throw new Error('run stopped');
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
export async function removeStack(shard, { workdir, env, reuseNetwork = false }) {
  const claim = claims.get(shard);
  if (!claim) { rmSync(workdir, { recursive: true, force: true }); return; }
  const record = readJson(claim, null);
  if (!record || record.pid !== process.pid || record.owner !== ownerId() ||
      record.projectId !== shard.projectId || record.engine !== engineId(docker)) {
    throw new Error('Supabase ownership changed, refusing cleanup');
  }
  // `supabase stop` is the polite way; the label-based removal below is what makes sure, so a failed
  // stop (a stack that never came up, a config the CLI rejects) is not a problem by itself.
  // Teardown runs with its own bounded timeout and never consumes the run's abort signal.
  const problems = [];
  if (existsSync(workdir)) {
    await run('supabase', ['stop', '--workdir', workdir, '--no-backup'], { cwd: workdir, env, timeoutMs: 60000 });
  }
  try {
    const ids = docker(['ps', '-aq', '--filter', `label=${PROJECT_LABEL}=${shard.projectId}`]).split(/\s+/).filter(Boolean);
    if (ids.length) docker(['rm', '-f', ...ids]);
    const volumes = docker(['volume', 'ls', '-q', '--filter', `label=${PROJECT_LABEL}=${shard.projectId}`]).split(/\s+/).filter(Boolean);
    if (volumes.length) docker(['volume', 'rm', '-f', ...volumes]);
    if (!reuseNetwork) {
      const nets = docker(['network', 'ls', '-q', '--filter', `name=^${networkOf(shard)}$`]).split(/\s+/).filter(Boolean);
      if (nets.length) docker(['network', 'rm', ...nets]);
    }
  } catch (error) { problems.push(`docker cleanup: ${tail(error.stderr ?? error.message, 3)}`); }
  rmSync(workdir, { recursive: true, force: true });
  if (problems.length) throw new Error(problems.join('; '));
  rmSync(claim, { force: true });
  claims.delete(shard);
}

// Supabase CLI owns its labels. Bind its unique project to a private, durable
// record before provisioning. The live registry alone cannot prove ownership.
const claims = new WeakMap();
function engineId(exec) {
  const id = exec(['info', '--format', '{{.ID}}']).trim();
  if (!id || id === '<no value>') throw new Error('Cannot identify Docker engine');
  return id;
}

function privatePath(file, directory) {
  const st = lstatSync(file);
  return (directory ? st.isDirectory() : st.isFile()) &&
    (typeof process.getuid !== 'function' || (st.uid === process.getuid() && !(st.mode & 0o077)));
}

export function claimStack(projectId, { dir = registryDir(), docker: exec = docker } = {}) {
  if (!OWN_PROJECT_ID.test(projectId)) throw new Error('Invalid Supabase project ID');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!privatePath(dir, true)) throw new Error('Supabase registry must be private');
  const file = path.join(dir, projectId + '.owner');
  const record = { projectId, owner: ownerId(), pid: process.pid, engine: engineId(exec) };
  writeFileSync(file, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
  return file;
}

export function findStale(liveRunIds, { dir = registryDir(), docker: exec = docker, ownership } = {}) {
  const errors = [];
  const lines = (args) => {
    try { return exec(args).split('\n').map((l) => l.trim()).filter(Boolean); }
    catch (error) { errors.push(`docker ${args[0]} failed: ${tail(error.stderr ?? error.message, 2)}`); return []; }
  };
  const checked = new Map();
  let engine;
  const stale = projectId => {
    if (!liveRunIds || !OWN_PROJECT_ID.test(projectId) || liveRunIds.has(runIdOfProject(projectId))) return false;
    if (checked.has(projectId)) return checked.get(projectId);
    let eligible = false;
    try {
      const file = path.join(dir, projectId + '.owner');
      if (privatePath(dir, true) && privatePath(file, false)) {
        const record = readJson(file, null);
        if (record?.projectId === projectId && record.owner === ownerId() &&
            Number.isSafeInteger(record.pid) && record.pid > 0 && record.pid <= 0x7fffffff &&
            record.engine === (engine ??= engineId(exec))) {
          eligible = !isAlive(record.pid);
          if (eligible) ownership?.set(projectId, { file, record, pending: new Set() });
          checked.set(projectId, eligible);
          return eligible;
        }
      }
    } catch { /* Missing records and unreadable ownership are not evidence of death. */ }
    errors.push(`Skipping Supabase ${projectId}: ownership unverified, inspect manually`);
    checked.set(projectId, false);
    return false;
  };
  const include = (project, kind, id) => {
    if (!stale(project)) return false;
    ownership?.get(project).pending.add(kind + ':' + id);
    return true;
  };
  const containers = lines(['ps', '-a', '--filter', `label=${PROJECT_LABEL}`, '--format', `{{.ID}}\t{{.Label "${PROJECT_LABEL}"}}`])
    .map((l) => l.split('\t')).filter(([id, project]) => include(project, 'containers', id)).map(([id]) => id);
  const volumes = lines(['volume', 'ls', '--filter', `label=${PROJECT_LABEL}`, '--format', `{{.Name}}\t{{.Label "${PROJECT_LABEL}"}}`])
    .map((l) => l.split('\t')).filter(([name, project]) => include(project, 'volumes', name)).map(([name]) => name);
  const networks = lines(['network', 'ls', '--filter', `label=${NETWORK_LABEL}`, '--format', `{{.Name}}\t{{.Label "${PROVIDER_LABEL}"}}\t{{.Label "${REUSABLE_LABEL}"}}`])
    .map((l) => l.split('\t'))
    .filter(([name, provider, reusable]) => reusable !== 'true' && (!provider || provider === 'supabase') && include(name.replace(/_net$/, ''), 'networks', name))
    .map(([name]) => name);
  return { containers, volumes, networks, errors };
}

/** Removes what findStale() returned resource-by-resource; returns counts removed and any errors. */
export function removeStale({ containers, volumes, networks, errors: discoveryErrors = [] }, context = {}) {
  const { docker: exec = docker, live = currentRuns } = context;
  // Refresh labels, registry, engine and owner PID before each removal phase.
  const ownership = new Map();
  const fresh = findStale(live(), { ...context, ownership });
  const errors = [...discoveryErrors];
  const attempt = (kind, args) => {
    if (!fresh[kind].includes(args.at(-1))) {
      errors.push('Skipping previously discovered Supabase resource: ownership or liveness changed');
      return false;
    }
    try {
      exec(args);
      for (const { pending } of ownership.values()) pending.delete(kind + ':' + args.at(-1));
      return true;
    }
    catch (error) {
      const msg = tail(error.stderr ?? error.message, 2);
      if (!/not found|no such/i.test(msg)) errors.push(`docker ${args[0]} failed: ${msg}`);
      return false;
    }
  };
  const result = {
    containers: containers.filter((id) => attempt('containers', ['rm', '-f', id])).length,
    volumes: volumes.filter((v) => attempt('volumes', ['volume', 'rm', '-f', v])).length,
    networks: networks.filter((n) => attempt('networks', ['network', 'rm', n])).length,
    errors,
  };
  // The provider may be called separately for containers, volumes and networks.
  // Retire ownership only when every resource in a complete scan was removed.
  if (!fresh.errors.some(message => message.startsWith('docker '))) {
    for (const { file, record, pending } of ownership.values()) {
      if (pending.size || JSON.stringify(readJson(file, null)) !== JSON.stringify(record)) continue;
      try { rmSync(file, { force: true }); }
      catch { errors.push(`Could not remove Supabase ownership record for ${record.projectId}`); }
    }
  }
  return result;
}
