import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const action = fileURLToPath(new URL('../action/run.mjs', import.meta.url));
for (const code of [0, 1, 2]) {
  test(`action preserves exit ${code} and only reports the current run`, t => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), 'ss-action-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const pkg = path.join(cwd, 'node_modules/shardstack');
    const dir = path.join(cwd, 'custom output/runs/abc12345');
    mkdirSync(pkg, { recursive: true });
    mkdirSync(dir, { recursive: true });
    const json = (file, value) => writeFileSync(file, JSON.stringify(value));
    json(path.join(pkg, 'package.json'), { bin: { shardstack: 'cli.mjs' } });
    writeFileSync(path.join(pkg, 'cli.mjs'), `
      import assert from 'node:assert/strict';
      assert.deepEqual(process.argv.slice(2), ['run', '--shards', '2', '--files', 'one spec,two']);
      if (${code} !== 2) console.log('shardstack run abc12345: 2 tests');
      process.exitCode = ${code};
    `);
    const summary = { runId: 'abc12345', exitCode: code, durationMs: 123, failures: ['sensitive'],
      counts: { passed: 2 - code, failed: code, skipped: 0, flaky: 0, missing: 0 } };
    json(path.join(dir, 'summary.json'), summary);
    json(path.join(cwd, 'custom output/last-run.json'), summary);
    json(path.join(dir, 'status.json'), { runId: summary.runId, started: 5, shards: [
      { index: 1, state: code ? 'failed' : 'passed', stepStarted: 15, ended: 25, cleanup: 'done' },
    ] });
    const output = path.join(cwd, 'output');
    const report = path.join(cwd, 'report');
    const result = spawnSync(process.execPath, [action], { cwd, env: { ...process.env,
      INPUT_FILES: 'one spec,two', INPUT_SHARDS: '2', INPUT_OUT_DIR: 'custom output',
      GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: report } });
    assert.equal(result.status, code, result.stderr.toString());
    const values = readFileSync(output, 'utf8');
    const body = readFileSync(report, 'utf8');
    assert.match(values, new RegExp('exit-code=' + code));
    assert.doesNotMatch(body, /sensitive/);
    if (code === 2) assert.doesNotMatch(values + body, /abc12345/);
    else {
      assert.match(values, /run-id=abc12345/);
      assert.match(body, /25|20 \| 10/);
      assert.ok(values.includes('shard-report=' + path.join(dir, 'shard-metrics.json')));
    }
  });
}
