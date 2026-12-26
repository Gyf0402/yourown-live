# Multi-stage build for YourOwn Live Ubuntu Headless LAN Cast Gateway (linux/amd64)
FROM --platform=linux/amd64 node:22-bookworm-slim AS builder

ENV DEBIAN_FRONTEND=noninteractive \
    CARGO_HOME=/root/.cargo \
    RUSTUP_HOME=/root/.rustup \
    PATH=/root/.cargo/bin:$PATH

RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential \
      ca-certificates \
      curl \
      pkg-config \
      python3 \
      xz-utils \
    && rm -rf /var/lib/apt/lists/*

# Install Rust stable toolchain for crates/livehub-core napi addon
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable

# Match repository pnpm lockfile version
RUN corepack enable && corepack prepare pnpm@10.13.1 --activate

WORKDIR /app

# Install dependencies strictly from frozen lockfile (including pnpm-workspace.yaml allowBuilds)
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

# Explicitly materialize Electron 45 binary (lazy download in pnpm/Electron 45)
ARG ELECTRON_MIRROR=""
RUN ELECTRON_MIRROR="${ELECTRON_MIRROR}" pnpm exec install-electron && node -e "const fs=require('fs'),p=require('electron'); if(!fs.existsSync(p)) process.exit(1); console.log('Electron OK:', p);"

# Copy source and build native core + renderer/admin/tv/pad/remote + main process
COPY tsconfig.json tsconfig.electron.json vite.config.ts ./
COPY index.html tv.html remote.html pad.html admin.html ./
COPY public ./public
COPY scripts ./scripts
COPY crates ./crates
COPY src ./src

RUN pnpm build:rust && pnpm build

# Verify runtime critical artifacts exist
RUN test -f dist/tv.html && test -f dist/pad.html && test -f dist/remote.html && test -f dist/admin.html \
    && test -f dist-electron/main/bootstrap.js \
    && node -e "require('ws'); require('electron');"

# ==================== Runtime Stage ====================
FROM --platform=linux/amd64 ubuntu:24.04 AS runtime

ENV DEBIAN_FRONTEND=noninteractive \
    TZ=Asia/Shanghai \
    HOME=/home/yourown \
    ELECTRON_DISABLE_SECURITY_WARNINGS=true \
    YOUROWN_LIVE_HEADLESS=1 \
    YOUROWN_LIVE_USER_DATA=/data \
    YOUROWN_LIVE_DISPLAY=:99

# Install tini (PID 1 signal forwarding & reaping), Xvfb, xauth, flock (util-linux), and Electron shared libraries
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      tini \
      tzdata \
      util-linux \
      xauth \
      xvfb \
      libasound2t64 \
      libatk-bridge2.0-0t64 \
      libatk1.0-0t64 \
      libatspi2.0-0t64 \
      libcups2t64 \
      libdbus-1-3 \
      libdrm2 \
      libgbm1 \
      libglib2.0-0t64 \
      libgtk-3-0t64 \
      libnspr4 \
      libnss3 \
      libpangocairo-1.0-0 \
      libxcomposite1 \
      libxdamage1 \
      libxfixes3 \
      libxkbcommon0 \
      libxrandr2 \
      libxss1 \
      libxtst6 \
    && ln -snf /usr/share/zoneinfo/$TZ /etc/localtime && echo $TZ > /etc/timezone \
    && rm -rf /var/lib/apt/lists/*

# Dedicated non-root runtime user (UID/GID 10001 avoids collision with ubuntu:1000)
RUN groupadd --gid 10001 yourown \
    && useradd --uid 10001 --gid 10001 --create-home --home-dir /home/yourown --shell /usr/sbin/nologin yourown \
    && mkdir -p /app /data \
    && chown root:root /app && chmod 0755 /app \
    && chown 10001:10001 /data && chmod 0700 /data

WORKDIR /app

# Keep app binaries, dist assets, and node_modules root-owned read-only so UID 10001
# cannot modify code, static allowlist files, or Chromium binaries (A-23 / A-34).
COPY --from=builder --chown=root:root /app/package.json ./package.json
COPY --from=builder --chown=root:root /app/dist ./dist
COPY --from=builder --chown=root:root /app/dist-electron ./dist-electron
COPY --from=builder --chown=root:root /app/node_modules ./node_modules
COPY --chown=root:root scripts/docker-entrypoint.sh /app/scripts/docker-entrypoint.sh

RUN chmod 0755 /app/scripts/docker-entrypoint.sh \
    && mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix

USER 10001:10001

# Do NOT hardcode --no-sandbox (F-02). Host sandbox support is verified empirically on deployment.
ENTRYPOINT ["/usr/bin/tini", "--", "/app/scripts/docker-entrypoint.sh"]
