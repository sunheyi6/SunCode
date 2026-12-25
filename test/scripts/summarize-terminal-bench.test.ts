import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { collectTrials, renderScorecardMarkdown, summarizeJob } from '../../scripts/summarize-terminal-bench';

const tempDirs: string[] = [];

function makeJob(trials: Array<{ dir: string; body: unknown }>): string {
  const root = mkdtempSync(join(tmpdir(), 'suncode-eval-test-'));
  tempDirs.push(root);
  writeFileSync(join(root, 'result.json'), JSON.stringify({ id: 'job-root', stats: {} }));
  for (const { dir, body } of trials) {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, 'result.json'), JSON.stringify(body));
  }
  return root;
}

function trialBody(overrides: {
  taskName: string;
  reward?: number | null;
  startedAt?: string;
  finishedAt?: string;
  input?: number;
  cache?: number;
  output?: number;
  cost?: number | null;
  exception?: unknown;
  omitVerifier?: boolean;
}): unknown {
  const body: Record<string, unknown> = {
    task_name: overrides.taskName,
    trial_name: `${overrides.taskName}__x`,
    started_at: overrides.startedAt ?? '2026-12-24T00:00:00Z',
    finished_at: overrides.finishedAt ?? '2026-12-24T00:00:10Z',
    agent_result: {
      n_input_tokens: overrides.input ?? 0,
      n_cache_tokens: overrides.cache ?? 0,
      n_output_tokens: overrides.output ?? 0,
      cost_usd: overrides.cost === undefined ? 0 : overrides.cost,
    },
    exception_info: overrides.exception ?? null,
  };
  if (!overrides.omitVerifier) {
    body.verifier_result = overrides.reward === null ? null : { rewards: { reward: overrides.reward ?? 0 } };
  }
  return body;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('collectTrials', () => {
  it('skips the job-level aggregate result and maps trial fields', () => {
    const dir = makeJob([
      {
        dir: 't1',
        body: trialBody({ taskName: 't1', reward: 1, input: 100, cache: 20, output: 7, cost: 0 }),
      },
    ]);
    const trials = collectTrials(dir);
    expect(trials).toHaveLength(1);
    expect(trials[0]).toMatchObject({
      taskName: 't1',
      trialName: 't1__x',
      reward: 1,
      infraError: false,
      inputTokens: 100,
      cacheTokens: 20,
      outputTokens: 7,
      costUsd: null,
      durationMs: 10000,
    });
  });

  it('treats a trial missing verifier output as an infra error', () => {
    const dir = makeJob([{ dir: 't1', body: trialBody({ taskName: 't1', omitVerifier: true }) }]);
    const [trial] = collectTrials(dir);
    expect(trial.infraError).toBe(true);
    expect(trial.reward).toBeNull();
  });
});

describe('summarizeJob', () => {
  it('excludes infra failures from pass rate and separates token/duration totals', () => {
    const dir = makeJob([
      { dir: 't1', body: trialBody({ taskName: 't1', reward: 1, input: 100, finishedAt: '2026-12-24T00:00:10Z' }) },
      { dir: 't2', body: trialBody({ taskName: 't2', reward: 0, input: 200, finishedAt: '2026-12-24T00:00:30Z' }) },
      {
        dir: 't3',
        body: trialBody({
          taskName: 't3',
          omitVerifier: true,
          exception: { exception_type: 'RuntimeError' },
          input: 0,
        }),
      },
    ]);
    const s = summarizeJob('suncode', dir);
    expect(s.trials).toHaveLength(3);
    expect(s.validTrials).toBe(2);
    expect(s.passedTrials).toBe(1);
    expect(s.passRate).toBe(0.5);
    expect(s.infraFailures).toBe(1);
    expect(s.perTask.t1).toEqual({ passed: 1, valid: 1 });
    expect(s.perTask.t2).toEqual({ passed: 0, valid: 1 });

    // A graded trial with an agent-side exception but a real reward is not infra.
    const dir2 = makeJob([
      {
        dir: 't1',
        body: trialBody({
          taskName: 't1',
          reward: 1,
          exception: { exception_type: 'NonZeroAgentExitCodeError' },
        }),
      },
    ]);
    const s2 = summarizeJob('baseline', dir2);
    expect(s2.infraFailures).toBe(0);
    expect(s2.validTrials).toBe(1);
    expect(s2.passedTrials).toBe(1);
    expect(s.perTask.t3).toEqual({ passed: 0, valid: 0 });
    expect(s.totalInputTokens).toBe(300);
    expect(s.totalCostUsd).toBeNull();
    expect(s.durationP50Ms).toBe(10000);
    expect(s.durationP90Ms).toBe(30000);
  });

  it('treats cost_usd 0 as unreported and sums positive costs', () => {
    const zeroDir = makeJob([{ dir: 't1', body: trialBody({ taskName: 't1', reward: 1, cost: 0 }) }]);
    expect(summarizeJob('zero', zeroDir).totalCostUsd).toBeNull();

    const paidDir = makeJob([
      { dir: 't1', body: trialBody({ taskName: 't1', reward: 1, cost: 0.12 }) },
      { dir: 't2', body: trialBody({ taskName: 't2', reward: 0, cost: 0.08 }) },
    ]);
    expect(summarizeJob('paid', paidDir).totalCostUsd).toBeCloseTo(0.2);
  });
});

describe('renderScorecardMarkdown', () => {
  it('renders summary and per-task tables with n/a for unreported values', () => {
    const dir = makeJob([
      { dir: 't1', body: trialBody({ taskName: 't1', reward: 1, input: 100, output: 12, cost: 0 }) },
      { dir: 't2', body: trialBody({ taskName: 't2', reward: 0, input: 200, output: 8, cost: 0 }) },
      { dir: 't3', body: trialBody({ taskName: 't3', omitVerifier: true, exception: { exception_type: 'RuntimeError' } }) },
    ]);
    const md = renderScorecardMarkdown([summarizeJob('suncode', dir)]);
    expect(md).toContain('# SunCode Terminal-Bench Scorecard');
    expect(md).toContain('| suncode | 2 | 1 | 50.0% | 1 | 300 |');
    expect(md).toContain('| Task | Passed/Valid |');
    expect(md).toContain('| t3 | 0/0 |');
    const summaryRow = md.split('\n').find((line) => line.startsWith('| suncode |'));
    expect(summaryRow).toContain('n/a');
    expect(summaryRow).not.toContain('| 0.0000 |');
  });
});

describe('summarize CLI', () => {
  it('writes scorecard JSON and Markdown from --job arguments', async () => {
    const dir = makeJob([{ dir: 't1', body: trialBody({ taskName: 't1', reward: 1, input: 100 }) }]);
    const outDir = mkdtempSync(join(tmpdir(), 'suncode-eval-out-'));
    tempDirs.push(outDir);
    const jsonPath = join(outDir, 'scorecard.json');
    const mdPath = join(outDir, 'scorecard.md');
    const result = spawnSync('bun', [
      'run',
      'scripts/summarize-terminal-bench.ts',
      '--job',
      `SunCode=${dir}`,
      '--out-json',
      jsonPath,
      '--out-md',
      mdPath,
    ]);
    expect(result.status).toBe(0);
    const json = JSON.parse(readFileSync(jsonPath, 'utf8'));
    expect(json.schemaVersion).toBe('suncode.terminal_bench_scorecard.v1');
    expect(json.jobs[0].label).toBe('SunCode');
    expect(json.jobs[0].passedTrials).toBe(1);
    expect(readFileSync(mdPath, 'utf8')).toContain('| SunCode | 1 | 1 | 100.0% |');
  });
});
