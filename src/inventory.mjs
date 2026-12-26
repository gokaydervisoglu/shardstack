// The tests of the suite, as Playwright lists them through the shard config in list mode.
import path from 'node:path';
import { ENV, playwrightCli } from './playwright.mjs';
import { run } from './proc.mjs';
import { testsOf } from './report.mjs';

/**
 * @param {{ appDir: string, shardConfig: string, env: NodeJS.ProcessEnv, searchDirs?: string[] }} options
 * @returns {Promise<{ tests: ReturnType<typeof testsOf>, support: string[], supportByProject: Record<string, string[]> | null, rootDir: string | null, testDirs: Record<string, string> }>}
 */
export async function listTests({ appDir, shardConfig, env, searchDirs = [] }) {
  const cli = playwrightCli(appDir, [path.dirname(shardConfig), ...searchDirs]);
  const r = await run(process.execPath, [cli, 'test', '--list', '--reporter=json', '-c', shardConfig], {
    cwd: appDir, env: { ...env, [ENV.mode]: 'list' }, timeoutMs: 5 * 60 * 1000,
  });
  let report;
  try { report = JSON.parse(r.out.slice(r.out.indexOf('{'))); } catch {
    throw new Error(`could not list the tests (exit ${r.code}):\n${(r.err || r.out).trim().split('\n').slice(-15).join('\n')}`);
  }
  if (report.errors?.length) {
    throw new Error(`Playwright could not load the suite:\n${report.errors.map((e) => e.message ?? String(e)).join('\n').split('\n').slice(0, 20).join('\n')}`);
  }
  const meta = report.config?.metadata?.shardstack;
  if (meta?.mode !== 'list') throw new Error(`${path.basename(shardConfig)} does not export shardConfig(base) from "shardstack/playwright"`);
  const rootDir = report.config?.rootDir ?? null;
  const testDirs = Object.fromEntries((report.config?.projects ?? []).map((p) => [p.name, p.testDir]));
  return { tests: testsOf(report), support: meta.support ?? [], supportByProject: meta.supportByProject ?? null, rootDir, testDirs };
}
