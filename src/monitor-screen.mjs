import { basename } from 'node:path';

// Only the interactive view uses cursor positioning and colour. Keep external text
// out of escape sequences and measure terminal cells before adding styles.
const safe = value => String(value ?? '—').replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ');
const sgr = /\x1b\[[0-9;]*m/g;
const cells = ch => /\p{Mark}/u.test(ch) ? 0 : /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\uff01-\uff60\u{1f300}-\u{1faff}\u{20000}-\u{3ffff}]/u.test(ch) ? 2 : 1;
const size = line => [...line.replace(sgr, '')].reduce((n, ch) => n + cells(ch), 0);
const pad = (s, n) => s + ' '.repeat(Math.max(0, n - size(s)));
const time = ms => Number.isFinite(ms) ? Math.floor(ms / 60000) + ':' + String(Math.floor(ms / 1000) % 60).padStart(2, '0') : '—';
const ram = n => n == null ? '—' : n >= 1024 ? (n / 1024).toFixed(1) + ' GiB' : Math.round(n) + ' MiB';
const cpu = n => n == null ? '—' : n + '%';
const accents = [81, 177, 215, 114, 147, 210];

function clip(line, width) {
  if (size(line) <= width) return line;
  let out = '';
  let used = 0;
  for (const [token] of line.matchAll(/\x1b\[[0-9;]*m|./gu)) {
    if (token.startsWith('\x1b')) { out += token; continue; }
    used += cells(token);
    if (used >= width) break;
    out += token;
  }
  return out + '…' + (out.includes('\x1b') ? '\x1b[0m' : '');
}

// Keep the cursor attached to a shard even when another run appears or disappears.
export function moveSelection(runs, current, movement = 0) {
  const targets = runs.flatMap(r => r.shards.length
    ? r.shards.map(s => ({ runId: r.runId, index: s.index }))
    : [{ runId: r.runId, index: null }]);
  if (!targets.length) return null;
  let pos = targets.findIndex(t => t.runId === current?.runId && t.index === current.index);
  if (pos < 0) pos = Math.max(0, targets.findIndex(t => t.runId === current?.runId));
  if (movement === 'tab') {
    const next = (runs.findIndex(r => r.runId === targets[pos].runId) + 1) % runs.length;
    return targets.find(t => t.runId === runs[next].runId);
  }
  return targets[(pos + movement + targets.length) % targets.length];
}

export function screen(frame, { width = 80, height = 24, selected = 0, cursor, offset = 0, follow = offset === 0, detail = 'summary',
  color = true, recent = [], docker = true, filtered = false } = {}) {
  const style = code => text => color ? `\x1b[${code}m${text}\x1b[0m` : text;
  const ink = n => style('38;5;' + n);
  const muted = style(2), bold = style(1), accent = ink(81), green = ink(114), amber = ink(215), red = ink(203);
  const w = Math.max(1, width - 2);
  const rule = muted('─'.repeat(w));
  const sides = (left, right) => size(left) + size(right) + 2 <= w ? pad(left, w - size(right)) + right : left;
  const { host, runs, staleLeftovers: stale } = frame;
  const active = runs.filter(r => r.alive);
  const shards = active.reduce((n, r) => n + r.shards.length, 0);
  const leftovers = stale && Object.values(stale).reduce((a, b) => a + b, 0);
  const conflicts = runs.reduce((n, r) => n + r.portConflicts.length, 0);
  const status = !frame.registryReadable ? red('! Registry unavailable') : active.length ? green('● Live') : muted('○ Idle');
  const brand = accent('▰▰') + ' ' + bold('ShardStack') + muted(' / monitor');
  const header = [sides(brand + '   ' + status, muted(frame.timestamp.slice(11, 19) + ' UTC'))];
  const machine = [host.cpuThreads + ' CPU', host.availableRamGiB + ' GiB free', host.cpuTempC == null ? '' : host.cpuTempC + '°C'].filter(Boolean).join('  ');
  const counts = `${active.length} run${active.length === 1 ? '' : 's'}  ${shards} shard${shards === 1 ? '' : 's'}`;
  if (height >= 9) header.push(sides(counts + (conflicts ? red('  ! ' + conflicts + ' conflicts') : ''), muted(machine)), rule);
  const body = [];
  const line = (...parts) => body.push(parts.join(''));
  function wrap(prefix, words) {
    let row = prefix;
    for (const word of words) {
      if (size(row) > size(prefix) && size(row) + size(word) + 3 > w) {
        line(row);
        row = prefix;
      }
      row += (row === prefix ? '' : '   ') + word;
    }
    line(row);
  }
  function state(value) {
    const label = safe(value).replaceAll('_', ' ');
    if (['failed', 'aborted', 'setup_failed', 'interrupted', 'incomplete', 'cancelled'].includes(value)) return red('× ' + label);
    if (['passed', 'done'].includes(value)) return green('✓ ' + label);
    if (['stale', 'cleaning', 'waiting'].includes(value)) return amber('! ' + label);
    if (['finished', 'planned', 'unknown'].includes(value)) return muted('○ ' + label);
    return accent('● ' + label);
  }
  function meter(p, length) {
    if (!p) return muted('—');
    if (p.total > 0) {
      const filled = Math.max(0, Math.min(length, Math.round(length * p.completed / p.total)));
      const paint = p.failed ? red : p.completed === p.total ? green : accent;
      return (length ? paint('━'.repeat(filled)) + muted('─'.repeat(length - filled)) + ' ' : '') + p.completed + '/' + p.total;
    }
    if (p.filesPlanned > 0) {
      const done = p.filesCompleted ?? 0;
      const filled = Math.max(0, Math.min(length, Math.round(length * done / p.filesPlanned)));
      const paint = p.failed ? red : done === p.filesPlanned ? green : accent;
      return (length ? paint('━'.repeat(filled)) + muted('─'.repeat(length - filled)) + ' ' : '') + `${done}/${p.filesPlanned}f ${p.completed}t`;
    }
    return p.completed + ' done';
  }
  const port = v => {
    if (!v) return muted('—');
    const n = safe(v.port);
    if (v.status === 'conflict') return red(n + '!');
    if (v.status === 'bound') return green(n + '✓');
    if (v.status === 'listening') return amber(n + '~');
    return muted(n + (v.status === 'free' ? '·' : '?'));
  };
  if (leftovers) line(amber(`! Leftovers   ${stale.containers} containers   ${stale.networks} networks   ${stale.volumes} volumes`));
  if (!frame.registryReadable) line(red('Cannot read the run registry.'));
  const history = !runs.length && recent.length && frame.registryReadable;
  if (history) line(muted('Last observed  /  waiting for the next run'));
  const visible = history ? recent : runs;
  const focus = moveSelection(visible, cursor ?? { runId: visible[selected]?.runId });
  let focusStart = 0;
  let focusEnd = 0;
  let firstHeader;
  if (!visible.length && frame.registryReadable) {
    const center = s => ' '.repeat(Math.max(0, Math.floor((w - size(s)) / 2))) + s;
    if (height >= 17) {
      for (let i = 0; i < Math.floor((height - 14) / 3); i++) line();
      line(center(accent('  ▟██████▛')));
      line(center(ink(147)(' ▟██████▛ ')));
      line(center(ink(177)('▟██████▛  ')));
      line();
    }
    line(center(bold(filtered ? 'Waiting for a matching run' : 'Waiting for a run')));
    if (height >= 11) line(center(muted('Start in another terminal')));
    line(center(accent('› ') + 'shardstack run'));
  }
  for (const [i, r] of visible.entries()) {
    if (i || height >= 16) line();
    const current = r.runId === focus.runId;
    const runStart = body.length;
    if (current) focusStart = runStart;
    const title = (current ? accent('› ') : '  ') + bold(safe(r.projectName || basename(r.root))) + '  ' + muted(safe(r.runId));
    const phase = state(r.state) + '  ' + time(r.elapsedMs);
    line(sides(clip(title, Math.max(10, w - size(phase) - 2)), phase));
    const meta = muted(safe(r.provider) + ' / ' + safe(r.runner) + '   PID ' + safe(r.pid));
    const progress = r.shards.map(s => s.progress);
    if (progress.length && progress.every(p => p?.total > 0)) {
      const completed = progress.reduce((n, p) => n + p.completed, 0);
      const total = progress.reduce((n, p) => n + p.total, 0);
      const failed = progress.some(p => p.failed);
      line(sides(meta, meter({ completed, total, failed }, 14) + ' tests'));
    } else if (progress.length && progress.some(p => p?.filesPlanned > 0)) {
      const filesCompleted = progress.reduce((n, p) => n + (p?.filesCompleted ?? 0), 0);
      const filesPlanned = progress.reduce((n, p) => n + (p?.filesPlanned ?? 0), 0);
      const observedTests = progress.reduce((n, p) => n + (p?.completed ?? 0), 0);
      const failed = progress.some(p => p?.failed);
      const filled = filesPlanned > 0 ? Math.max(0, Math.min(14, Math.round(14 * filesCompleted / filesPlanned))) : 0;
      const paint = failed ? red : filesCompleted === filesPlanned ? green : accent;
      line(sides(meta, paint('━'.repeat(filled)) + muted('─'.repeat(14 - filled)) + ` ${filesCompleted}/${filesPlanned} files (${observedTests} tests)`));
    } else line(meta);
    if (r.scheduler?.state === 'waiting' && r.scheduler.reason) {
      wrap('  ', [amber('⏳ ' + safe(r.scheduler.mode) + ': ' + safe(r.scheduler.reason))]);
    } else if (r.scheduler?.allocation) {
      const a = r.scheduler.allocation;
      wrap('  ', [muted(`scheduler ${safe(r.scheduler.mode)}: ${a.shards} shards · ${a.cpuThreads} CPU · ${a.ramGiB} GiB · ${a.networks} nets`)]);
    }
    for (const c of r.portConflicts) wrap('  ', [red('! #' + c.index + ' ' + safe(c.name ?? 'port') + ' ' + safe(c.port ?? '')), red(safe(c.reason))]);
    const wide = w >= 94;
    const compact = w < 75;
    const bar = wide ? 10 : 0;
    function row(id, phase, tests, elapsed, load, memory, app, db) {
      return pad(id, 6) + pad(phase, 20) + pad(tests, wide ? 21 : 10) + pad(elapsed, wide ? 15 : 7)
        + pad(load, 8) + pad(memory, 10) + pad(app, 8) + db;
    }
    if (!compact && r.shards.length) line(muted(row('  #', 'State', 'Tests', wide ? 'Time / Est.' : 'Time', 'CPU', 'RAM', 'App', 'DB')));
    if (current) focusEnd = body.length;
    for (const s of r.shards) {
      const chosen = current && s.index === focus.index;
      if (chosen) {
        focusStart = body.length;
        if (s === r.shards[0]) firstHeader = runStart;
      }
      const { resources: res, cleanup: c, progress: p } = s;
      const tint = ink(accents[(s.index - 1) % accents.length]);
      const rail = tint('│') + '  ';
      const id = chosen ? style('1;7')('› ' + s.index + ' ') : tint('▌ ' + s.index);
      const load = cpu(res.totalCpuPct ?? res.hostCpuPct);
      const memory = ram(res.totalRamMiB ?? res.hostRamMiB);
      const elapsed = time(s.testElapsedMs != null ? s.testElapsedMs : s.elapsedMs);
      const est = s.testElapsedMs != null ? ' / ' + time(s.plannedMs) : ' / ~' + time(s.plannedMs);
      const app = port(s.ports.app), db = port(s.ports.db);
      if (compact) {
        line(sides(id + '  ' + state(s.state), elapsed));
        wrap(rail, [meter(p, w >= 50 ? 6 : 0), load, memory, 'app ' + app, 'db ' + db]);
      } else {
        line(row(id, state(s.state), meter(p, bar), elapsed + (wide ? muted(est) : ''), load, memory, app, db));
      }
      const notes = Object.entries(s.pids).map(([role, pid]) => muted(safe(role) + ' ' + safe(pid)));
      if (s.workerId) notes.unshift(muted(safe(s.workerId) + (s.slotIndex && s.slotIndex !== s.index ? ':' + s.slotIndex : '')));
      if (p?.failed) notes.push(red(p.failed + ' failed'));
      if (p?.skipped) notes.push(amber(p.skipped + ' skipped'));
      if (p?.todo) notes.push(amber(p.todo + ' todo'));
      if (p?.flaky) notes.push(amber(p.flaky + ' flaky'));
      if (c.state !== 'idle') notes.push('cleanup ' + state(c.state));
      if (Object.keys(s.pids).length) {
        const pidIdx = s.workerId ? 1 : 0;
        notes[pidIdx] = muted('PID ') + notes[pidIdx];
      }
      if (notes.length) wrap(rail, notes);
      if (detail === 'ports') wrap(rail, Object.entries(s.ports).map(([name, v]) =>
        safe(name) + ' ' + port(v) + (v.listener ? muted(' pid ' + safe(v.listener)) : '')));
      if (detail === 'docker') wrap(rail, [muted('Docker'), cpu(res.dockerCpuPct), ram(res.dockerRamMiB),
        (c.containers ?? '?') + ' containers', (c.networks ?? '?') + ' networks', (c.volumes ?? '?') + ' volumes',
        ...(s.tracking ? [`tracked ${s.tracking.matched ?? '?'}/${s.tracking.registered} (${s.tracking.coverage})`] : []),
        c.remainingProcesses + ' host processes']);
      if (chosen) focusEnd = body.length;
    }
  }
  const footer = [];
  const key = (k, label, on) => (on ? accent('[' + k + ']') : bold(k)) + muted(' ' + label);
  if (height >= 10) {
    const hostOnly = runs.some(r => r.shards.some(s => s.resources.totalCpuPct == null && s.resources.hostCpuPct != null));
    const info = detail === 'ports' ? '✓ owned   ~ listening   · free   ! conflict   ? unknown'
      : !docker ? 'Docker off  /  host metrics only' : !stale ? 'Docker pending or unavailable'
      : `Docker  /  ${leftovers} leftover${leftovers === 1 ? '' : 's'}` + (hostOnly ? '  /  partial host metrics' : '');
    footer.push(rule, muted(info));
  }
  const shortKeys = w < 38 ? 'q quit  ↑↓ shard  Tab run' : 'q quit  ↑↓ shard  Tab run  p/d info';
  footer.push(w < 68 ? shortKeys + (w >= 47 ? '  j/k scroll' : '') :
    [key('↑↓', 'shard'), key('Tab', 'run'), key('j/k', 'scroll'), key('p', 'ports', detail === 'ports'), key('d', 'Docker', detail === 'docker'), key('r', 'refresh'), key('q', 'quit')].join('  '));
  const room = Math.max(1, height - header.length - footer.length);
  // Scroll the smallest distance needed to reveal the selected row and its details.
  // Manual j/k scrolling stays independent until the next selection.
  if (follow && focus) {
    const start = firstHeader != null && focusEnd - firstHeader <= room ? firstHeader : focusStart;
    offset = Math.min(start, Math.max(offset, focusEnd - room));
  }
  offset = Math.max(0, Math.min(offset, body.length - room));
  if (footer.length > 1) {
    const range = body.length > room ? accent(`${offset + 1}–${offset + room}/${body.length}`) : '';
    const selection = focus ? accent('› ' + safe(focus.runId) + (focus.index ? ' / #' + focus.index : '')) : '';
    const info = footer[1];
    footer[1] = sides(selection, size(selection) + size(info) + 2 <= w ? info : range);
    if (range && size(selection) + size(info) + size(range) + 4 <= w) footer[1] = sides(selection + '  ' + info, range);
  }
  const page = body.slice(offset, offset + room);
  while (page.length < room) page.push('');
  return { offset, lines: [...header, ...page, ...footer].slice(0, height).map(s => (width > 2 ? ' ' : '') + clip(s, w)) };
}
