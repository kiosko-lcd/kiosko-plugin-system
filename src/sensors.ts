/**
 * Readers of the machine's vitals, straight from `/proc`, `/sys` and `os`.
 * Nothing here throws: on a system that isn't Linux (or in a trimmed
 * container) whatever can't be read is left undefined and the cards simply
 * don't paint it. CPU usage falls back to `os.cpus()` times on macOS and
 * Windows; memory comes from `vm_stat` on macOS; temperatures are Linux only.
 */
import { execFile } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { readFile, statfs } from 'node:fs/promises';
import { cpus, freemem, platform, totalmem } from 'node:os';

/** Cumulative CPU counters per core. */
export interface CpuSample {
  /** Total ticks per core. */
  total: number[];
  /** Idle ticks (idle + iowait) per core. */
  idle: number[];
}

/** Per-core counters of `/proc/stat` (the `cpuN` lines). */
export function parseProcStat(text: string): CpuSample | null {
  const total: number[] = [];
  const idle: number[] = [];
  for (const line of text.split('\n')) {
    if (!/^cpu\d+ /.test(line)) continue;
    const n = line.trim().split(/\s+/).slice(1).map(Number);
    // Fields: user nice system idle iowait irq softirq steal ...
    total.push(n.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0));
    idle.push((n[3] ?? 0) + (n[4] ?? 0));
  }
  return total.length ? { total, idle } : null;
}

/** The same counters from `os.cpus()` (macOS, Windows). */
export function sampleFromCpus(list: { times: { user: number; nice: number; sys: number; idle: number; irq: number } }[]): CpuSample | null {
  if (!list.length) return null;
  return {
    total: list.map(({ times: t }) => t.user + t.nice + t.sys + t.idle + t.irq),
    idle: list.map(({ times: t }) => t.idle),
  };
}

/** Usage per core between two samples, 0..1; null if they don't match. */
export function coreUsage(prev: CpuSample, next: CpuSample): number[] | null {
  if (prev.total.length !== next.total.length) return null;
  return next.total.map((tot, i) => {
    const dTotal = tot - prev.total[i]!;
    const dIdle = next.idle[i]! - prev.idle[i]!;
    // No time elapsed, no rate.
    return dTotal > 0 ? Math.min(1, Math.max(0, 1 - dIdle / dTotal)) : 0;
  });
}

/**
 * A CPU sample. On Linux from /proc/stat and not `os.cpus()`, which reads
 * every core's frequency from /sys, waking sleeping cores and blocking for
 * ~250 ms.
 */
export async function readCpuSample(): Promise<CpuSample | null> {
  if (platform() === 'linux') {
    try {
      return parseProcStat(await readFile('/proc/stat', 'utf8'));
    } catch {
      // Fall through to os.cpus().
    }
  }
  try {
    return sampleFromCpus(cpus());
  } catch {
    return null;
  }
}

function readNum(path: string): number | null {
  try {
    const n = Number(readFileSync(path, 'utf8').trim());
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

const CPU_HWMON = ['coretemp', 'k10temp', 'zenpower', 'cpu_thermal', 'cpu-thermal', 'soc_thermal'];

export interface Temps {
  /** CPU package degrees and its critical point if the sensor gives one. */
  cpu: { temp: number; crit: number | null } | null;
  /** The hottest NVMe drive. */
  nvme: number | null;
}

/** Temperatures from /sys/class/hwmon: the CPU (coretemp, k10temp…) and the hottest NVMe. */
export function readHwmon(root = '/sys/class/hwmon'): Temps {
  let cpu: Temps['cpu'] = null;
  let nvme: number | null = null;
  let names: string[] = [];
  try {
    names = readdirSync(root);
  } catch {
    return { cpu, nvme };
  }
  for (const h of names) {
    let name = '';
    try {
      name = readFileSync(`${root}/${h}/name`, 'utf8').trim();
    } catch {
      continue;
    }
    const t = readNum(`${root}/${h}/temp1_input`);
    if (t === null) continue;
    if (!cpu && CPU_HWMON.includes(name)) {
      const crit = readNum(`${root}/${h}/temp1_crit`);
      cpu = { temp: t / 1000, crit: crit ? crit / 1000 : null };
    } else if (name === 'nvme') nvme = Math.max(nvme ?? -Infinity, t / 1000);
  }
  return { cpu, nvme };
}

/** CPU package temperature from the thermal zones; `x86_pkg_temp` is the real one. */
export function readThermalZone(root = '/sys/class/thermal'): number | undefined {
  const preferred = ['x86_pkg_temp', 'coretemp', 'cpu-thermal', 'cpu_thermal', 'soc-thermal'];
  let fallback: number | undefined;
  let zones: string[];
  try {
    zones = readdirSync(root).filter((z) => z.startsWith('thermal_zone'));
  } catch {
    return undefined;
  }
  for (const zone of zones) {
    let type: string;
    try {
      type = readFileSync(`${root}/${zone}/type`, 'utf8').trim();
    } catch {
      continue;
    }
    const milli = readNum(`${root}/${zone}/temp`);
    if (milli === null) continue;
    if (preferred.includes(type)) return milli / 1000;
    // `acpitz` is usually the case, not the die: only if nothing better.
    fallback ??= milli / 1000;
  }
  return fallback;
}

/** CPU temperature in °C: hwmon first, then thermal zones. Linux only. */
export function readCpuTemp(hwmonRoot?: string, thermalRoot?: string): number | undefined {
  return readHwmon(hwmonRoot).cpu?.temp ?? readThermalZone(thermalRoot);
}

/** MemAvailable of /proc/meminfo, in bytes. */
export function memAvailable(meminfo: string): number | null {
  const m = /^MemAvailable:\s+(\d+) kB/m.exec(meminfo);
  return m ? Number(m[1]) * 1024 : null;
}

/** The page counts of `vm_stat` (macOS), by its labels lower-cased ("pages free", "file-backed pages"…), and its page size. */
export function parseVmStat(text: string): { pageSize: number; pages: Record<string, number> } | null {
  const size = /page size of (\d+) bytes/.exec(text);
  if (!size) return null;
  const pages: Record<string, number> = {};
  for (const line of text.split('\n')) {
    const m = /^"?([^":]+)"?:\s+(\d+)\.?\s*$/.exec(line.trim());
    if (m) pages[m[1]!.trim().toLowerCase()] = Number(m[2]);
  }
  return { pageSize: Number(size[1]), pages };
}

/**
 * Available memory on macOS from `vm_stat`, in bytes: what Activity Monitor
 * leaves out of "Memory Used". Used is App Memory + Wired + Compressed, i.e.
 *
 *   used      = (active + inactive + speculative − file-backed − purgeable) + wired + occupied by compressor
 *   available = total − used
 *
 * (active + inactive + speculative is every page in the queues, file-backed and
 * anonymous; leaving out the file-backed ones and the purgeable leaves App
 * Memory.) So file caches, inactive or not, count as available, like
 * MemAvailable on Linux. `os.freemem()` counts only completely free pages, a
 * few percent on a Mac that has been on a while. Without the file-backed
 * count (older macOS) the free, inactive, speculative and purgeable pages are
 * available. `total` is hw.memsize (`os.totalmem()`).
 */
export function vmStatAvailable(text: string, total: number): number | null {
  const v = parseVmStat(text);
  if (!v) return null;
  const p = (k: string) => v.pages[k] ?? 0;
  const bytes = (n: number) => n * v.pageSize;
  if ('file-backed pages' in v.pages && 'pages active' in v.pages) {
    const app = Math.max(0, p('pages active') + p('pages inactive') + p('pages speculative') - p('file-backed pages') - p('pages purgeable'));
    const used = bytes(app + p('pages wired down') + p('pages occupied by compressor'));
    return Math.min(total, Math.max(0, total - used));
  }
  if (!('pages free' in v.pages)) return null;
  return Math.min(total, bytes(p('pages free') + p('pages inactive') + p('pages speculative') + p('pages purgeable')));
}

/** Runs `vm_stat` and gives its output (tests pass a fake). */
export type VmStat = () => Promise<string>;
const vmStat: VmStat = () =>
  new Promise((resolve, reject) => {
    execFile('vm_stat', { timeout: 5000 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });

/**
 * The last `vm_stat` answer, reused for VM_STAT_REUSE_MS: both sources (the
 * vitals every 5 s, the health card every 30 s) read memory, and neither poll
 * should start a second `vm_stat` for the same moment. Calls while one runs share it.
 */
export const VM_STAT_REUSE_MS = 4000;
let vmStatLast: { at: number; out: Promise<string | null> } | null = null;

/** Forgets the last `vm_stat` answer (tests). */
export function resetVmStat(): void {
  vmStatLast = null;
}

async function darwinAvailable(total: number, run: VmStat, now: number): Promise<number | null> {
  if (!vmStatLast || now - vmStatLast.at >= VM_STAT_REUSE_MS || now < vmStatLast.at) {
    vmStatLast = { at: now, out: run().catch(() => null) };
  }
  const out = await vmStatLast.out;
  return out === null ? null : vmStatAvailable(out, total);
}

/**
 * Used and total memory. "Used" leaves out caches: MemAvailable on Linux,
 * `vm_stat` on macOS (see vmStatAvailable); `os.freemem()` elsewhere.
 */
export async function readMemory(o: { os?: NodeJS.Platform; vmStat?: VmStat; now?: number; total?: number } = {}): Promise<{ used: number; total: number }> {
  const total = o.total ?? totalmem();
  const os = o.os ?? platform();
  let avail: number | null = null;
  if (os === 'linux') {
    try {
      avail = memAvailable(await readFile('/proc/meminfo', 'utf8'));
    } catch {
      // Use os.freemem().
    }
  } else if (os === 'darwin') {
    avail = await darwinAvailable(total, o.vmStat ?? vmStat, o.now ?? Date.now());
  }
  return { used: total - (avail ?? freemem()), total };
}

/** Size and free space of the filesystem holding `path`, in bytes. */
export async function readDisk(path: string): Promise<{ used: number; total: number; free: number } | undefined> {
  try {
    const s = await statfs(path);
    const total = Number(s.blocks) * Number(s.bsize);
    // `bavail` is what a normal user can still use; `bfree` counts root's reserve.
    const free = Number(s.bavail) * Number(s.bsize);
    if (!Number.isFinite(total) || total <= 0) return undefined;
    return { used: total - free, total, free };
  } catch {
    return undefined;
  }
}

/** The root of the system disk: `/`, or `C:\` on Windows. */
export const SYSTEM_ROOT = platform() === 'win32' ? 'C:\\' : '/';

/** "11 GB", "850 MB", "1.2 TB" ("1,2 TB" where the language writes a decimal comma). */
export function bytes(n: number, locale = 'en'): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) {
    n /= 1000;
    i++;
  }
  const digits = n < 10 && i > 0 ? 1 : 0;
  let v: string;
  try {
    v = new Intl.NumberFormat(locale.replace(/_/g, '-'), { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false }).format(digits ? n : Math.round(n));
  } catch {
    v = digits ? n.toFixed(1) : String(Math.round(n));
  }
  return `${v} ${units[i]}`;
}
