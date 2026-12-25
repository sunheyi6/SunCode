# SunCode Terminal-Bench 2.0 子集评测（v1）

## 结论摘要

在 Terminal-Bench 2.0 固定 20 题子集（每题 2 次尝试，共 40 个有效 trial）上：

| 实验组 | 有效 trial | 通过 | 通过率 | Infra 失败 | Input tokens | Cache tokens | Output tokens | 成本 (USD) | p50 耗时 | p90 耗时 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| SunCode | 40 | 31 | **77.5%** | 26 | 45,123,414 | 2,778,112 | 746,528 | n/a | 257.3s | 1201.5s |
| OpenCode（Harbor 内置） | 40 | 36 | **90.0%** | 0 | 19,297,757 | 18,201,216 | 152,298 | 0.4591 | 394.6s | 1129.4s |

- SunCode 在该子集上通过率 77.5%，同模型同题集的 Harbor 内置 OpenCode agent 基线为 90.0%。
- SunCode 的 26 次 infra 失败（模型流连接被中断等）全部单独重试补齐，**不计入通过率分母**，但如实列在表中。
- SunCode 在 `opencode-go` 上报告的成本字段为 0 或缺失，因此成本记为 `n/a`（不代表免费）。
- 原始逐 trial 证据见 `eval/scorecard-v1.json`，渲染版见 `eval/scorecard-v1.md`。

## 实验设置

- **日期**：2026-12-24 至 2026-12-25（Asia/Shanghai）
- **模型**：`opencode-go/deepseek-v4.1-flash`（provider `opencode-go`，DeepSeek V4.1 Flash 1214）
- **被测 agent**：SunCode 无头模式 + Harbor 适配器，评测时代码提交 `14b729fc`
- **基线 agent**：Harbor 内置 `opencode` agent（直接调用 `harbor run --agent opencode`），同模型、同题集、同 Docker 环境
- **数据集**：`terminal-bench/terminal-bench-2`（89 题）
- **题单**：`eval/terminal-bench-2-subset-v1.json`，种子 `suncode-tb2-v1`，按 `sha256("${seed}:${name}")` 升序取前 20 题，无替换（`replacements` 为空）
- **尝试次数**：每题 2 次（每组 40 个有效 trial）
- **运行环境**：Windows + Docker Desktop（Docker Engine 28.3.0）、Harbor 0.16.1、Bun 1.3.14
- **网络**：直连 opencode API（`--no-proxy`）

## 方法

### 指标定义

- **有效 trial**：verifier 产生明确 reward（0 或 1）的 trial。
- **Infra 失败**：verifier 未产生 reward（`reward` 为 null，通常为容器启动/镜像/环境超时、模型流连接中断等基础设施原因）的尝试。infra 失败**不计入通过率分母**，在表中以 `Infra failures` 单列。
- **模型失败**：verifier 给出 `reward = 0` 的 trial，计入分母，不重试、不剔除。
- 补充判定：若 trial 带有 agent 侧异常（如基线 OpenCode agent 退出码非 0 或超时），但 verifier 仍给出了真实 reward，则按该 reward 计为有效 trial，不当作 infra 失败（否则会把已实际判分的结果误剔除）。

### 重试规则

- 每题必须拿到 2 个有效 trial。
- 出现 infra 失败时自动补跑缺失的次数（最多 2 轮补跑）；补跑产生的 infra 失败尝试保留在 job 目录中并计入 `Infra failures`。
- 主跑共出现 26 次 infra 失败尝试，主要为 opencode-go 模型流中途断开（`Connection error` / socket closed）和少量环境启动超时；基线 0 次。
- 模型失败不重试。

### 成本口径

- Harbor 记录的 `cost_usd` 对 `opencode-go` 经常为 0 或缺失，不可信：仅在值 > 0 时保留，0 或缺失一律记为 `null`，Markdown 中显示 `n/a`，不显示 `0`。
- 基线 OpenCode agent 自报了成本，合计约 `$0.4591`。

## 逐题结果

### SunCode

| Task | Passed/Valid |
| --- | ---: |
| terminal-bench/bn-fit-modify | 2/2 |
| terminal-bench/break-filter-js-from-html | 2/2 |
| terminal-bench/build-cython-ext | 2/2 |
| terminal-bench/caffe-cifar-10 | 2/2 |
| terminal-bench/configure-git-webserver | 1/2 |
| terminal-bench/count-dataset-tokens | 2/2 |
| terminal-bench/distribution-search | 2/2 |
| terminal-bench/kv-store-grpc | 2/2 |
| terminal-bench/mailman | 2/2 |
| terminal-bench/make-mips-interpreter | 2/2 |
| terminal-bench/mcmc-sampling-stan | 2/2 |
| terminal-bench/mteb-leaderboard | 1/2 |
| terminal-bench/mteb-retrieve | 1/2 |
| terminal-bench/multi-source-data-merger | 1/2 |
| terminal-bench/nginx-request-logging | 2/2 |
| terminal-bench/protein-assembly | 0/2 |
| terminal-bench/pytorch-model-cli | 0/2 |
| terminal-bench/query-optimize | 1/2 |
| terminal-bench/reshard-c4-data | 2/2 |
| terminal-bench/rstan-to-pystan | 2/2 |

### OpenCode（Harbor 内置，基线）

| Task | Passed/Valid |
| --- | ---: |
| terminal-bench/bn-fit-modify | 2/2 |
| terminal-bench/break-filter-js-from-html | 2/2 |
| terminal-bench/build-cython-ext | 2/2 |
| terminal-bench/caffe-cifar-10 | 0/2 |
| terminal-bench/configure-git-webserver | 1/2 |
| terminal-bench/count-dataset-tokens | 2/2 |
| terminal-bench/distribution-search | 2/2 |
| terminal-bench/kv-store-grpc | 2/2 |
| terminal-bench/mailman | 2/2 |
| terminal-bench/make-mips-interpreter | 2/2 |
| terminal-bench/mcmc-sampling-stan | 2/2 |
| terminal-bench/mteb-leaderboard | 2/2 |
| terminal-bench/mteb-retrieve | 2/2 |
| terminal-bench/multi-source-data-merger | 2/2 |
| terminal-bench/nginx-request-logging | 2/2 |
| terminal-bench/protein-assembly | 2/2 |
| terminal-bench/pytorch-model-cli | 1/2 |
| terminal-bench/query-optimize | 2/2 |
| terminal-bench/reshard-c4-data | 2/2 |
| terminal-bench/rstan-to-pystan | 2/2 |

## 复现命令

需要本机已安装并启动 Harbor、Docker，并配置好 `OPENCODE_API_KEY`（`opencode-go` 密钥）。所有命令在仓库根目录执行：

```bash
# 1. 下载 Terminal-Bench 2.0 数据集并导出为本地任务目录
harbor dataset download terminal-bench/terminal-bench-2 -o eval/tasks/tb2 --export

# 2. 生成固定题单（并复制选中的 20 题到子集目录）
bun run scripts/sample-terminal-bench-subset.ts \
  --tasks-dir eval/tasks/tb2/terminal-bench-2 --seed suncode-tb2-v1 --count 20 \
  --out eval/terminal-bench-2-subset-v1.json

# 3. 跑 SunCode 主实验（20 题 × 2 次；本评测实际按题分批跑并自动重试 infra 失败）
bun run test:terminal-bench -- \
  --provider opencode-go --model opencode-go/deepseek-v4.1-flash \
  --path eval/terminal-bench-2-subset-v1 \
  --attempts 2 --concurrency 1 --no-proxy \
  --jobs-dir jobs/terminal-bench-scorecard-v1/suncode

# 4. 跑基线（Harbor 内置 opencode agent，同模型同题集）
harbor run --path eval/terminal-bench-2-subset-v1/<task> --agent opencode \
  --model opencode-go/deepseek-v4.1-flash --env docker \
  --jobs-dir jobs/terminal-bench-scorecard-v1/baseline/<task> \
  --n-attempts 2 --n-concurrent 1 --agent-timeout-multiplier 2 --yes \
  --agent-env OPENCODE_API_KEY="$OPENCODE_API_KEY"

# 5. 汇总成绩单
bun run scripts/summarize-terminal-bench.ts \
  --job "SunCode=jobs/terminal-bench-scorecard-v1/suncode" \
  --job "OpenCode (Harbor built-in)=jobs/terminal-bench-scorecard-v1/baseline" \
  --out-json eval/scorecard-v1.json --out-md eval/scorecard-v1.md
```

## 局限

- 仅 20 题子集、每题 2 次尝试，样本量小，单题波动对总通过率影响大（1 个 trial 约 2.5 个百分点）。
- 只评测了单一模型 `opencode-go/deepseek-v4.1-flash` 与单一 provider。
- 只在 Windows + Docker Desktop 单机环境跑过；Linux 下耗时与稳定性可能不同。
- 只报告 token 与 Harbor 自报成本（SunCode 侧 `n/a`），不等同实际账单。
- 主跑出现 26 次 infra 失败尝试（基线 0 次），全部重试补齐并如实披露；这些重试使用了额外模型调用。

## 结果位置

- `eval/scorecard-v1.json`：脱敏逐 trial 证据（task / reward / token / 时长 / infra 标记，使用相对路径，不含本机路径与密钥）
- `eval/scorecard-v1.md`：成绩单 Markdown
- `eval/terminal-bench-2-subset-v1.json`：固定题单清单
- 原始 Harbor job 目录（含本机路径与运行日志）留在本地 `jobs/terminal-bench-scorecard-v1/`，不入库
