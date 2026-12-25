import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shardConfigText, parseStatusEnv, redirectUrls, shardConfigJson, shardConfigToml, stripJsonComments } from '../src/supabase.mjs';
import { layoutShards } from '../src/plan.mjs';

const TOML = `project_id = "myapp"

[api]
enabled = true
port = 54321

[db]
port = 54322
shadow_port = 54320

[db.pooler]
port = 54329

[studio]
port = 54323

[inbucket]
port = 54324
# smtp_port = 54325

[auth]
site_url = "http://127.0.0.1:3000"
additional_redirect_urls = [
  "http://localhost:3000/auth/callback", # comment
  "https://example.com/**",
]
`;

test('config.toml is rewritten for the shard and nothing else changes', () => {
  const [shard] = layoutShards(1, 'abcd1234', { app: 3100, supabase: 24000, step: 10 });
  const out = shardConfigToml(TOML, shard, 'http://127.0.0.1:3101');
  assert.match(out, /^project_id = "ss_abcd1234_1"$/m);
  assert.match(out, /\[api\]\nenabled = true\nport = 24011/);
  assert.match(out, /\[db\]\nport = 24012\nshadow_port = 24013/);
  assert.match(out, /\[db.pooler\]\nport = 24014/);
  assert.match(out, /# smtp_port = 54325/);
  assert.match(out, /site_url = "http:\/\/127.0.0.1:3101"/);
  assert.match(out, /additional_redirect_urls = \["http:\/\/127\.0\.0\.1:3101\/auth\/callback","https:\/\/example\.com\/\*\*"\]/);
  assert.doesNotMatch(out, /54321|54322/);
  const legacyOut = shardConfigToml(TOML, shard, 'http://127.0.0.1:3101', { redirectMode: 'legacy' });
  assert.match(legacyOut, /additional_redirect_urls = \["http:\/\/127\.0\.0\.1:3101\/auth\/callback","https:\/\/example\.com\/\*\*","http:\/\/127\.0\.0\.1:3101\/\*\*"\]/);
});

test('a missing project_id is added', () => {
  const [shard] = layoutShards(1, 'abcd1234', { app: 3100, supabase: 24000, step: 10 });
  assert.match(shardConfigToml('[api]\nport = 1\n', shard, 'http://127.0.0.1:3101'), /^project_id = "ss_abcd1234_1"/);
});

test('full Supabase rewrite never falls back to default API or DB ports (#14)', () => {
  const [shard] = layoutShards(1, 'abcd1234', { app: 3100, supabase: 24000, step: 10 });
  const app = 'http://127.0.0.1:3101';
  const toml = shardConfigText('config.toml', '[auth]\nadditional_redirect_urls = ["http://localhost:3000/*#tab"]', shard, app);
  assert.ok(toml.includes(app + '/*#tab'));
  assert.match(toml, /\[api\]\nport = 24011/);
  assert.match(toml, /\[db\]\nport = 24012\nshadow_port = 24013/);
  const json = JSON.parse(shardConfigText('config.jsonc', '{}', shard, app));
  assert.equal(json.api.port, 24011);
  assert.equal(json.db.port, 24012);
  assert.equal(json.db.shadow_port, 24013);
  assert.throws(() => shardConfigText('config.toml', 'api = 42', shard, app));
});

test('redirect URLs keep foreign hosts and omit catch-all in preserve mode (#32)', () => {
  assert.deepEqual(redirectUrls(['https://a.example/x'], 'http://127.0.0.1:3101'), ['https://a.example/x']);
  assert.deepEqual(redirectUrls(['https://a.example/x'], 'http://127.0.0.1:3101', { redirectMode: 'legacy' }), ['https://a.example/x', 'http://127.0.0.1:3101/**']);
});

test('status env output is parsed', () => {
  const v = parseStatusEnv('API_URL="http://127.0.0.1:24011"\nANON_KEY="eyJ"\nSERVICE_ROLE_KEY="srk"\n');
  assert.equal(v.API_URL, 'http://127.0.0.1:24011');
  assert.equal(v.ANON_KEY, 'eyJ');
});

test('CLI 3 local_smtp section is rewritten and missing ports are added', () => {
  const [shard] = layoutShards(1, 'abcd1234', { app: 3100, supabase: 24000, step: 10 });
  const out = shardConfigToml('project_id = "x"\n\n[api]\nenabled = true\n\n[db]\nport = 54322\n\n[local_smtp]\nport = 54324\n', shard, 'http://127.0.0.1:3101');
  assert.match(out, /\[api\]\nport = 24011\nenabled = true/);
  assert.match(out, /\[db\]\nshadow_port = 24013\nport = 24012/);
  assert.match(out, /\[local_smtp\]\nport = 24016/);
});

test('config.jsonc is rewritten with comments, trailing commas and slashes in strings', () => {
  const [shard] = layoutShards(1, 'abcd1234', { app: 3100, supabase: 24000, step: 10 });
  const jsonc = `{
  // comment
  "project_id": "app",
  "api": { "port": 54321, "schemas": ["public"], },
  /* block */
  "db": { "port": 54322, "pooler": { "enabled": false, "port": 54329 } },
  "studio": { "enabled": true },
  "local_smtp": { "port": 54324 },
  "auth": { "site_url": "http://127.0.0.1:3000", "additional_redirect_urls": ["https://example.com/a//b"] },
}`;
  const out = JSON.parse(shardConfigJson(jsonc, shard, 'http://127.0.0.1:3101'));
  assert.equal(out.project_id, 'ss_abcd1234_1');
  assert.equal(out.api.port, 24011);
  assert.equal(out.db.port, 24012);
  assert.equal(out.db.shadow_port, 24013);
  assert.equal(out.db.pooler.port, 24014);
  assert.equal(out.studio.port, 24015);
  assert.equal(out.local_smtp.port, 24016);
  assert.equal(out.auth.site_url, 'http://127.0.0.1:3101');
  assert.deepEqual(out.auth.additional_redirect_urls, ['https://example.com/a//b']);
  assert.equal(stripJsonComments('{"a": "x // y"}'), '{"a": "x // y"}');
});

test('comments inside arrays preserve subsequent TOML sections and strings (#14)', () => {
  const [shard] = layoutShards(1, 'abcd1234', { app: 3100, supabase: 24000, step: 10 });
  const rewrite = s => shardConfigToml(s, shard, 'http://127.0.0.1:3101');
  const input = String.raw`[api]
schemas = [
  "public", # main
  "escaped\"#]",
]
[db]
port = 54322
[auth]
additional_redirect_urls = [
  "https://example.org/a#b", # keep
]
[studio]
enabled = true
[other]
name = "untouched"`.replaceAll('\n', '\r\n');
  const out = rewrite(input);
  assert.match(out, /port = 24012/);
  assert.match(out, /shadow_port = 24013/);
  assert.match(out, /site_url = "http:\/\/127.0.0.1:3101"/);
  assert.ok(out.includes('https://example.org/a#b'));
  assert.ok(out.endsWith('[other]\r\nname = "untouched"'));
  assert.throws(() => rewrite('[api]\nschemas = ["x"\n[db]\nport = 5'));
  assert.throws(() => rewrite('[db]\nport=123\nport=234'));
  assert.deepEqual(JSON.parse(stripJsonComments('{"a":"a,]b","b":"x,}y",/*ok*/}')), {a:'a,]b',b:'x,}y'});
});

test('unsupported config fails before provisioning without changing source or printing values (#14)', async t => {
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { supabaseProvider } = await import('../src/providers/supabase.mjs');
  const { resolveConfig } = await import('../src/config.mjs');
  const root = mkdtempSync(join(tmpdir(), 'ss-config-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cfg = resolveConfig(root, {});
  mkdirSync(cfg.paths.supabase);
  for (const [name, source] of [
    ['config.toml', '[api]\nschemas = ["sensitive"'],
    ['config.toml', '[auth]\nsite_url = """sensitive"""'],
    ['config.toml', '[auth]\nadditional_redirect_urls = [1] # sensitive'],
    ['config.toml', 'db = "sensitive"\n[db]\nport=123'],
    ['config.toml', '[db]\n[db.port]\nvalue="sensitive"'],
    ['config.toml', '[db]\nport=1.5'],
    ['config.jsonc', '{"api": [],"value":"sensitive"}'],
    ['config.jsonc', '{"db": {"port":"sensitive"}}'],
    ['config.jsonc', '{"auth": {"site_url":123}}'],
    ['config.jsonc', '{"db": {}, "db": {"value":"sensitive"}}'],
    ['config.jsonc', '{"db":{"port":123, /* duplicate */ "p\\u006frt":321}}'],
    ['config.jsonc', '{"value":"sensitive"} /*'],
  ]) {
    const file = join(cfg.paths.supabase, name);
    writeFileSync(file, source);
    const [check] = supabaseProvider.checkFiles(cfg);
    assert.equal(check.level, 'fail');
    assert.doesNotMatch(check.detail, /sensitive/);
    assert.equal(readFileSync(file, 'utf8'), source);
    rmSync(file);
  }
});
