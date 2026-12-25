/**
 * Summarize Harbor Terminal-Bench job directories into a scorecard.
 *
 * Trial-level result.json lives at <jobDir>/<trial dir>/result.json and has
 * `task_name`. The job-level aggregate at <jobDir>/result.json has no
 * `task_name` and is skipped.
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface TrialRecord {
  taskName: string;
  trialName: string;
  reward: number | null;
  infraError: boolean;
  inputTokens: number;
  cacheTokens: number;
  outputTokens: number;
  costUsd: number | null;
  durationMs: number | null;
}

export interface TaskResult {
  passed: number;
  valid: number;
}

export interface JobSummary {
  label: string;
  jobDir: string;
  trials: TrialRecord[];
  validTrials: number;
  passedTrials: number;
  passRate: number | null;
  infraFailures: number;
  perTask: Record<string, TaskResult>;
  totalInputTokens: number;
  totalCacheTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number | null;
  durationP50Ms: number | null;
  durationP90Ms: number | null;
}

interface RawTrialResult {
  task_name?: unknown;
  trial_name?: unknown;
  started_at?: unknown;
  finished_at?: unknown;
  exception_info?: unknown;
  agent_result?: unknown;
  verifier_result?: unknown;
}

function findTrialResultFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      findTrialResultFiles(full, out);
    } else if (entry.isFile() && entry.name === 'result.json') {
      out.push(full);
    }
  }
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function parseTrial(file: string): TrialRecord | null {
  let raw: RawTrialResult;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8')) as RawTrialResult;
  } catch {
    return null;
  }
  if (typeof raw.task_name !== 'string' || raw.task_name.length === 0) {
    return null;
  }

  const verifier = raw.verifier_result as { rewards?: { reward?: unknown } } | null | undefined;
  const reward = asNumber(verifier?.rewards?.reward) ?? null;
  // A trial counts as an infra failure only when the verifier produced no
  // reward (reward is null). Some agents (e.g. Harbor's built-in opencode)
  // exit non-zero or time out while the verifier still grades the attempt
  // (reward 0 or 1); those are real graded outcomes, not infra failures.
  const infraError = reward === null;

  const agent = raw.agent_result as
    | { n_input_tokens?: unknown; n_cache_tokens?: unknown; n_output_tokens?: unknown; cost_usd?: unknown }
    | null
    | undefined;
  const cost = asNumber(agent?.cost_usd);

  let durationMs: number | null = null;
  if (typeof raw.started_at === 'string' && typeof raw.finished_at === 'string') {
    const started = Date.parse(raw.started_at);
    const finished = Date.parse(raw.finished_at);
    if (Number.isFinite(started) && Number.isFinite(finished) && finished >= started) {
      durationMs = finished - started;
    }
  }

  return {
    taskName: raw.task_name,
    trialName: typeof raw.trial_name === 'string' ? raw.trial_name : '',
    reward,
    infraError,
    inputTokens: asNumber(agent?.n_input_tokens) ?? 0,
    cacheTokens: asNumber(agent?.n_cache_tokens) ?? 0,
    outputTokens: asNumber(agent?.n_output_tokens) ?? 0,
    costUsd: cost !== null && cost > 0 ? cost : null,
    durationMs,
  };
}

export function collectTrials(jobDir: string): TrialRecord[] {
  if (!existsSync(jobDir)) {
    return [];
  }
  const files: string[] = [];
  findTrialResultFiles(jobDir, files);
  const records: TrialRecord[] = [];
  for (const file of files) {
    const record = parseTrial(file);
    if (record) {
      records.push(record);
    }
  }
  return records;
}

function nearestRank(sorted: number[], percentile: number): number | null {
  if (sorted.length === 0) {
    return null;
  }
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(percentile * sorted.length) - 1));
  return sorted[index] ?? null;
}

export function summarizeJob(label: string, jobDir: string): JobSummary {
  const trials = collectTrials(jobDir);
  const valid = trials.filter((trial) => !trial.infraError);
  const passed = valid.filter((trial) => (trial.reward ?? 0) >= 1);

  const perTask: Record<string, TaskResult> = {};
  for (const trial of trials) {
    const bucket = perTask[trial.taskName] ?? { passed: 0, valid: 0 };
    if (!trial.infraError) {
      bucket.valid += 1;
      if ((trial.reward ?? 0) >= 1) {
        bucket.passed += 1;
      }
    }
    perTask[trial.taskName] = bucket;
  }

  const durations = trials
    .map((trial) => trial.durationMs)
    .filter((value): value is number => value !== null)
    .sort((a, b) => a - b);

  const costs = trials.map((trial) => trial.costUsd);
  const totalCostUsd = costs.length > 0 && costs.every((cost) => cost !== null)
    ? costs.reduce((sum, cost) => sum + (cost ?? 0), 0)
    : null;

  return {
    label,
    jobDir,
    trials,
    validTrials: valid.length,
    passedTrials: passed.length,
    passRate: valid.length === 0 ? null : passed.length / valid.length,
    infraFailures: trials.length - valid.length,
    perTask,
    totalInputTokens: trials.reduce((sum, trial) => sum + trial.inputTokens, 0),
    totalCacheTokens: trials.reduce((sum, trial) => sum + trial.cacheTokens, 0),
    totalOutputTokens: trials.reduce((sum, trial) => sum + trial.outputTokens, 0),
    totalCostUsd,
    durationP50Ms: nearestRank(durations, 0.5),
    durationP90Ms: nearestRank(durations, 0.9),
  };
}

function formatPassRate(rate: number | null): string {
  return rate === null ? 'n/a' : `${(rate * 100).toFixed(1)}%`;
}

function formatDuration(ms: number | null): string {
  return ms === null ? 'n/a' : `${(ms / 1000).toFixed(1)}s`;
}

function formatCost(cost: number | null): string {
  return cost === null ? 'n/a' : cost.toFixed(4);
}

export function renderScorecardMarkdown(summaries: JobSummary[]): string {
  const lines: string[] = ['# SunCode Terminal-Bench Scorecard', ''];
  lines.push(
    '| Arm | Valid trials | Passed | Pass rate | Infra failures | Input tokens | Cache tokens | Output tokens | Cost (USD) | p50 duration | p90 duration |',
  );
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const summary of summaries) {
    lines.push(
      `| ${summary.label} | ${summary.validTrials} | ${summary.passedTrials} | ${formatPassRate(summary.passRate)} | ${summary.infraFailures} | ${summary.totalInputTokens} | ${summary.totalCacheTokens} | ${summary.totalOutputTokens} | ${formatCost(summary.totalCostUsd)} | ${formatDuration(summary.durationP50Ms)} | ${formatDuration(summary.durationP90Ms)} |`,
    );
  }
  for (const summary of summaries) {
    lines.push('', `## ${summary.label}`, '', '| Task | Passed/Valid |', '| --- | ---: |');
    for (const task of Object.keys(summary.perTask).sort()) {
      const bucket = summary.perTask[task];
      lines.push(`| ${task} | ${bucket ? `${bucket.passed}/${bucket.valid}` : '0/0'} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}

interface CliOptions {
  jobs: Array<{ label: string; dir: string }>;
  outJson: string;
  outMd: string;
}

function parseCliArgs(argv: string[]): CliOptions {
  const jobs: Array<{ label: string; dir: string }> = [];
  let outJson: string | undefined;
  let outMd: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--job') {
      const value = argv[++i];
      const sep = value?.indexOf('=') ?? -1;
      if (!value || sep <= 0 || sep === value.length - 1) {
        throw new Error(`Invalid --job (expected label=dir): ${value ?? '(missing)'}`);
      }
      jobs.push({ label: value.slice(0, sep), dir: value.slice(sep + 1) });
    } else if (arg === '--out-json') {
      outJson = argv[++i];
    } else if (arg === '--out-md') {
      outMd = argv[++i];
    } else {
      throw new Error(`Unknown argument: ${arg ?? '(end)'}`);
    }
  }
  if (jobs.length === 0 || !outJson || !outMd) {
    throw new Error('Required: --job <label>=<jobDir> [--job ...] --out-json <file> --out-md <file>');
  }
  return { jobs, outJson, outMd };
}

function runCli(): void {
  const options = parseCliArgs(process.argv.slice(2));
  const summaries = options.jobs.map(({ label, dir }) => summarizeJob(label, dir));
  const payload = {
    schemaVersion: 'suncode.terminal_bench_scorecard.v1',
    generatedAt: new Date().toISOString(),
    jobs: summaries,
  };
  writeFileSync(options.outJson, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  writeFileSync(options.outMd, renderScorecardMarkdown(summaries), 'utf8');
  console.log(`Wrote ${options.outJson} and ${options.outMd}`);
}

if (import.meta.main) {
  runCli();
}
