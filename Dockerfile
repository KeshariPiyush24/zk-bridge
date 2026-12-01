# Multi-stage Dockerfile for ZK Bridge
# Stage 1: Build the C++ worker (zkworker.exe) and proxy DLL
FROM --platform=linux/amd64 ubuntu:22.04 AS worker-build

ARG APT_MIRROR=""

ENV DEBIAN_FRONTEND=noninteractive \
    WINEDEBUG=-all \
    WINEARCH=win64 \
    WINEPREFIX=/wine

RUN if [ -n "$APT_MIRROR" ]; then \
      sed -i "s|http://archive.ubuntu.com/ubuntu|${APT_MIRROR}|g; s|http://security.ubuntu.com/ubuntu|${APT_MIRROR}|g" /etc/apt/sources.list; \
    fi && \
    dpkg --add-architecture i386 && \
    apt-get update && \
    apt-get install -y --no-install-recommends \
      mingw-w64 \
      binutils \
      ca-certificates && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /build
COPY worker/zkworker.cpp worker/json.hpp ./
RUN x86_64-w64-mingw32-g++ -std=c++17 -O2 -static -static-libgcc -static-libstdc++ \
    -o zkworker.exe zkworker.cpp -lole32 -loleaut32 -luuid

COPY worker/proxy.c ./
RUN x86_64-w64-mingw32-gcc -shared -O2 -o ZKEMCrypto.proxy.dll proxy.c

# Stage 2: build the Node server (a failed build must fail the image build)
FROM --platform=linux/amd64 node:20-bookworm-slim AS server-build

WORKDIR /build
COPY server/package*.json ./
RUN npm ci
COPY server/tsconfig.json ./
COPY server/src ./src
RUN npm run build && npm prune --omit=dev

# Stage 3: Final runtime image
FROM --platform=linux/amd64 ubuntu:22.04

ARG APT_MIRROR=""

ENV DEBIAN_FRONTEND=noninteractive \
    WINEDEBUG=-all \
    WINEARCH=win64

# Configure APT mirror
RUN if [ -n "$APT_MIRROR" ]; then \
      sed -i "s|http://archive.ubuntu.com/ubuntu|${APT_MIRROR}|g; s|http://security.ubuntu.com/ubuntu|${APT_MIRROR}|g" /etc/apt/sources.list; \
    fi && \
    apt-get update

# Install Wine and X11
RUN apt-get install -y --no-install-recommends \
      wine64 \
      xvfb \
      xauth \
      ca-certificates && \
    rm -rf /var/lib/apt/lists/* && \
    ln -sf /usr/lib/wine/wine64 /usr/local/bin/wine64

# Install tini and curl
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
      tini \
      curl && \
    rm -rf /var/lib/apt/lists/*

# Install Node 20
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
      gnupg && \
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash - && \
    apt-get install -y --no-install-recommends nodejs && \
    rm -rf /var/lib/apt/lists/*

# Create non-root user
RUN useradd -m -d /home/zkb -s /bin/bash zkb

WORKDIR /app

# Copy worker binaries from stage 1
COPY --from=worker-build /build/zkworker.exe ./worker/
COPY --from=worker-build /build/ZKEMCrypto.proxy.dll ./worker/

# Copy bundled SDK
COPY sdk/ /app/sdk/

COPY docker/entrypoint.sh ./docker/entrypoint.sh
RUN chmod +x ./docker/entrypoint.sh
COPY --from=server-build /build/dist/ ./dist/
COPY --from=server-build /build/node_modules/ ./node_modules/
COPY --from=server-build /build/package*.json ./

# Fix ownership
RUN chown -R zkb:zkb /app && \
    mkdir -p /home/zkb/.wine /opt/sdk && \
    chown -R zkb:zkb /home/zkb /opt/sdk

USER zkb

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD curl -f http://localhost:8080/healthz || exit 1

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/app/docker/entrypoint.sh"]
