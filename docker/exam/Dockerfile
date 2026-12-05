# Runtime image only. Build the Cooper runtime tarball outside this image
# (CI / release), then install that artifact here.
FROM debian:bookworm-slim

ARG COOPER_RUNTIME_TARBALL
ARG COOPER_UID=1000

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bash bubblewrap ca-certificates git jq passwd \
      libatomic1 libstdc++6 \
 && rm -rf /var/lib/apt/lists/*

RUN useradd --create-home --uid "$COOPER_UID" --shell /bin/bash cooper \
 && mkdir -p /workspace /out /opt/cooper \
 && chown -R cooper:cooper /home/cooper /workspace /out

COPY ${COOPER_RUNTIME_TARBALL} /tmp/cooper-runtime.tar.gz

RUN test -f /tmp/cooper-runtime.tar.gz \
 && tar -xzf /tmp/cooper-runtime.tar.gz -C /opt/cooper --strip-components=1 \
 && test -x /opt/cooper/bin/cooper \
 && test -x /opt/cooper/bin/sandbox/linux-*/cooper-shell-sandbox \
 && chmod 0755 /opt/cooper/bin/cooper /opt/cooper/bin/sandbox/linux-*/cooper-shell-sandbox \
 && ln -s /opt/cooper/bin/cooper /usr/local/bin/cooper \
 && chown -R cooper:cooper /opt/cooper \
 && rm -f /tmp/cooper-runtime.tar.gz

COPY --chown=cooper:cooper docker/exam/entrypoint.sh /usr/local/bin/cooper-entrypoint
RUN chmod 0755 /usr/local/bin/cooper-entrypoint

ENV HOME=/home/cooper \
    COOPER_LINUX_RUNTIME_DIR=/opt/cooper/bin

USER cooper
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/cooper-entrypoint"]
CMD ["--help"]
