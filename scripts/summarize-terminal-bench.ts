/**
 * Summarize Harbor Terminal-Bench job directories into a scorecard.
 *
 * Trial-level result.json lives at <jobDir>/<trial dir>/result.json and has
 * `task_name`. The job-level aggregate at <jobDir>/result.json has no
 * `task_name` and is skipped.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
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
  const infraError = raw.exception_info != null || reward === null;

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
