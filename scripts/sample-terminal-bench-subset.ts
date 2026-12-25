/**
 * Deterministic Terminal-Bench subset sampler.
 *
 * Usage:
 *   bun run scripts/sample-terminal-bench-subset.ts \
 *     --tasks-dir eval/tasks/tb2/terminal-bench-2 \
 *     --seed suncode-tb2-v1 --count 20 \
 *     --out eval/terminal-bench-2-subset-v1.json
 */

import { createHash } from 'node:crypto';
import { readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ALTERNATE_COUNT = 10;

export function sampleSubset(
  names: string[],
  seed: string,
  count: number,
): { selected: string[]; alternates: string[] } {
  const unique = [...new Set(names)];
  const ranked = unique
    .map((name) => ({ name, key: createHash('sha256').update(`${seed}:${name}`).digest('hex') }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.name.localeCompare(b.name)))
    .map((entry) => entry.name);
  return {
    selected: ranked.slice(0, count),
    alternates: ranked.slice(count, count + ALTERNATE_COUNT),
  };
}

interface CliOptions {
  tasksDir: string;
  seed: string;
  count: number;
  out: string;
}

function parseArgs(argv: string[]): CliOptions {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (!key?.startsWith('--') || value === undefined) {
      throw new Error(`Invalid argument near: ${key ?? '(end)'}`);
    }
    values.set(key.slice(2), value);
  }
  const tasksDir = values.get('tasks-dir');
  const seed = values.get('seed');
  const countRaw = values.get('count');
  const out = values.get('out');
  if (!tasksDir || !seed || !countRaw || !out) {
    throw new Error('Required: --tasks-dir <dir> --seed <seed> --count <n> --out <file>');
  }
  const count = Number.parseInt(countRaw, 10);
  if (!Number.isFinite(count) || count <= 0) {
    throw new Error(`Invalid --count: ${countRaw}`);
  }
  return { tasksDir, seed, count, out };
}

function listTaskDirs(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const names = listTaskDirs(options.tasksDir);
  const { selected, alternates } = sampleSubset(names, options.seed, options.count);
  const manifest = {
    schemaVersion: 'suncode.terminal_bench_subset.v1',
    dataset: 'terminal-bench/terminal-bench-2',
    seed: options.seed,
    count: options.count,
    method: 'sha256(`${seed}:${name}`) ascending; selected = first count; alternates = next 10',
    selected,
    alternates,
    replacements: [] as Array<{ from: string; to: string; reason: string }>,
  };
  writeFileSync(resolve(options.out), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`Sampled ${selected.length} tasks (from ${names.length}) -> ${options.out}`);
}

if (import.meta.main) {
  main();
}
