import {readFileSync, readdirSync} from 'node:fs';
import {execFileSync} from 'node:child_process';

function procSnapshot() {
  const processes = new Map();
  for (const name of readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
    try {
      const stat = readFileSync('/proc/' + name + '/stat', 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
      processes.set(Number(name), {parent: Number(fields[1]), start: fields[19],
        ticks: Number(fields[11]) + Number(fields[12]), pages: Number(fields[21])});
    } catch (error) {
      if (!['ENOENT', 'ESRCH', 'EACCES'].includes(error.code)) throw error;
    }
  }
  const children = new Set([process.pid]);
  while (true) {
    const size = children.size;
    for (const [pid, stats] of processes) if (children.has(stats.parent)) children.add(pid);
    if (size === children.size) break;
  }
  return [...children].flatMap((pid) => {
    const stats = processes.get(pid);
    return stats ? [[pid + ':' + stats.start, stats]] : [];
  });
}

const getconf = (name) => Number(execFileSync('getconf', [name], {encoding: 'utf8'}).trim());

export function sampler() {
  if (process.platform !== 'linux') {
    return {read() {}, finish: () => ({cpuMs: null, rssPeakMiB: null, supported: false})};
  }
  const tickMs = 1000 / getconf('CLK_TCK');
  const pageSize = getconf('PAGESIZE');
  const last = new Map();
  let ticks = 0;
  let rssPeakMiB = 0;

  function read() {
    let rss = 0;
    for (const [id, stats] of procSnapshot()) {
      // Samples exclude work by children that exited before ever being seen.
      ticks += stats.ticks - (last.get(id) ?? stats.ticks);
      last.set(id, stats.ticks);
      rss += stats.pages * pageSize;
    }
    rssPeakMiB = Math.max(rssPeakMiB, rss / 2 ** 20);
    return rssPeakMiB;
  }

  read();
  return {read, finish: () => {
    read();
    return {cpuMs: ticks * tickMs, rssPeakMiB, supported: true};
  }};
}
