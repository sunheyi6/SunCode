# SunCode Terminal-Bench Scorecard

| Arm | Valid trials | Passed | Pass rate | Infra failures | Input tokens | Cache tokens | Output tokens | Cost (USD) | p50 duration | p90 duration |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| SunCode | 40 | 31 | 77.5% | 26 | 45123414 | 2778112 | 746528 | n/a | 257.3s | 1201.5s |
| OpenCode (Harbor built-in) | 40 | 36 | 90.0% | 0 | 19297757 | 18201216 | 152298 | 0.4591 | 394.6s | 1129.4s |

## SunCode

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

## OpenCode (Harbor built-in)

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
