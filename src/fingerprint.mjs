// A fingerprint of the working tree: HEAD plus the content of every changed or untracked file.
// Taken at the start and the end of a run; if they differ, the run tested more than one version of
// the code and is not trusted.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

/** Paths the run itself writes; changes there never count. */
const RUN_OUTPUT = [/(^|\/)\.shardstack(\/|$)/, /(^|\/)\.shardstack-build(\/|$)/, /(^|\/)next-env\.d\.ts$/, /(^|\/)test-results(\/|$)/, /(^|\/)playwright-report(\/|$)/, /(^|\/)blob-report(\/|$)/];

/**
 * @param {string} root
 * @returns {{ head: string | null, changed: number, hash: string } | null} null outside a git repository
 */
export function sourceFingerprint(root) {
  const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 2 ** 20, stdio: ['ignore', 'pipe', 'ignore'] });
  let head;
  let status;
  try {
    head = git(['rev-parse', '--verify', '-q', 'HEAD']).trim() || null;
  } catch { head = null; }
  try {
    status = git(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  } catch { return null; }
  const hash = createHash('sha256').update(`head:${head}\n`);
  const entries = status.split('\0').filter(Boolean).map((entry) => entry.slice(3)).filter((file) => !RUN_OUTPUT.some((re) => re.test(file))).sort();
  for (const file of entries) {
    const abs = path.join(root, file);
    hash.update(`file:${file}\n`);
    if (existsSync(abs) && statSync(abs).isFile()) hash.update(readFileSync(abs));
    else hash.update('<gone>');
  }
  return { head, changed: entries.length, hash: hash.digest('hex') };
}
