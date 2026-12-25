# SunCode 公开成绩单评测实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 Terminal-Bench 2.0 固定 20 题子集上产出 SunCode（opencode-go / deepseek-v4.1-flash）的可复现公开成绩单，并写入文档与 README。

**Architecture:** 复用已有无头模式 + Harbor 适配器跑真实评测；新增两个小脚本（固定题单生成、结果汇总）作为纯函数可测的薄层；结果、成绩单、文档全部入库。

**Tech Stack:** TypeScript / Bun / Vitest；Harbor CLI（Python 环境已有）；Docker Desktop；Terminal-Bench 2.0；opencode-go API。

**Spec:** `docs/superpowers/specs/2026-12-24-suncode-public-scorecard-design.md`

## Global Constraints

- 模型固定 `opencode-go/deepseek-v4.1-flash`，provider `opencode-go`（精确标识来自 `jobs/terminal-bench-4.0-opencode-go-deepseek-v4.1-flash/2026-09-17__19-51-55/config.json`）。
- 题集固定 20 题 × 2 次尝试，种子字符串 `suncode-tb2-v1`；主跑开始后不得换题。
- 基础设施失败单列、不计入通过率分母；模型失败不重试、不剔除。
- 不得把 `OPENCODE_API_KEY` 或任何密钥写入仓库、文档或报告。
- 汇总脚本用 `bun` 运行，测试用 `vitest run`（仓库现有 `bun run test`）。
- 提交身份使用本机 git 用户 `sunheyi <50973219+sunheyi6@users.noreply.github.com>`（已配置，无需改动）。
- 所有新文件使用 UTF-8；文档中文、术语保留英文。

## Review Focus

1. trial 的 `exception_info` 非空（容器启动、镜像拉取、API 额度等失败）→ 判为 infra 失败，不进通过率分母，但报告顶部必须显示数量。
2. trial `verifier_result` 缺失或 `reward` 为 null 且 `exception_info` 为空 → 同样判为 infra 失败，不能算通过。
3. 收集 trial 时 job 根目录也有 `result.json`（聚合格式，无 `task_name`）→ 只收集含 `task_name` 的 trial 级 `result.json`，跳过根。
4. 某题两次尝试中一次 infra 失败 → 该题分母按有效 trial 计；`perTask` 中同时反映 `passed/valid`。
5. 成本口径：Harbor `cost_usd` 对 opencode-go 经常为 0 或缺失，不可信。 `costUsd` 仅在值 > 0 时保留数字，0 或缺失一律记为 `null`；`totalCostUsd` 任一试次为 null 则整体 null；Markdown 中 null 显示 `n/a`，绝不显示 `0` 暗示免费。

---

### Task 1: 基础设施预检与单题冒烟

**Files:**
- 无仓库改动（必要时记录到 `/tmp` 之外不落库；问题写进最终文档的"环境"一节）

**Interfaces:**
- Produces: 一个能跑通 verifier 的单题 trial，确认 Task 5/6 的运行命令可用。

- [ ] **Step 1: 启动并验证 Docker**
  - 启动 Docker Desktop，等待就绪后运行 `docker info --format '{{.ServerVersion}}'`，期望输出非空版本号。
  - 若镜像拉取失败的根因是代理：查看 `jobs/terminal-bench-4.0-opencode-go-deepseek-v4.1-flash/2026-09-17__19-51-55/job.log` 中的 `proxyconnect tcp: dial tcp 127.0.0.1:7897` 报错，确认代理软件已启动或在 Docker Desktop 设置中配置了可达代理。
  - 运行 `docker pull harborframework/terminal-bench`（或任一题要求的镜像）验证能拉取。

- [ ] **Step 2: 确认 API key 可被 runner 读到**
  - 运行 `bun --version`、`harbor --version` 记录版本。
  - 运行 `bun run test:terminal-bench -- --provider opencode-go --model opencode-go/deepseek-v4.1-flash --task-limit 1 --dry-run --require-api-key`，期望打印的 harbor 参数含 `SUNCODE_PROVIDER=opencode-go`、`SUNCODE_MODEL=deepseek-v4.1-flash` 且不报缺少 `OPENCODE_API_KEY`（`--require-api-key` 才会强制校验 key）。

- [ ] **Step 3: 单题冒烟（真实运行）**
  - 先确认代理可用：`curl -sI -x http://127.0.0.1:7897 https://api.opencode.ai 2>&1 | head -1` 或 `tests/vcr` 不需要的简单连通性检查；若代理不在运行，则启动代理软件或改用直连（直连才加 `--no-proxy`）。
  - 代理可用时：`bun run test:terminal-bench -- --provider opencode-go --model opencode-go/deepseek-v4.1-flash --path "C:\Users\heyi\.cache\harbor\tasks\96fYKQ4LDgQiFqQGPh2sSJ\fix-code-vulnerability" --attempts 1 --concurrency 1`；直连可用时再加 `--no-proxy`。
  - 期望：新 job 的 `result.json` 中 `stats.n_errored_trials == 0`，trial 的 `verifier_result.rewards.reward` 为 0 或 1（不是缺失），`agent_result.n_input_tokens > 0`。
  - 若失败：读对应 trial 的 `exception.txt` / `trial.log` / `job.log`，修到通过为止。
  - 记录本次单 trial 的 token 量级，用于估算主跑成本。

---

### Task 2: 冻结源码与固定题单

**Files:**
- Create: `scripts/sample-terminal-bench-subset.ts`
- Create: `test/scripts/sample-terminal-bench-subset.test.ts`
- Create: `eval/terminal-bench-2-subset-v1.json`

**Interfaces:**
- Produces: `export function sampleSubset(names: string[], seed: string, count: number): { selected: string[]; alternates: string[] }` —— 对每个名字计算 `sha256(`${seed}:${name}`)` 十六进制串，按该串升序排序；前 `count` 个为 `selected`，其后 10 个为 `alternates`；两者均按该排序结果输出。

- [ ] **Step 1: 提交已有的 opencode-go 支持改动**
  ```bash
  git add harbor/suncode_agent.py scripts/run-terminal-bench.ts
  git commit -m "fix(bench): support opencode-go provider in Harbor runner and adapter"
  ```
  记录 `git rev-parse HEAD`，后续文档使用它。

- [ ] **Step 2: 下载 Terminal-Bench 2.0 数据集到本地**
  ```bash
  harbor dataset download terminal-bench/terminal-bench-2 -o eval/tasks/tb2 --export
  ```
  说明：Harbor 的导出布局是 `<output-dir>/<dataset-name>/<task>/`，实际任务目录在 `eval/tasks/tb2/terminal-bench-2/`（以下简称为 `<TASKS_DIR>`）。确认其中任务目录数 = 数据集题数，并把排序后的目录名列表备用。

- [ ] **Step 3: 写失败的测试 `test/scripts/sample-terminal-bench-subset.test.ts`**
  ```ts
  import { describe, expect, it } from 'vitest';
  import { sampleSubset } from '../../scripts/sample-terminal-bench-subset';

  const names = Array.from({ length: 35 }, (_, i) => `task-${String(i).padStart(2, '0')}`);

  describe('sampleSubset', () => {
    it('is deterministic for the same seed and input order', () => {
      expect(sampleSubset(names, 'suncode-tb2-v1', 20)).toEqual(sampleSubset(names, 'suncode-tb2-v1', 20));
    });
    it('selects count tasks, disjoint alternates, all from input', () => {
      const { selected, alternates } = sampleSubset(names, 'suncode-tb2-v1', 20);
      expect(selected).toHaveLength(20);
      expect(alternates).toHaveLength(10);
      expect(new Set([...selected, ...alternates]).size).toBe(30);
      expect([...selected, ...alternates].every((n) => names.includes(n))).toBe(true);
    });
    it('changes selection when seed changes', () => {
      expect(sampleSubset(names, 'other', 20).selected).not.toEqual(sampleSubset(names, 'suncode-tb2-v1', 20).selected);
    });
  });
  ```

- [ ] **Step 4: 运行测试确认失败**
  `bunx vitest run test/scripts/sample-terminal-bench-subset.test.ts` → FAIL（模块不存在）。

- [ ] **Step 5: 实现 `scripts/sample-terminal-bench-subset.ts`**
  使用 `node:crypto` 的 `createHash('sha256')`；同时导出 CLI 入口：`bun run scripts/sample-terminal-bench-subset.ts --tasks-dir <TASKS_DIR> --seed suncode-tb2-v1 --count 20 --out eval/terminal-bench-2-subset-v1.json`，输出 JSON 形如：
  ```json
  {
    "schemaVersion": "suncode.terminal_bench_subset.v1",
    "dataset": "terminal-bench/terminal-bench-2",
    "seed": "suncode-tb2-v1",
    "count": 20,
    "method": "sha256(`${seed}:${name}`) ascending; selected = first count; alternates = next 10",
    "selected": ["..."],
    "alternates": ["..."],
    "replacements": []
  }
  ```

- [ ] **Step 6: 运行测试确认通过，并生成题单**
  `bunx vitest run test/scripts/sample-terminal-bench-subset.test.ts` → PASS；运行 Step 5 的 CLI 命令生成 `eval/terminal-bench-2-subset-v1.json`；`git add` 后提交 `feat(eval): add deterministic Terminal-Bench 2.0 subset manifest`。

---

### Task 3: 结果汇总核心（Job/Trial 解析与指标）

**Files:**
- Create: `scripts/summarize-terminal-bench.ts`
- Create: `test/scripts/summarize-terminal-bench.test.ts`

**Interfaces:**
- Produces（均从 `scripts/summarize-terminal-bench.ts` 导出）:
  - `interface TrialRecord { taskName: string; trialName: string; reward: number | null; infraError: boolean; inputTokens: number; cacheTokens: number; outputTokens: number; costUsd: number | null; durationMs: number | null }`
  - `interface TaskResult { passed: number; valid: number }`
  - `interface JobSummary { label: string; jobDir: string; trials: TrialRecord[]; validTrials: number; passedTrials: number; passRate: number | null; infraFailures: number; perTask: Record<string, TaskResult>; totalInputTokens: number; totalCacheTokens: number; totalOutputTokens: number; totalCostUsd: number | null; durationP50Ms: number | null; durationP90Ms: number | null }`
  - `collectTrials(jobDir: string): TrialRecord[]` —— 递归查找 `jobDir` 下所有 `result.json`，跳过不含 `task_name` 的文件（job 根聚合结果）；对每个 trial：`reward = verifier_result?.rewards?.reward ?? null`；`infraError = exception_info != null || reward == null`；token 取 `agent_result` 的 `n_input_tokens` / `n_cache_tokens` / `n_output_tokens`（缺失按 0）；`costUsd = (typeof agent_result?.cost_usd === 'number' && agent_result.cost_usd > 0) ? agent_result.cost_usd : null`（0 或缺失按 null）；`durationMs` 由 `finished_at - started_at`（任一缺失或非法为 null）。
  - `summarizeJob(label: string, jobDir: string): JobSummary` —— `validTrials` 只计 `!infraError`；`passRate = validTrials === 0 ? null : passedTrials / validTrials`；`passedTrials` 为 `!infraError && reward >= 1`；`perTask[task].passed/valid` 同样只计有效 trial；`totalCostUsd` 任一试次为 null 则整体为 null，否则求和；`durationP50Ms/P90Ms` 仅用非 null 时长（按最近秩法：下标 `ceil(p*n)-1`）。

- [ ] **Step 1: 写失败的测试 `test/scripts/summarize-terminal-bench.test.ts`**
  用 `mkdtemp` 造临时 job 目录：根 `result.json`（无 `task_name`）、`t1/result.json`（reward 1，正常耗时 10s，input 100）、`t2/result.json`（reward 0，耗时 30s，input 200）、`t3/result.json`（`exception_info: {"exception_type":"RuntimeError"}`，无 verifier_result）。断言：
  ```ts
  const s = summarizeJob('suncode', dir);
  expect(s.trials).toHaveLength(3);
  expect(s.validTrials).toBe(2);
  expect(s.passedTrials).toBe(1);
  expect(s.passRate).toBe(0.5);
  expect(s.infraFailures).toBe(1);
  expect(s.perTask['t1']).toEqual({ passed: 1, valid: 1 });
  expect(s.perTask['t2']).toEqual({ passed: 0, valid: 1 });
  expect(s.perTask['t3']).toEqual({ passed: 0, valid: 0 });
  expect(s.totalInputTokens).toBe(300);
  expect(s.totalCostUsd).toBeNull();
  expect(s.durationP50Ms).toBe(10000);
  expect(s.durationP90Ms).toBe(30000);
  ```
  另测：verifier_result 缺失且 exception_info 为空 → `infraError: true`；`cost_usd` 全为 0 → `totalCostUsd === null`；`cost_usd` 为 0.12 与 0.08 → `totalCostUsd === 0.2`（浮点用 `toBeCloseTo`）。

- [ ] **Step 2: 运行测试确认失败** → FAIL（模块不存在）。

- [ ] **Step 3: 实现 `collectTrials` 与 `summarizeJob`**（同步 `readdirSync` 递归即可，不引入新依赖）。

- [ ] **Step 4: 运行测试确认通过** → PASS。

- [ ] **Step 5: 提交** `feat(eval): add Terminal-Bench scorecard summarizer core`。

---

### Task 4: Markdown 渲染与 CLI

**Files:**
- Modify: `scripts/summarize-terminal-bench.ts`
- Modify: `test/scripts/summarize-terminal-bench.test.ts`

**Interfaces:**
- Produces:
  - `renderScorecardMarkdown(summaries: JobSummary[]): string` —— 首行 `# SunCode Terminal-Bench Scorecard`；汇总表列为 `Arm | Valid trials | Passed | Pass rate | Infra failures | Input tokens | Cache tokens | Output tokens | Cost (USD) | p50 duration | p90 duration`；`passRate === null` 显示 `n/a`，`totalCostUsd === null` 显示 `n/a`；表后是每个 arm 的逐题表 `Task | Passed/Valid`（按任务名排序）。不写任何密钥或绝对用户路径（`jobDir` 只写相对路径）。
  - CLI：`bun run scripts/summarize-terminal-bench.ts --job <label>=<jobDir> [--job ...] --out-json <path> --out-md <path>` —— 生成 `{ schemaVersion: "suncode.terminal_bench_scorecard.v1", generatedAt, jobs: JobSummary[] }` 写入 JSON，并写入 Markdown；`--job` 可重复。

- [ ] **Step 1: 写失败测试**：对上述测试夹具调 `renderScorecardMarkdown([s])`，断言包含 `| suncode | 2 | 1 | 50.0% | 1 | 300 |`、`| t3 | 0/0 |`，且 cost 为 null 时表格行含 `n/a`。
- [ ] **Step 2: 运行测试确认失败** → FAIL。
- [ ] **Step 3: 实现渲染函数与 `import.meta.main` 保护的 CLI 入口**（参数解析手写即可，不引入依赖）。
- [ ] **Step 4: 运行测试确认通过** → PASS。
- [ ] **Step 5: 提交** `feat(eval): render Terminal-Bench scorecard markdown and CLI`。

---

### Task 5: 主跑 SunCode（20 题 × 2 次）

**Files:**
- Create: `jobs/terminal-bench-scorecard-v1/suncode/`（Harbor job 目录，运行产物）
- Create: `eval/terminal-bench-2-subset-v1/`（从 `eval/tasks/tb2/` 复制的 20 个选定任务）

**Interfaces:**
- Consumes: `eval/terminal-bench-2-subset-v1.json` 的 `selected` 列表；Task 1 验证过的命令。
- Produces: `jobs/terminal-bench-scorecard-v1/suncode/` 下完整 job 结果，供 Task 7 汇总。

- [ ] **Step 1: 准备子集目录**
  按 `eval/terminal-bench-2-subset-v1.json` 的 `selected`，把对应任务目录从 `eval/tasks/tb2/` 复制到 `eval/terminal-bench-2-subset-v1/<task>/`；若某题在冒烟中确认无法运行，则用 `alternates` 第一项替换并在清单 `replacements` 追加 `{ from, to, reason }`。

- [ ] **Step 2: 跑主实验（可后台、可分批）**
  ```bash
  bun run test:terminal-bench -- \
    --provider opencode-go --model opencode-go/deepseek-v4.1-flash \
    --path eval/terminal-bench-2-subset-v1 \
    --attempts 2 --concurrency 2 \
    --jobs-dir jobs/terminal-bench-scorecard-v1/suncode
  ```
  说明：仅当 Task 1 确认直连可用时才追加 `--no-proxy`；默认保持代理。若 runner 的 `--path` 对"任务目录集合"的支持与预期不符，则逐个任务用 `--path <taskDir> --jobs-dir jobs/terminal-bench-scorecard-v1/suncode` 循环调用，保证 20 题各有结果。
- [ ] **Step 3: 中途检查**：运行中查看 job 目录下新增 trial 的 `exception_info`；若连续出现 infra 异常（镜像拉取、额度、超时），停止并修复后重跑该题（最多重试 1 次，记录到最终文档）。
- [ ] **Step 4: 验收主跑**：20 题 × 2 次共 40 个 trial 目录存在；infra 失败数 ≤ 4（≤10%）；不达标则修复重跑缺失题，仍不达标时在文档中如实披露。

---

### Task 6: 基线跑（同模型、同题集、同环境）

**Files:**
- Create: `jobs/terminal-bench-scorecard-v1/baseline/`（Harbor job 目录）

**Interfaces:**
- Consumes: Task 5 的 `eval/terminal-bench-2-subset-v1/` 与同一模型标识；Task 1 的环境。
- Produces: 基线 job 结果，供 Task 7 汇总。

- [ ] **Step 1: 选择并验证基线 agent（按设计 5.2 顺序）**
  - 预检：`bun run scripts/run-terminal-bench.ts` 只给 `suncode_agent:SunCodeAgent` 注入 `OPENCODE_API_KEY`，所以基线要**直接调用 `harbor run`**。在 shell 里加载 key（不落盘、不写进仓库）：`export OPENCODE_API_KEY="$(bun -e 'console.log(JSON.parse(require("fs").readFileSync(require("os").homedir()+"/.suncode/credentials.json","utf8")).envApiKeys["opencode-go"])')"`。
  - 先试 Harbor built-in `opencode`：用单题（`--path eval/terminal-bench-2-subset-v1/<firstTask>`）加 `--agent opencode --model opencode-go/deepseek-v4.1-flash --agent-env OPENCODE_API_KEY="$OPENCODE_API_KEY"`（并用 `harbor run --help` 核对 `--agent` / `--agent-env` 参数名）；验证能产出 `verifier_result.rewards.reward` 且 `agent_result.n_input_tokens > 0`。
  - 若失败，试 `--agent terminus_2`（按 `harbor run --help` 中该 agent 需要的模型环境变量，如 `LLM_API_KEY`/`OPENAI_API_KEY` 指向 opencode-go 的 base URL；先查 opencode-go endpoint 配置再试）。
  - 若两者都失败：不要私自换基线，先向用户说明并确认是否接受"SunCode 精简设置内部对照"（关闭 `DEFAULT_SETTINGS` 中真实存在的增强项，如 `maxLessons=0`、按实际键名核对 `src/shared/constants.ts`；注意 `semanticCompactMode` 默认已是 `off`）。采用后文档必须标注"内部对照，非外部基线"。
  - 把最终选用的 agent、命令写入最终文档。
- [ ] **Step 2: 跑基线**（同 Task 5 的 20 题、2 次、并发 2、超时倍数一致），产物放入 `jobs/terminal-bench-scorecard-v1/baseline/`。
- [ ] **Step 3: 验收基线**：与主跑同题同权，有效 trial 数 ≥ 36；不满足则补跑一次并在文档说明。

---

### Task 7: 生成成绩单、文档与 README

**Files:**
- Create: `eval/scorecard-v1.json`、`eval/scorecard-v1.md`（Task 4 CLI 生成）
- Create: `docs/eval/suncode-terminal-bench-2.md`
- Modify: `README.md`（新增"评测"章节）

**Interfaces:**
- Consumes: Task 4 的 CLI；Task 5/6 的 job 目录；Task 2 记录的 commit SHA。

- [ ] **Step 1: 生成 scorecard**
  ```bash
  bun run scripts/summarize-terminal-bench.ts \
    --job "SunCode=jobs/terminal-bench-scorecard-v1/suncode" \
    --job "<BaselineLabel>=jobs/terminal-bench-scorecard-v1/baseline" \
    --out-json eval/scorecard-v1.json --out-md eval/scorecard-v1.md
  ```
- [ ] **Step 2: 人工核对数字**：随机抽 2 个 trial，打开 `jobs/.../trial/result.json` 核对 reward 与 token 与 `scorecard-v1.json` 一致；确认 `scorecard-v1.json` 与 `.md` 里没有任何 `C:\Users\`、`D:\project\` 等本机路径或 key（`jobDir` 存相对路径）。
- [ ] **Step 3: 写 `docs/eval/suncode-terminal-bench-2.md`**，至少包含：
  - 结论摘要（一句话 + 主表）；
  - 实验设置：日期、模型 `opencode-go/deepseek-v4.1-flash`、SunCode commit SHA、Harbor 版本、Docker 平台、题单文件与种子、尝试次数、基线与降级情况；
  - 方法：指标定义（尤其 infra 失败如何单列）、重试规则、成本口径（`n/a` 的原因）；
  - 复现命令（3 条：下载数据集、生成题单、运行主实验与汇总）；
  - 局限：20 题子集方差、单模型、单机 Windows 环境、只报 token 不报金额；
  - 结果位置：入库的 `eval/scorecard-v1.json`（脱敏逐 trial 证据），原始 `jobs/terminal-bench-scorecard-v1/` 留在本地不入库（含本机路径）。
- [ ] **Step 4: 在 `README.md` 加入"评测"小节**：主表（与 `scorecard-v1.md` 一致）+ 指向 `docs/eval/suncode-terminal-bench-2.md` 的链接。
- [ ] **Step 5: 提交** `docs(eval): publish SunCode Terminal-Bench 2.0 subset scorecard`；确认 `git status` 干净：`eval/tasks/`（数据集副本）与 `eval/terminal-bench-2-subset-v1/`（子集任务副本）加入 `.gitignore`；`eval/terminal-bench-2-subset-v1.json` 与 `eval/scorecard-v1.json`、`eval/scorecard-v1.md` 必须入库。
- [ ] **Step 6: 可选**：把结果整理成一篇公开文章（不阻塞完成）。
