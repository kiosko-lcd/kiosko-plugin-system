import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { totalmem } from 'node:os';
import { parseVmStat, readMemory, resetVmStat, vmStatAvailable, VM_STAT_REUSE_MS } from './sensors.ts';

// `vm_stat` on an Apple Silicon Mac with 16 GB (macOS 26.5), where `memory_pressure`
// said "System-wide memory free percentage: 82%" and os.freemem() ~1.4% free.
const fixture = readFileSync(new URL('./fixtures/vm_stat-macos26-m.txt', import.meta.url), 'utf8');
const TOTAL = 17179869184; // hw.memsize
const PAGE = 16384;

test('vm_stat: the page size comes from its header, every count by its label', () => {
  const v = parseVmStat(fixture)!;
  assert.equal(v.pageSize, PAGE);
  assert.equal(v.pages['pages free'], 14714);
  assert.equal(v.pages['file-backed pages'], 475412);
  assert.equal(v.pages['pages occupied by compressor'], 77184);
  assert.equal(v.pages['translation faults'], 20443204, 'quoted labels too');
  assert.equal(parseVmStat('Pages free: 3.\n'), null, 'no header, no page size: not guessed');
});

test('vm_stat: used is App Memory + Wired + Compressed, as Activity Monitor shows it', () => {
  // App = active 409593 + inactive 408705 + speculative 1813 − file-backed 475412 − purgeable 6974 = 337725
  // used = 337725 + wired 101826 + compressor 77184 = 516735 pages
  const used = TOTAL - vmStatAvailable(fixture, TOTAL)!;
  assert.equal(used, 516735 * PAGE);
  const pct = Math.round((used / TOTAL) * 100);
  assert.equal(pct, 49, 'about half, not the 95 % os.freemem() gave');
});

test('vm_stat: the page size is read, not assumed (4 KiB on Intel Macs)', () => {
  const intel = fixture.replace('page size of 16384 bytes', 'page size of 4096 bytes');
  assert.equal(TOTAL - vmStatAvailable(intel, TOTAL)!, 516735 * 4096);
});

test('vm_stat without file-backed counts (older macOS): free + inactive + speculative + purgeable', () => {
  const old = fixture.split('\n').filter((l) => !/File-backed|Anonymous/.test(l)).join('\n');
  assert.equal(vmStatAvailable(old, TOTAL), (14714 + 408705 + 1813 + 6974) * PAGE);
  assert.equal(vmStatAvailable('garbage', TOTAL), null);
});

test('readMemory on darwin uses vm_stat, at most once per VM_STAT_REUSE_MS, and falls back to os.freemem()', async () => {
  resetVmStat();
  let runs = 0;
  const vmStat = async () => (runs++, fixture);
  const a = await readMemory({ os: 'darwin', vmStat, now: 1_000_000, total: TOTAL });
  assert.deepEqual(a, { used: 516735 * PAGE, total: TOTAL });
  // The other source in the same moment, and two at once, share that run.
  await Promise.all([readMemory({ os: 'darwin', vmStat, now: 1_000_000 + VM_STAT_REUSE_MS - 1, total: TOTAL }), readMemory({ os: 'darwin', vmStat, now: 1_000_100, total: TOTAL })]);
  assert.equal(runs, 1);
  await readMemory({ os: 'darwin', vmStat, now: 1_000_000 + VM_STAT_REUSE_MS, total: TOTAL });
  assert.equal(runs, 2, 'the next poll reads it again');
  resetVmStat();
  const failed = await readMemory({ os: 'darwin', vmStat: async () => Promise.reject(new Error('ENOENT')), now: 5 });
  assert.equal(failed.total, totalmem());
  assert.ok(failed.used >= 0 && failed.used <= failed.total, 'os.freemem() instead, no throw');
  resetVmStat();
});
