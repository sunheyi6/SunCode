# SunCode 公开成绩单评测设计

日期：2026-12-24
状态：待确认（设计已按用户选择方向收敛）

## 1. 意图与为什么

SunCode 已具备无头模式、Harbor 适配器、Terminal-Bench 2.0 运行器和 A/B 对照脚本，但没有任何可以公开引用的评测数字：`jobs/` 里的历史 A/B 报告多数是基础设施失败；README 没有评测章节；现有文档里只有单任务、单次重复的方向性证据。

本次评测的目的不是内部调参，而是产出**一份可信、可复现、可公开的 SunCode 成绩单**：放进仓库 README 和一篇技术文章，作为求职时"可验证的 Agent 工程证据"。

用户已确认：
- 方向：公开成绩单优先（不是特性消融）。
- 模型：opencode-go 的 `deepseek-v4.1-flash`（用户当前默认模型，沿用过往 job 里的精确标识 `opencode-go/deepseek-v4.1-flash`）。
- 成本期望：用便宜的 Flash 档位跑固定子集，不做无上限支出。

## 2. 目标、非目标、反目标

**目标**
1. 在 Terminal-Bench 2.0 的固定 20 题子集上，用 SunCode 无头模式得到每题 2 次尝试的真实结果。
2. 同条件跑一组对照基线，让数字有参照物。
3. 输出机器可读的 `scorecard.json` 与人读的 `scorecard.md`，并写进文档与 README。
4. 任何第三方只凭仓库里的提交 SHA、任务清单、命令就能重跑。

**非目标**
- 不做全量 89 题（留作二期可选）。
- 不做 SWE-bench / DeepSwe / 多模型横向对比。
- 不做上下文压缩、前缀缓存等特性消融（已在另一方向，未来可复用同一套底座）。
- 不提交 leaderboard，不修改任务环境或 verifier。

**反目标（出现即视为失败）**
- 把基础设施失败混进通过率里粉饰或隐瞒。
- 手动挑选"好看的"任务，或跑完失败后换题不记录。
- 发布时省略模型、提交、设置等复现要素。

## 3. 约束

- 本机 Windows 11 + Docker Desktop；历史上失败根因是代理 `127.0.0.1:7897` 在 Docker pull 时拒绝连接，以及 `docker` 引擎未启动。
- Harbor CLI 在 `C:\Users\heyi\AppData\Roaming\Python\Python313\Scripts\harbor`；Harbor 数据缓存在 `~/.cache/harbor/tasks`。
- `OPENCODE_API_KEY` 已存在于 SunCode 配置/环境（脚本可从 `~/.suncode/credentials.json` 的 `envApiKeys` 或环境变量读取），不得写入仓库或报告。
- 工作区已有两处与 opencode-go 支持相关的未提交改动（`harbor/suncode_agent.py`、`scripts/run-terminal-bench.ts`），冻结前需要提交，保证提交 SHA 可复现。
- 追加确定性规则：`--no-proxy` 会同时去掉容器与 agent 的代理（`scripts/run-terminal-bench.ts`），只有直连可用时才使用；默认走 `127.0.0.1:7897` 代理，需先确认代理软件在运行，否则 Docker pull 与模型 API 都会失败。
- 发布文档使用中文为主，术语保留英文原名。

## 4. 方案对比

| 方案 | 内容 | 取舍 | 结论 |
|---|---|---|---|
| A. 公开成绩单优先 | 固定子集跑 SunCode + 同模型基线，产出通过率/成本/耗时并公开 | 最直接回答招聘方"行不行"，工作量集中在跑通基础设施 | **已选** |
| B. 特性消融优先 | 自建小任务 + A/B 测每项特性 | 体现判断力，但外人不好直接换算成"能用" | 未选，二期可做 |
| C. 两阶段组合 | 先成绩单再消融 | 故事最完整，周期与花费最高 | 未选（设计上预留了复用） |

## 5. 评测设计

### 5.1 基准与题目清单
- 数据集：`terminal-bench/terminal-bench-2`，下载到 `eval/tasks/tb2/`（本地副本，避免每次走 registry）。
- 子集：按确定性规则取 20 题。规则：对全部任务目录名做 `sha256("suncode-tb2-v1:" + name)` 升序排序，前 20 名为评测题，第 21–30 名为备选；清单写入 `eval/terminal-bench-2-subset-v1.json`（含数据集标识、种子字符串、20 题列表、备选列表、生成方法）。
- 某题若在冒烟阶段确认因环境/镜像问题无法运行，只能用**下一个备选**替换，并在清单的 `replacements` 里记录原因；一旦主跑开始不得换题。
- 尝试次数：每题 2 次（n-attempts=2）；通过率按有效 trial 计算，同时给出逐题结果和两次尝试的一致性。

### 5.2 被测与基线
- 被测：SunCode 无头模式，`suncode_agent:SunCodeAgent`，默认 `AppSettings`，provider `opencode-go`，模型 `opencode-go/deepseek-v4.1-flash`。
- 基线：同一模型、同一任务集、同一 Harbor/Docker 环境，使用 Harbor 内置的非 SunCode agent。
  - 首选 `opencode`（Harbor installed agent，同为开源 coding agent，可比性最好）。
  - 若 `opencode` 无法以 `opencode-go` 模型跑通，改为 `terminus_2`（Terminal-Bench 官方参考 agent）。
  - 若两者都无法接入该模型（注意：`run-terminal-bench.ts` 只给 SunCode agent 注入 `OPENCODE_API_KEY`，非 SunCode agent 需直接调 `harbor run` 并手动传 `--agent-env OPENCODE_API_KEY=...`），则降级为「SunCode 默认设置 vs SunCode 精简设置」的内部对照 arm（关闭 `DEFAULT_SETTINGS` 中真实存在的增强项，如 `maxLessons=0` 等，以实际键名为准），并在报告中明确写成"内部对照"而不是外部基线；是否采用此降级由用户决定。
- 环境一致性：两个 arm 使用相同的任务副本、相同 verifier、相同 timeout multiplier（agent timeout ×2，其余 ×1）、相同重试策略。

### 5.3 指标
主指标：**有效通过率** = 奖励为 1 的 trial 数 / 有效 trial 数。
同时报告：
- 基础设施失败数（Harbor `n_errored_trials` / 异常 trial）单列，**不计入分母**，但必须展示，并在 infra 失败率 > 10% 时标注结果可信度受限。
- 每题通过次数（0/2、1/2、2/2）。
- Token：总 input / cache / output token，以及每 trial 均值。
- 成本：Harbor 的 `cost_usd` 是上游自报值，对 opencode-go 经常为 0 或缺失，不可信。**主口径只报告 token**；仅当所有有效 trial 的 `cost_usd` 都 > 0 时才报告成本，否则统一显示 `n/a` 并注明原因，绝不显示 0 暗示免费。
- 耗时：每个 trial 墙钟时间（`finished_at - started_at`）的 p50 / p90 / 最大值。
- 设置与复现要素：commit SHA、模型、任务清单指纹、运行日期、Harbor 版本。

### 5.4 失败与重试规则
- 仅 `RuntimeError` 等基础设施异常允许重试，最多 1 次；重试后在报告中记为"1 次 infra 重试"。
- 模型自身失败（超时、答错、奖励 0）不重试、不剔除。
- API 限流/额度错误属于 infra，单独记录触发次数。

### 5.5 产物
1. `scripts/summarize-terminal-bench.ts`：读取一个或多个 Harbor job 目录（job `result.json` + trial 目录下 `result.json`），输出 `scorecard.json` 与 `scorecard.md`；纯函数核心可单测（`test/scripts/summarize-terminal-bench.test.ts`）。
2. `eval/terminal-bench-2-subset-v1.json`：固定题单。
3. `jobs/terminal-bench-scorecard-v1/`：本次真实运行结果（SunCode 主跑 + 基线）。`jobs/` 被 `.gitignore` 忽略且含本机绝对路径，**原始目录留在本地不入库**；入库的脱敏证据是 `eval/scorecard-v1.json`（内含逐 trial 的 task / reward / token / 时长 / infra 标记，不含本机路径与密钥）。
4. `docs/eval/suncode-terminal-bench-2.md`：成绩单、方法、局限、复现命令。
5. `README.md` 新增"评测"小节：一张主表 + 链接到上面的文档。
6. 可选（不阻塞）：把结果写成一篇公开技术文章。

### 5.6 成功标准
- 主跑 40 个 trial 中 infra 失败 ≤ 10%，且 20 题全部有明确结果。
- 基线至少一组同题数完成（外部基线优先，降级则如实标注）。
- `scorecard.md` 中的数字可由本地的 `scorecard-v1.json` 逐项核对；`scorecard-v1.json` 含 80 条（两份 arm）逐 trial 记录且不含 `C:\Users\` 等本机路径或 key。
- 文档给出 3 条可直接复制的复现命令。

### 5.7 预算与止损
- 估算：DeepSeek v4.1-flash 单价低，80 个 trial（主跑 40 + 基线 40）预计在可接受范围内，但以实际账单为准。
- 冒烟阶段（1 题 × 1 次）先确认单 trial 的 token 量级，再决定并发（默认 2）和是否缩减基线尝试次数；若单 trial 成本异常，先报告用户再继续。

## 6. 已知风险

| 风险 | 应对 |
|---|---|
| Docker 引擎未启动 / 镜像拉取代理失败（历史根因） | Task 1 先确保 `docker info` 成功、镜像可拉取；必要时对 pull 绕过或修正代理 |
| 未提交改动遗漏进提交 | 冻结前提交 `harbor/suncode_agent.py` 与 `scripts/run-terminal-bench.ts`，并在清单记录 SHA |
| opencode / terminus_2 无法使用 `opencode-go` 模型 | 按 5.2 的降级顺序执行并如实标注 |
| API 限流/额度 | 降低并发、分批跑、记录跳过的 trial 并在 infra 中说明 |
| 20 题子集方差大 | 报告逐题结果与 2 次尝试一致性，明确写"子集结果不等于全量分数" |
| `--no-proxy` 误用导致模型 API 或 verifier 断网 | 只有确认直连可用才加；否则保持代理并先验证 `127.0.0.1:7897` 可达 |
| 非 SunCode 基线 agent 拿不到 `OPENCODE_API_KEY` | 直接调 `harbor run` 并手动传 `--agent-env`；先单题验证 |
| 原始 `jobs/` 被 gitignore 且含本机路径 | 原始结果留本地，入库脱敏 `eval/scorecard-v1.json` |

## 7. 留给执行者的决定
- 具体的 `harbor run` 参数与 Harbor 版本探测方式。
- 基线 agent 的实际接入路径（取决于 Task 1 的冒烟结果）。
- `scorecard.json` 字段的精确命名（按计划中的接口实现）。
