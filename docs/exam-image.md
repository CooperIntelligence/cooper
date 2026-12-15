# 考生镜像

[源码文档](README.md)

考生镜像是**安装完整 Cooper 运行时的基础 Linux 镜像**，不是 Cooper 的构建镜像。

镜像里不包含：

- Cooper 源码
- `npm ci` / `node_modules`
- Rust、Cargo、esbuild、TypeScript
- 构建缓存

镜像里只安装：

- 基础 Linux（`debian:bookworm-slim`）
- 原生 SEA `cooper`
- `jq`、`git` 等运行依赖
- 非 root 用户、`/workspace`、`/out`
- 配置注入入口

## 先构建运行时 tarball

这一步在 CI 或 Linux 构建机上执行，不放进考生镜像：

```bash
npm ci --workspace @cooper-intelligence/cooper-code --include-workspace-root

npm run package               # SEA binary
npm run package:linux         # tarball
```

产物：

```text
dist/cooper-<version>-linux-<arch>.tar.gz
```

tarball 布局：

```text
cooper-<version>-linux-x64/
├── bin/cooper
├── share/doc/LICENSE
└── manifest.json
```

CI 的 `linux-runtime` 任务会构建、解压、执行 `--version` 并上传 `package-linux` artifact。

## 构建考生镜像

```bash
docker build \
  --platform linux/amd64 \
  --build-arg COOPER_RUNTIME_TARBALL=dist/cooper-<version>-linux-x64.tar.gz \
  -f docker/exam/Dockerfile \
  -t cooper-exam:exam .
```

Dockerfile 只做：

```text
apt-get install jq git
useradd UID 1000 cooper
tar -xzf runtime.tar.gz -C /opt/cooper
ln -s /opt/cooper/bin/cooper /usr/local/bin/cooper
```

它不会编译 Cooper，也不会下载 Node 或 Rust。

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

入口脚本用 `jq` 生成：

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
  cooper-exam:exam \
  -p "fix the failing test" \
  --mode auto \
  --no-session \
  --output-format json \
  --metrics-out /out/run.jsonl
```

stdout 是一条 `run.finished` JSON；`/out/run.jsonl` 是完整账本。字段见[运行指标](run-metrics.md)。

## 工作区与权限

- 工作区固定为 `/workspace`。shell 命令以容器内的 `cooper` 用户执行，可以写 `/workspace`、`/out`、`/home/cooper` 和容器内其他用户可写路径，也可以直接使用容器网络。
- 容器是隔离边界，不是 Cooper。不要在没有容器或 VM 边界的环境里运行不受信任的任务；需要 root 或系统级工具时，在任务专用镜像里以 root 预装，而不是在运行期让 Cooper 提权。
- 容器内用户是 UID 1000 的 `cooper`；`/workspace` 和 `/out` 需要对它可写。宿主机 bind mount 的 UID 不一致时，在宿主机把这几个目录交给 UID 1000，或把配置也以只读方式挂载后再用 `--user` 覆盖。
- `--metrics-out` 由 Cooper 进程直接写文件；`/out` 必须可写。
- `plan` 模式不执行写、命令、网络或 MCP，只读任务可以用它验证镜像连通性。
- 不需要 `--security-opt seccomp=unconfined`、`--cap-add SYS_ADMIN` 或 `--privileged` 来运行 shell。`plan` 验收只证明 CLI、模型配置和账本可用；shell 写文件和执行命令必须在目标 runner 上用模拟端点单独验收。

## 验收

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
