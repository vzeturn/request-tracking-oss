# RT-1042: Docker host for RT cloud sessions (Testcontainers). See docs/DOCKER_HOST.md.
FROM docker:29-dind
ARG CHISEL_VERSION=1.12.0
ARG CHISEL_SHA256=f3f180f1d93aa72cce4e6386f98cc06569a0146fbd65eb4423cf83e6434bcfe6
RUN apk add --no-cache curl \
 && curl -fsSL -o /tmp/chisel.gz "https://github.com/jpillora/chisel/releases/download/v${CHISEL_VERSION}/chisel_${CHISEL_VERSION}_linux_amd64.gz" \
 && echo "${CHISEL_SHA256}  /tmp/chisel.gz" | sha256sum -c - \
 && gunzip -c /tmp/chisel.gz > /usr/local/bin/chisel && chmod 755 /usr/local/bin/chisel && rm /tmp/chisel.gz
COPY start.sh /usr/local/bin/rt-docker-host
RUN chmod 755 /usr/local/bin/rt-docker-host
ENTRYPOINT ["/usr/local/bin/rt-docker-host"]
