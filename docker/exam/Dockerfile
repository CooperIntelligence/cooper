# Build the single-file CLI bundle. Node 26 is required by the SEA packaging
# pipeline, and is also a safe runtime for the bundled ESM CLI.
FROM node:26-bookworm-slim AS cli
WORKDIR /src
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
COPY . .
# Only the CLI workspace and the root build tools are needed in the image;
# do not download the Electron dev dependency.
RUN npm ci --workspace @cooper-intelligence/cooper-code --include-workspace-root
RUN npm run build

# Build the Linux shell sandbox helper. The image runtime must use the same
# Debian release so the helper links against a compatible glibc.
FROM rust:1.93-bookworm AS sandbox
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates pkg-config libssl-dev \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY packages/shell-sandbox ./packages/shell-sandbox
ENV RUSTFLAGS="--remap-path-prefix=/src=repo"
RUN cargo build --locked --release \
  --manifest-path packages/shell-sandbox/Cargo.toml \
  --target-dir /tmp/target

FROM node:26-bookworm-slim AS runtime
RUN apt-get update \
 && apt-get install -y --no-install-recommends bash bubblewrap ca-certificates git passwd \
 && rm -rf /var/lib/apt/lists/*

# The official Node image already owns UID/GID 1000 as `node`; rename that
# single identity instead of creating a second UID 1000 account.
RUN groupmod -n cooper node \
 && usermod -l cooper -d /home/cooper -m node \
 && usermod -s /bin/bash cooper \
 && mkdir -p /workspace /out /opt/cooper/sandbox/linux-x64 \
 && chown -R cooper:cooper /home/cooper /workspace /out

COPY --from=cli --chown=cooper:cooper /src/apps/cli/dist/cooper.mjs /opt/cooper/cooper.mjs
COPY --from=sandbox --chown=cooper:cooper \
  /tmp/target/release/cooper-shell-sandbox \
  /opt/cooper/sandbox/linux-x64/cooper-shell-sandbox
COPY --chown=cooper:cooper docker/exam/entrypoint.sh /usr/local/bin/cooper-entrypoint
RUN chmod 0755 /opt/cooper/cooper.mjs /opt/cooper/sandbox/linux-x64/cooper-shell-sandbox /usr/local/bin/cooper-entrypoint \
 && ln -s /opt/cooper/cooper.mjs /usr/local/bin/cooper

ENV HOME=/home/cooper \
    COOPER_LINUX_RUNTIME_DIR=/opt/cooper \
    NODE_ENV=production

USER cooper
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/cooper-entrypoint"]
CMD ["--help"]
