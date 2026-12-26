import { basename } from 'node:path';
import { ConfigError } from '../config.mjs';
import { moveSelection, screen } from '../monitor-screen.mjs';
import { createMonitor } from '../monitor.mjs';

const duration = ms => ms == null ? '-' : Math.floor(ms / 60000) + ':' + String(Math.floor(ms / 1000) % 60).padStart(2, '0');
const symbols = { bound: '+', listening: '~', free: '.', conflict: '!', unknown: '?' };
const pad = (value, width) => String(value ?? '-').padEnd(width);
const clean = text => text.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ');

function formatShardProgress(p) {
  if (!p) return '-';
  if (p.total > 0) return `${p.completed}/${p.total}`;
  if (p.filesPlanned > 0) return `${p.filesCompleted ?? 0}/${p.filesPlanned}f ${p.completed}t`;
  return `${p.completed}/?`;
}

export function render(frame, { detail = 'all', width = Infinity } = {}) {
  const { host, runs, staleLeftovers: stale } = frame;
  const conflicts = runs.reduce((n, r) => n + r.portConflicts.length, 0);
  const lines = [
    `ShardStack Monitor  ${frame.timestamp.slice(11, 19)} UTC  |  ${host.cpuThreads} CPU  ${host.availableRamGiB} GiB free` +
      (host.cpuTempC == null ? '' : `  ${host.cpuTempC}°C`),
    `Active ${runs.filter(r => r.alive).length}  |  Conflicts ${conflicts}  |  Leftovers ${stale ? Object.values(stale).reduce((a, b) => a + b, 0) : '?'}`,
  ];
  if (!frame.registryReadable) lines.push('! Cannot read run registry');
  if (!runs.length) lines.push('No matching runs.');
  if (stale && Object.values(stale).some(Boolean)) lines.push(`! Stale: ${stale.containers} containers, ${stale.networks} networks, ${stale.volumes} volumes. Check shardstack clean.`);
  for (const r of runs) {
    const label = r.projectName || basename(r.root);
    lines.push('', `${r.runId}  ${r.state}  ${duration(r.elapsedMs)}  PID ${r.pid}  ${r.provider ?? '-'}/${r.runner ?? '-'}  ${label}`);
    if (r.scheduler?.state === 'waiting' && r.scheduler.reason) {
      lines.push(`  ⏳ ${r.scheduler.mode}: ${r.scheduler.reason}`);
    } else if (r.scheduler?.allocation) {
      const a = r.scheduler.allocation;
      lines.push(`  scheduler ${r.scheduler.mode}: ${a.shards} shards, ${a.cpuThreads} CPU, ${a.ramGiB} GiB RAM, ${a.networks} networks`);
    }
    for (const c of r.portConflicts) lines.push(`! #${c.index} ${c.name ?? ''} ${c.port ?? ''} ${c.reason}`);
    const progress = r.shards.map(s => s.progress);
    if (progress.length && progress.every(p => p?.total > 0)) {
      const total = progress.reduce((n, p) => n + p.total, 0);
      const completed = progress.reduce((n, p) => n + p.completed, 0);
      const filled = Math.max(0, Math.min(20, Math.floor(20 * completed / total)));
      lines.push('    ' + '█'.repeat(filled) + '░'.repeat(20 - filled) + ` ${completed}/${total} tests`);
    } else if (progress.length && progress.some(p => p?.filesPlanned > 0)) {
      const filesPlanned = progress.reduce((n, p) => n + (p?.filesPlanned ?? 0), 0);
      const filesCompleted = progress.reduce((n, p) => n + (p?.filesCompleted ?? 0), 0);
      const observedTests = progress.reduce((n, p) => n + (p?.completed ?? 0), 0);
      const filled = filesPlanned > 0 ? Math.max(0, Math.min(20, Math.floor(20 * filesCompleted / filesPlanned))) : 0;
      lines.push('    ' + '█'.repeat(filled) + '░'.repeat(20 - filled) + ` ${filesCompleted}/${filesPlanned} files (${observedTests} tests)`);
    }
    if (r.shards.length) lines.push(' #  STATE              PROGRESS     TIME/EST     CPU%   MiB    APP    DB');
    for (const s of r.shards) {
      const { progress: p, resources: res, cleanup: c } = s;
      const port = v => v ? v.port + symbols[v.status] : '-';
      const tests = formatShardProgress(p);
      const cpu = res.totalCpuPct ?? res.hostCpuPct;
      const ram = res.totalRamMiB ?? res.hostRamMiB;
      const shownElapsed = s.testElapsedMs != null ? s.testElapsedMs : s.elapsedMs;
      const estTag = s.testElapsedMs != null ? duration(s.plannedMs) : `~${duration(s.plannedMs)}`;
      lines.push(' ' + pad(s.index, 3) + pad(s.state, 19) + pad(tests, 13) + pad(duration(shownElapsed) + '/' + estTag, 13)
        + pad(cpu, 7) + pad(ram == null ? '-' : Math.round(ram), 7) + pad(port(s.ports.app), 7) + port(s.ports.db));
      const ids = Object.entries(s.pids).map(([role, id]) => role + '=' + id).join(' ');
      const workerTag = s.workerId ? `${s.workerId}${s.slotIndex && s.slotIndex !== s.index ? `:${s.slotIndex}` : ''}` : '';
      if (workerTag || ids || c.state !== 'idle') {
        lines.push(`    ${workerTag ? `[${workerTag}]  ` : ''}${ids}${ids ? '  ' : ''}cleanup ${c.state}${s.transport === 'ssh' ? '' : `  processes ${c.remainingProcesses}`}`);
      }
      if (detail === 'ports' || detail === 'all') {
        lines.push('    ' + Object.entries(s.ports).map(([k, v]) => k + '=' + port(v) + (v.listener ? '@' + v.listener : '')).join(' '));
      }
      if (detail === 'docker' || detail === 'all') {
        const trackInfo = s.tracking ? `  tracked ${s.tracking.matched ?? '?'}/${s.tracking.registered} (${s.tracking.coverage})` : '';
        lines.push(`    Docker ${res.dockerCpuPct ?? '-'}% ${res.dockerRamMiB ?? '-'} MiB  containers ${c.containers ?? '?'}  networks ${c.networks ?? '?'}  volumes ${c.volumes ?? '?'}${trackInfo}`);
      }
    }
  }
  lines.push('', '+ owned  ~ listening  . free  ! conflict  ? unknown');
  if (runs.some(r => r.shards.some(s => s.resources.totalCpuPct === null))) lines.push('CPU/RAM show host only where Docker data is unavailable.');
  return lines.map(line => clean(line).slice(0, width)).join('\n');
}

export async function monitorCommand(options) {
  const { json, jsonl, root, run } = options;
  const interval = Number(options.interval ?? 1000);
  if (!Number.isInteger(interval) || interval < 250 || interval > 2147483647) throw new ConfigError('--interval must be an integer between 250 and 2147483647 ms');
  if (jsonl && (json || options.once)) throw new ConfigError('--jsonl cannot be combined with --once or --json');
  if (options.all && (run || root)) throw new ConfigError('--all cannot be combined with filters');
  const { stdin, stdout } = process;
  const once = json || options.once || (!stdout.isTTY && !jsonl);
  const interactive = !once && !jsonl;
  const read = createMonitor({ once, root, run, docker: !options['no-docker'] });
  const color = !process.env.NO_COLOR && process.env.TERM !== 'dumb';
  let lastLines = [];
  let recent = [];
  let stopped = false;
  let wake;
  let cursor = null;
  let visible = [];
  let follow = true;
  let offset = 0;
  let detail = 'summary';
  const stop = () => { stopped = true; wake?.(); };
  const key = buf => {
    for (const value of buf.toString().match(/\x1b\[[AB]|./gs) ?? []) {
      if (value === 'q' || value === '\x03') return stop();
      if (value === '\x1b[B' || value === '\x1b[A' || value === '\t') {
        cursor = moveSelection(visible, cursor, value === '\t' ? 'tab' : value === '\x1b[B' ? 1 : -1);
        follow = true;
      }
      if (value === 'j' || value === 'k') {
        offset += value === 'j' ? 1 : -1;
        follow = false;
      }
      const view = { p: 'ports', d: 'docker' }[value];
      if (view) {
        detail = detail === view ? 'summary' : view;
        follow = true;
      }
    }
    wake?.();
  };
  const keyboard = interactive && stdin.isTTY;
  const wasRaw = stdin.isRaw;
  const resize = () => { lastLines = []; wake?.(); };
  if (interactive) stdout.on('resize', resize);
  stdout.on('error', stop);
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    if (keyboard) stdin.setRawMode(true).on('data', key);
    if (interactive) stdout.write('\x1b[?1049h\x1b[?25l');
    while (!stopped) {
      const frame = await read();
      if (stopped) break;
      let output;
      if (json || jsonl) output = JSON.stringify(frame) + '\n';
      else if (once) output = render(frame) + '\n';
      else {
        const ended = frame.runs.filter(r => !r.alive && ['finished', 'aborted', 'interrupted'].includes(r.state));
        if (ended.length) recent = ended;
        else if (frame.runs.length) recent = [];
        visible = frame.runs.length ? frame.runs : recent;
        cursor = moveSelection(visible, cursor);
        const page = screen(frame, {
          width: stdout.columns || 80, height: stdout.rows || 24, cursor, follow, detail, offset,
          color, recent, docker: !options['no-docker'], filtered: !!(root || run),
        });
        offset = page.offset;
        // Paint only changed rows. Clearing the whole screen on every poll flickers over SSH.
        output = page.lines.map((line, i) => line === lastLines[i] ? '' : `\x1b[${i + 1};1H\x1b[2K${line}`).join('');
        lastLines = page.lines;
      }
      const ready = stdout.write(output);
      if (once) break;
      await new Promise(resolve => {
        const done = () => { clearTimeout(timer); stdout.off('drain', done); wake = null; resolve(); };
        const timer = ready ? setTimeout(done, interval) : null;
        if (!ready) stdout.once('drain', done);
        wake = done;
      });
    }
  } finally {
    if (interactive) stdout.off('resize', resize);
    if (keyboard) stdin.off('data', key).setRawMode(wasRaw).pause();
    if (interactive && !stdout.destroyed) stdout.write('\x1b[?25h\x1b[?1049l');
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
  return 0;
}
