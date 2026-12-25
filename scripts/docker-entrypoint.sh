#!/bin/sh
set -eu

DATA_DIR="${YOUROWN_LIVE_USER_DATA:-/data}"
LOCK_FILE="${DATA_DIR}/.gateway.lock"
DISPLAY_NUM="${YOUROWN_LIVE_DISPLAY:-:99}"
DISPLAY_SOCKET="/tmp/.X11-unix/X${DISPLAY_NUM#:}"
XAUTH_FILE="/tmp/.Xauthority.${UID:-10001}"
ELECTRON_PID_FILE="/tmp/electron.pid"
XVFB_PID=""
ELECTRON_PID=""

if [ ! -d "$DATA_DIR" ] || [ ! -w "$DATA_DIR" ]; then
  echo "[entrypoint] 数据目录不存在或不可写: $DATA_DIR" >&2
  exit 1
fi

# Hold a process-lifetime exclusive lock on the mounted volume to prevent
# concurrent container instances from corrupting cookies/state/paired devices (F-20).
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "[entrypoint] 另一容器实例正在占用数据目录锁: $LOCK_FILE" >&2
  exit 1
fi

# Resolve actual Electron binary without triggering runtime downloads.
ELECTRON_BIN="$(/app/node_modules/.bin/electron --version >/dev/null 2>&1 && echo /app/node_modules/.bin/electron || true)"
if [ -z "$ELECTRON_BIN" ]; then
  ELECTRON_DIST_BIN="$(ls -d /app/node_modules/.pnpm/electron@*/node_modules/electron/dist/electron 2>/dev/null | head -n 1 || true)"
  if [ -n "$ELECTRON_DIST_BIN" ] && [ -x "$ELECTRON_DIST_BIN" ]; then
    ELECTRON_BIN="$ELECTRON_DIST_BIN"
  else
    echo "[entrypoint] 未找到可用的 Electron 可执行文件" >&2
    exit 1
  fi
fi

cleanup() {
  if [ -n "$XVFB_PID" ] && kill -0 "$XVFB_PID" 2>/dev/null; then
    kill -TERM "$XVFB_PID" 2>/dev/null || true
    wait "$XVFB_PID" 2>/dev/null || true
  fi
  rm -f "$ELECTRON_PID_FILE" "$XAUTH_FILE"
}

forward_signal() {
  SIG="$1"
  if [ -n "$ELECTRON_PID" ] && kill -0 "$ELECTRON_PID" 2>/dev/null; then
    kill "-$SIG" "$ELECTRON_PID" 2>/dev/null || true
  fi
}

# Install traps BEFORE starting Xvfb/Electron so early signals are always forwarded (A-35).
trap 'forward_signal TERM' TERM
trap 'forward_signal INT' INT
trap cleanup EXIT

# Generate per-start MIT-MAGIC-COOKIE-1 auth file so Xvfb never runs with `-ac` under host network (A-28).
umask 077
rm -f "$DISPLAY_SOCKET" "$ELECTRON_PID_FILE" "$XAUTH_FILE"
touch "$XAUTH_FILE"
chmod 0600 "$XAUTH_FILE"
COOKIE_HEX="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
xauth -f "$XAUTH_FILE" add "$DISPLAY_NUM" . "$COOKIE_HEX"

Xvfb "$DISPLAY_NUM" -screen 0 1280x800x24 -nolisten tcp -auth "$XAUTH_FILE" >/tmp/xvfb.log 2>&1 &
XVFB_PID=$!

i=0
while [ ! -S "$DISPLAY_SOCKET" ]; do
  if ! kill -0 "$XVFB_PID" 2>/dev/null; then
    echo "[entrypoint] Xvfb 启动失败:" >&2
    cat /tmp/xvfb.log >&2 || true
    exit 1
  fi
  i=$((i + 1))
  if [ "$i" -ge 50 ]; then
    echo "[entrypoint] 等待 Xvfb Socket 超时: $DISPLAY_SOCKET" >&2
    exit 1
  fi
  sleep 0.1
done

export DISPLAY="$DISPLAY_NUM"
export XAUTHORITY="$XAUTH_FILE"
export YOUROWN_LIVE_HEADLESS=1
export YOUROWN_LIVE_USER_DATA="$DATA_DIR"

# Pass extra Chromium flags only when explicitly configured (do NOT default to --no-sandbox; see F-02).
EXTRA_ARGS="${YOUROWN_LIVE_ELECTRON_ARGS:-}"
# shellcheck disable=SC2086
"$ELECTRON_BIN" /app --user-data-dir="$DATA_DIR" $EXTRA_ARGS &
ELECTRON_PID=$!
echo "$ELECTRON_PID" > "$ELECTRON_PID_FILE"

# Unconditional wait loop so fast crashes before the loop starts still capture the true exit code (A-35).
EXIT_CODE=0
while true; do
  if wait "$ELECTRON_PID"; then
    EXIT_CODE=0
    break
  else
    STATUS=$?
    if kill -0 "$ELECTRON_PID" 2>/dev/null; then
      continue
    fi
    EXIT_CODE=$STATUS
    break
  fi
done

exit "$EXIT_CODE"
