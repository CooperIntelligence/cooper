# 考生镜像

[源码文档](README.md)

这一页给考试机提供 Cooper 的**基线考生镜像**。镜像只包含 Cooper CLI、Node.js 26、Linux shell 沙箱助手和基础系统工具；任务需要的编译器、Python、浏览器等由考试机在该镜像上继续安装。

镜像定义在 [`docker/exam/Dockerfile`](../docker/exam/Dockerfile)，启动入口是 [`entrypoint.sh`](../docker/exam/entrypoint.sh)。

## 构建

固定考试使用的 commit，不要在镜像里直接跟分支：

```bash
git clone https://github.com/CooperIntelligence/cooper.git
cd cooper
git checkout refactor/permission-hardening
# 考试时把分支替换成你们验证过的具体 commit；不要跟浮动分支。

docker build \
  --platform linux/amd64 \
  -f docker/exam/Dockerfile \
  -t cooper-exam:exam .
```

镜像构建会：

- 用 Node 26 安装 CLI workspace 依赖并运行 `npm run build`
- 用 Rust 1.93 构建 `cooper-shell-sandbox`
- 把 `apps/cli/dist/cooper.mjs` 和沙箱助手放进运行镜像
- 安装 `bubblewrap`、`git`、`ca-certificates`

运行时自带：

```text
Node.js 26
cooper                     /usr/local/bin/cooper
cooper.mjs                 /opt/cooper/cooper.mjs
cooper-shell-sandbox       /opt/cooper/sandbox/linux-x64/cooper-shell-sandbox
```

## 配置

镜像不包含 API key。两种注入方式任选其一。

### 1. 环境变量

```bash
docker run --rm -i \
  -e COOPER_PROTOCOL=anthropic-messages \
  -e COOPER_MODEL=your-model \
  -e COOPER_BASE_URL=https://provider.example/anthropic \
  -e COOPER_API_KEY \
  cooper-exam:exam --version
```

`COOPER_API_KEY` 从宿主机环境读取，不出现在命令行参数里。入口脚本会生成：

```text
/home/cooper/.cooper/config.json
```

可选：

```bash
-e COOPER_CONTEXT_WINDOW=200000
```

### 2. 挂载完整配置

```bash
-v "$PWD/config.json:/home/cooper/.cooper/config.json:ro"
```

挂载文件优先于环境变量，适合需要 `permissions`、`modelTiers`、`maxOutputTokens` 等完整配置的考试。

## 运行一次考生任务

```bash
mkdir -p out

docker run --rm -i \
  -e COOPER_PROTOCOL=anthropic-messages \
  -e COOPER_MODEL=your-model \
  -e COOPER_BASE_URL=https://provider.example/anthropic \
  -e COOPER_API_KEY \
  -v "$PWD/task:/workspace" \
  -v "$PWD/out:/out" \
  --security-opt seccomp=unconfined \
  cooper-exam:exam \
  -p "fix the failing test" \
  --mode auto \
  --no-session \
  --output-format json \
  --metrics-out /out/run.jsonl
```

stdout 是一条 `run.finished` JSON；`/out/run.jsonl` 是完整账本。字段见[运行指标](run-metrics.md)。

## 工作区与权限

- 工作区固定为 `/workspace`。不要把任务放在 `/home/cooper` 或 `/tmp`：shell 沙箱会拒绝把工作区放在用户目录、Cooper 运行时目录或系统临时目录内。
- 容器内用户是 UID 1000 的 `cooper`；`/workspace` 和 `/out` 需要对它可写。宿主机 bind mount 的 UID 不一致时，在宿主机把这几个目录交给 UID 1000，或把配置也以只读方式挂载后再用 `--user` 覆盖，避免入口脚本无法写 `/home/cooper/.cooper/config.json`。
- `--metrics-out` 是 Cooper 进程直接写文件，不经过 shell 沙箱；`/out` 必须可写。
- `plan` 模式不执行写、命令、网络或 MCP，只读任务可以用它验证镜像连通性。
- 需要 shell 的考试必须让容器允许 bubblewrap 创建命名空间。默认运行配置只使用：

```bash
--security-opt seccomp=unconfined
```

如果宿主机内核或容器运行时仍拒绝 `bwrap`，说明这个 runner 不在已验证的隔离边界内，不能静默升级权限。考试机若必须放行，应显式登记权限例外并记录：

```bash
--cap-add SYS_ADMIN --security-opt seccomp=unconfined
```

`--privileged` 是更大的例外，不能作为默认或自动回退；只在考试机自身隔离边界内、且有运行记录时使用。当前镜像文档中的 `plan` 验收只证明 CLI、模型配置和账本可用；shell 写文件和执行命令必须在目标 runner 上用模拟端点单独验收，见下文。

## 验证

```bash
# 1. 镜像和 CLI
docker run --rm cooper-exam:exam --version
docker run --rm cooper-exam:exam --help | grep -E 'output-format|metrics-out'

# 2. 真实 provider 连通性和账本
mkdir -p out
docker run --rm -i \
  -e COOPER_PROTOCOL=anthropic-messages \
  -e COOPER_MODEL=your-model \
  -e COOPER_BASE_URL=https://provider.example/anthropic \
  -e COOPER_API_KEY \
  -v "$PWD/out:/out" \
  cooper-exam:exam \
  -C /workspace -p "Reply with exactly OK" \
  --mode plan --no-session \
  --output-format json \
  --metrics-out /out/run.jsonl \
  > out/result.json

# answer 只在 stdout 的最终结果里；账本不含正文。
jq '{status,exitCode,answer,tokens,cacheHitRate,timing}' out/result.json
jq -s 'last | {status,exitCode,requests,tokens,cacheHitRate,timing}' out/run.jsonl
```

预期：

```text
out/result.json: answer = OK, status = completed, exitCode = 0
out/run.jsonl:  最后一条 run.finished 的 status = completed, exitCode = 0
```

## 任务专用镜像

考试机通常需要在此基础上加任务工具链：

```dockerfile
FROM cooper-exam:exam
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-pip \
 && rm -rf /var/lib/apt/lists/*
USER cooper
```

不要覆盖 `ENTRYPOINT`；需要固定参数时用 `CMD`，或在 `docker run` 里显式传 `-p`、`--output-format`、`--metrics-out`。
