import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveConfig } from '../src/config.mjs';
import { layoutShards } from '../src/plan.mjs';
import { supabaseProvider } from '../src/providers/supabase.mjs';
import {
  createWorkdir,
  redirectUrls,
  rewriteConfiguredOriginsInText,
  shardConfigJson,
  shardConfigText,
  shardConfigToml,
  splitHttpOrigin,
} from '../src/supabase.mjs';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

test('splitHttpOrigin & redirectUrls preserve wildcards, escapes, queries, fragments, empty lists and distinct local ports (#32)', () => {
  assert.equal(splitHttpOrigin('http://localhost:3000/auth/\\*/ok?a=1&b=2#tab')?.rest, '/auth/\\*/ok?a=1&b=2#tab');

  // Empty list stays empty in preserve mode; legacy mode adds /**.
  assert.deepEqual(redirectUrls([], 'http://127.0.0.1:3101'), []);
  assert.deepEqual(redirectUrls([], 'http://127.0.0.1:3101', { redirectMode: 'legacy' }), ['http://127.0.0.1:3101/**']);

  const mixed = [
    'http://127.0.0.1:3000/auth/callback',
    'http://localhost:3000/auth/*',
    'http://127.0.0.1:3000/app/**',
    'http://127.0.0.1:3000/escaped\\*path?next=1#frag',
    'http://127.0.0.1:3001/admin/callback',
    'https://partner.example/oauth/**',
  ];

  // With siteUrl=3000, port 3000 rewrites to shard 3101 while port 3001 & partner stay untouched!
  assert.deepEqual(redirectUrls(mixed, 'http://127.0.0.1:3101', { siteUrl: 'http://127.0.0.1:3000' }), [
    'http://127.0.0.1:3101/auth/callback',
    'http://127.0.0.1:3101/auth/*',
    'http://127.0.0.1:3101/app/**',
    'http://127.0.0.1:3101/escaped\\*path?next=1#frag',
    'http://127.0.0.1:3001/admin/callback',
    'https://partner.example/oauth/**',
  ]);

  // Explicit originMap maps both local ports to distinct shard origins without collapsing them.
  assert.deepEqual(redirectUrls(mixed, 'http://127.0.0.1:3101', {
    siteUrl: 'http://127.0.0.1:3000',
    originMap: {
      'http://127.0.0.1:3000': 'http://127.0.0.1:3101',
      'http://127.0.0.1:3001': 'http://127.0.0.1:38001',
    },
  }), [
    'http://127.0.0.1:3101/auth/callback',
    'http://127.0.0.1:3101/auth/*',
    'http://127.0.0.1:3101/app/**',
    'http://127.0.0.1:3101/escaped\\*path?next=1#frag',
    'http://127.0.0.1:38001/admin/callback',
    'https://partner.example/oauth/**',
  ]);

  // Without siteUrl and with 2 ambiguous local ports, preserve mode refuses to merge them silently.
  assert.deepEqual(redirectUrls(['http://127.0.0.1:3000/a', 'http://127.0.0.1:3001/b'], 'http://127.0.0.1:3101'), [
    'http://127.0.0.1:3000/a',
    'http://127.0.0.1:3001/b',
  ]);
});

test('TOML and JSON/JSONC preserve key-order independence and never add catch-all in preserve mode (#32)', () => {
  const [shard] = layoutShards(1, 'abcd1234', { app: 3100, supabase: 24000, step: 10 });
  // additional_redirect_urls appears BEFORE site_url!
  const toml = `[auth]
additional_redirect_urls = ["http://127.0.0.1:3000/auth/*", "http://127.0.0.1:3001/admin"]
site_url = "http://127.0.0.1:3000"

[auth.email.template.recovery]
subject = "Reset for http://127.0.0.1:3000 (not http://127.0.0.1:30000 or http://127.0.0.1:3001)"
content_path = "./supabase/templates/recovery.html"
`;
  const out = shardConfigText('config.toml', toml, shard, 'http://127.0.0.1:3101');
  assert.match(out, /additional_redirect_urls = \["http:\/\/127\.0\.0\.1:3101\/auth\/\*","http:\/\/127\.0\.0\.1:3001\/admin"\]/);
  assert.match(out, /site_url = "http:\/\/127\.0\.0\.1:3101"/);
  assert.match(out, /subject = "Reset for http:\/\/127\.0\.0\.1:3101 \(not http:\/\/127\.0\.0\.1:30000 or http:\/\/127\.0\.0\.1:3001\)"/);

  // Empty JSON list stays empty, and absent additional_redirect_urls stays absent in preserve mode.
  const jsonOut = JSON.parse(shardConfigJson('{"auth":{"site_url":"http://127.0.0.1:3000","additional_redirect_urls":[]}}', shard, 'http://127.0.0.1:3101'));
  assert.deepEqual(jsonOut.auth.additional_redirect_urls, []);
  const jsonAbsent = JSON.parse(shardConfigJson('{"auth":{"site_url":"http://127.0.0.1:3000"}}', shard, 'http://127.0.0.1:3101'));
  assert.equal('additional_redirect_urls' in jsonAbsent.auth, false);
  const legacyJson = JSON.parse(shardConfigJson('{"auth":{"site_url":"http://127.0.0.1:3000","additional_redirect_urls":[]}}', shard, 'http://127.0.0.1:3101', { redirectMode: 'legacy' }));
  assert.deepEqual(legacyJson.auth.additional_redirect_urls, ['http://127.0.0.1:3101/**']);
});

test('email templates & subjects rewrite safely in isolated private copies without touching sources or following symlinks outside root (#33)', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ss-tpl-'));
  const outside = mkdtempSync(path.join(os.tmpdir(), 'ss-tpl-outside-'));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  const sbDir = path.join(root, 'supabase');
  const tplDir = path.join(sbDir, 'templates');
  mkdirSync(tplDir, { recursive: true });
  const recoverySrc = path.join(tplDir, 'recovery.html');
  const recoveryHtml = `<a href="{{ .SiteURL }}/confirm?token={{ .TokenHash }}&next=http://127.0.0.1:3000/keep-query">Confirm</a>
<a href="http://127.0.0.1:3000/reset">Reset</a>
<a href="http://127.0.0.1:30000/unrelated">Port30000</a>
<a href="http://127.0.0.1:3001/admin">Admin</a>
<a href="https://external.example/docs">Docs</a>
{{ if eq .RedirectTo "http://127.0.0.1:3000/recover" }}OK{{ end }}`;
  writeFileSync(recoverySrc, recoveryHtml);
  const sourceHashBefore = sha256(readFileSync(recoverySrc, 'utf8'));

  // Internal symlink inside project root is allowed and copied (never written through).
  const sharedHtml = path.join(tplDir, 'shared-invite.html');
  writeFileSync(sharedHtml, '<p>Invite http://127.0.0.1:3000/invite</p>');
  const inviteLink = path.join(tplDir, 'invite.html');
  symlinkSync(sharedHtml, inviteLink);
  const inviteTargetHashBefore = sha256(readFileSync(sharedHtml, 'utf8'));

  const tomlPath = path.join(sbDir, 'config.toml');
  writeFileSync(tomlPath, `project_id = "demo"
[api]
port = 54321
[db]
port = 54322
[auth]
site_url = "http://127.0.0.1:3000"
additional_redirect_urls = ["http://127.0.0.1:3000/auth/callback"]
[auth.email.template.recovery]
subject = "{{ if eq .RedirectTo \\"http://127.0.0.1:3000/admin\\" }}Admin{{ else }}User{{ end }}"
content_path = "./supabase/templates/recovery.html"
[auth.email.template.invite]
subject = "Invite"
content_path = "./supabase/templates/invite.html"
`);

  const cfg = resolveConfig(root, {
    supabase: {
      dir: 'supabase',
      auth: {
        originMap: { 'http://127.0.0.1:3001': '{service.admin.url}' },
      },
    },
    services: {
      admin: { image: 'node:24-alpine', port: 8080 },
    },
  });
  const [shard1, shard2] = layoutShards(2, 'abcd1234', cfg.ports, supabaseProvider, cfg.services);
  assert.equal(supabaseProvider.checkFiles(cfg)[0].level, 'pass');

  const workdir1 = path.join(root, '.shardstack-w1');
  const workdir2 = path.join(root, '.shardstack-w2');
  supabaseProvider.prepare(shard1, { config: cfg, workdir: workdir1, appUrl: 'http://127.0.0.1:3101' });
  supabaseProvider.prepare(shard2, { config: cfg, workdir: workdir2, appUrl: 'http://127.0.0.1:3102' });

  const cfg1 = readFileSync(path.join(workdir1, 'supabase', 'config.toml'), 'utf8');
  const cfg2 = readFileSync(path.join(workdir2, 'supabase', 'config.toml'), 'utf8');
  assert.match(cfg1, /content_path = "\.\/supabase\/\.shardstack-templates\/auth\.email\.template\.recovery-recovery\.html"/);
  assert.ok(cfg1.includes('http://127.0.0.1:3101/admin'));
  assert.ok(cfg2.includes('http://127.0.0.1:3102/admin'));

  const tpl1Path = path.join(workdir1, 'supabase', '.shardstack-templates', 'auth.email.template.recovery-recovery.html');
  assert.equal(lstatSync(tpl1Path).isSymbolicLink(), false);
  if (process.platform !== 'win32') {
    assert.equal(lstatSync(tpl1Path).mode & 0o444, 0o444);
  }
  const adapted1 = readFileSync(tpl1Path, 'utf8');
  assert.ok(adapted1.includes('href="{{ .SiteURL }}/confirm?token={{ .TokenHash }}&next=http://127.0.0.1:3000/keep-query"'));
  assert.ok(adapted1.includes('href="http://127.0.0.1:3101/reset"'));
  assert.ok(adapted1.includes('href="http://127.0.0.1:30000/unrelated"'));
  assert.ok(adapted1.includes('href="http://127.0.0.1:38001/admin"'));
  assert.ok(adapted1.includes('href="https://external.example/docs"'));
  assert.ok(adapted1.includes('eq .RedirectTo "http://127.0.0.1:3101/recover"'));

  const tpl2Path = path.join(workdir2, 'supabase', '.shardstack-templates', 'auth.email.template.recovery-recovery.html');
  const adapted2 = readFileSync(tpl2Path, 'utf8');
  assert.ok(adapted2.includes('href="http://127.0.0.1:3102/reset"'));
  assert.ok(adapted2.includes('href="http://127.0.0.1:38002/admin"'));

  // Source hashes remain strictly unchanged.
  assert.equal(sha256(readFileSync(recoverySrc, 'utf8')), sourceHashBefore);
  assert.equal(sha256(readFileSync(sharedHtml, 'utf8')), inviteTargetHashBefore);

  // Traversal & escaping symlink are rejected in doctor AND createWorkdir.
  const secretFile = path.join(outside, 'secret.html');
  writeFileSync(secretFile, 'http://127.0.0.1:3000/secret');
  const escapeLink = path.join(tplDir, 'escape.html');
  symlinkSync(secretFile, escapeLink);
  writeFileSync(tomlPath, `[auth]\nsite_url = "http://127.0.0.1:3000"\n[auth.email.template.recovery]\ncontent_path = "./supabase/templates/escape.html"\n`);
  assert.equal(supabaseProvider.checkFiles(cfg)[0].level, 'fail');
  assert.throws(() => createWorkdir(shard1, { supabaseDir: sbDir, workdir: path.join(root, '.w-bad'), appUrl: 'http://127.0.0.1:3101', root }), /outside project root/);
  assert.equal(existsSync(path.join(root, '.w-bad', 'supabase', '.shardstack-templates')), false);

  writeFileSync(tomlPath, `[auth]\nsite_url = "http://127.0.0.1:3000"\n[auth.email.template.recovery]\ncontent_path = "../outside.html"\n`);
  assert.equal(supabaseProvider.checkFiles(cfg)[0].level, 'fail');

  // Verify origin boundary helper directly.
  assert.equal(
    rewriteConfiguredOriginsInText('http://127.0.0.1:3000/a http://127.0.0.1:30000/b', (o) => o === 'http://127.0.0.1:3000' ? 'http://127.0.0.1:3101' : o),
    'http://127.0.0.1:3101/a http://127.0.0.1:30000/b',
  );
});

test('supabase.auth config validation rejects invalid modes and originMap entries (#32, #33)', () => {
  assert.throws(() => resolveConfig('/repo', { supabase: { auth: { redirectMode: 'wild' } } }), /redirectMode/);
  assert.throws(() => resolveConfig('/repo', { supabase: { auth: { adaptEmailTemplates: 'yes' } } }), /adaptEmailTemplates/);
  assert.throws(() => resolveConfig('/repo', { supabase: { auth: { originMap: { 'http://127.0.0.1:3000/path': '{app.url}' } } } }), /originMap/);
  assert.throws(() => resolveConfig('/repo', { supabase: { auth: { originMap: { 'http://127.0.0.1:3000': 'not-an-origin' } } } }), /originMap/);
});
