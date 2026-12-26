# Ubuntu 无头局域网直播网关部署指南

本文档说明如何在 Ubuntu 24.04 服务器上以 Docker 方式部署 `YourOwn Live` 无头局域网直播网关（提供 `/tv`、`/pad`、`/remote` 与独立端口管理后台 `/admin`）。

请在 x86_64 服务器上安装 Docker 和 Docker Compose，下载 [v0.1.26 源码](https://github.com/Gyf0402/yourown-live/archive/refs/tags/v0.1.26.tar.gz) 并解压。在包含 `docker-compose.yml` 的目录中执行部署命令。首次使用且无需迁移桌面数据时，先运行 `sudo install -d -m 0700 -o 10001 -g 10001 /srv/yourown-live-data` 创建数据目录，随后直接按第 4 节启动。

> 下文示例中的 `192.168.1.100`、`192.168.1.0/24`、`/srv/yourown-live-data` 与 `<your-server>` 均为示例占位值，请按实际局域网环境替换。

## 1. 安全边界与数据卷说明

- **双端口物理隔离**：
  - 投屏/看播端口：`<SERVER_LAN_IP>:19527`（仅暴露 `/tv`、`/pad`、`/remote`、`/cast/*`；固定绑定，不自动回退虚拟网卡或顺延跳端口）。
  - 独立管理端口：`<SERVER_LAN_IP>:19528`（仅无头模式且显式配置 16..512 位 `YOUROWN_LIVE_ADMIN_TOKEN` 时启动；桌面端永远不启动）。管理会话 Cookie 严格限制 `HttpOnly; SameSite=Strict; Path=/admin`，不会随普通 `/cast/*` 请求发送。
  - **传输层安全提示**：局域网 HTTP + `ufw` 网段隔离不提供传输层加密，且依据 RFC 6265 §8.5 浏览器 Cookie 不具备端口隔离能力。如需最高安全等级，可将 `YOUROWN_LIVE_ADMIN_BIND=127.0.0.1` 改为回环绑定并通过 SSH 端口转发访问（`ssh -L 19528:127.0.0.1:19528 <your-server>`），或在前端部署受信任 HTTPS 反向代理。
- **防火墙（ufw）**：仅对受信任的局域网网段放行 `19527/tcp` 与 `19528/tcp`。
- **Xvfb 授权保护**：容器入口未开启 `-ac`，每次启动通过 `xauth` 生成仅运行用户 `10001` 可读的 `MIT-MAGIC-COOKIE-1` 授权文件并在退出时清理。
- **数据卷权限与凭据保护**：
  - 宿主机数据目录必须位于仓库外（例如 `/srv/yourown-live-data`），归属容器非 root UID `10001:10001`，权限 `0700`。
  - 注意：Electron 45.3.4 在 Linux 上默认未开启 Cookie 静态加密（`EnableCookieEncryption=0`），`persist:livehub` 中的持久 Cookie 会以受目录权限保护的方式存放，**切勿把 `--password-store=basic` 当作加密手段**，也不要把数据目录提交到 Git 或打包进镜像。
- **单实例排他锁**：容器入口会对 `/data/.gateway.lock` 持有进程生命周期级 `flock -n` 排他锁，禁止多个容器同时挂载同一个可写数据卷。
- **优雅停机与时区**：使用 `tini` + `stop_grace_period: 20s` 确保 `docker compose stop` 时 `SIGTERM` 直达 Electron，等待状态、观看统计、配对设备队列及 Cookie 刷盘完成后退出；`TZ=Asia/Shanghai` 保证每日观看统计口径与桌面端一致。

## 2. 从桌面端迁移原始配置与观看统计

> **重要提示**：必须**完全退出桌面客户端**后再复制原始持久化文件，**不要**把桌面 UI 导出的备份 JSON（带外层 `schema`/`stats` 包装）直接改名放入数据卷。

```bash
# 在 macOS 上确认客户端已退出后复制原始持久化文件（Windows 位于 %APPDATA%\yourown-live\）：
scp "$HOME/Library/Application Support/yourown-live/livehub-state.json" \
    "$HOME/Library/Application Support/yourown-live/livehub-watch-stats.json" \
    <your-server>:/tmp/

# 在 Ubuntu 服务器上创建仓库外受控目录并赋予容器 UID 10001：
sudo mkdir -p /srv/yourown-live-data
sudo cp /tmp/livehub-state.json /tmp/livehub-watch-stats.json /srv/yourown-live-data/
sudo rm -f /tmp/livehub-state.json /tmp/livehub-watch-stats.json
sudo chown -R 10001:10001 /srv/yourown-live-data
sudo chmod 0700 /srv/yourown-live-data
sudo chmod 0600 /srv/yourown-live-data/livehub-*.json
```

## 3. 平台登录态（Cookie）迁移说明

在桌面端「设置中心 → 备份与恢复 → 导出平台 Cookie」导出 JSON。文件含明文登录凭据，请勿分享。导入会整组替换对应平台的 Cookie，请选择以下任一方式导入。

1. **启动导入文件**：放入 `/srv/yourown-live-data/import-auth-cookies.json`（权限 `0600`，属主 `10001:10001`），容器启动导入成功后会自动删除源文件，失败会保留并写日志。
2. **管理后台导入**：登录 `http://<SERVER_LAN_IP>:19528/admin` 上传（鉴权后单独放开 2 MiB 上限，超限返回 `413`）。

各平台登录态在无头直连模式下的实际作用范围：

| 平台 | 作用范围 |
| --- | --- |
| B站 | 高画质 + 直连发弹幕（需 `SESSDATA` 与 `bili_jct`） |
| 斗鱼 | 高画质 + 直连发弹幕（需 `acf_auth` 或 `dy_auth`） |
| 虎牙 | 部分房间高画质（无头直连不支持发弹幕；按 `huya.com` + `yy.com` 整组替换/清理） |
| 抖音 | 仅桌面网页模式生效（直连模式始终走匿名流） |
| 小红书 | 仅桌面网页模式生效（直连模式始终走匿名请求） |

## 4. 启动与防火墙配置

```bash
# 配置环境变量与管理口令（>= 16 位随机字符串）
cat <<'EOF' > .env
YOUROWN_LIVE_DATA_DIR=/srv/yourown-live-data
YOUROWN_LIVE_CAST_BIND=192.168.1.100
YOUROWN_LIVE_CAST_PORT=19527
YOUROWN_LIVE_ADMIN_BIND=192.168.1.100
YOUROWN_LIVE_ADMIN_PORT=19528
YOUROWN_LIVE_ADMIN_TOKEN=<替换为至少16位随机强口令>
EOF
chmod 0600 .env

# 构建并启动
docker compose build
docker compose up -d

# 仅对受信任局域网网段放行
sudo ufw allow from 192.168.1.0/24 to any port 19527 proto tcp comment 'YourOwn Live Cast LAN'
sudo ufw allow from 192.168.1.0/24 to any port 19528 proto tcp comment 'YourOwn Live Admin LAN'
```

## 5. Chromium 沙箱说明

默认镜像**不添加 `--no-sandbox`**，也不放开 `seccomp=unconfined` / `apparmor=unconfined` / `CAP_SYS_ADMIN`。

在 Ubuntu 24.04 LTS（开启 `kernel.apparmor_restrict_unprivileged_userns=1`）+ Docker 实测：
- `cap_drop: [ALL]` + 默认 seccomp 会阻止 `unshare` / `clone`，导致 Chromium SUID 回退报 `chrome-sandbox is not configured correctly`。
- 在 Moby 官方默认 seccomp 之上仅追加 `["clone", "unshare", "chroot"]`（见 [seccomp-chromium.json](../docker/seccomp-chromium.json)），同时保持 `cap_drop: [ALL]`、`docker-default` AppArmor、非 root UID `10001`、root 只读 `/app` 且**保留完整 Chromium Zygote 沙箱**（`NoNewPrivs: 1`、`Seccomp: 2`），无头网关与隐藏 `BrowserWindow({ sandbox: true })` 均可稳定启动运行（`mount`/`umount2`/`setns`/`bpf`/`ptrace`/`kexec` 仍全部禁用）。
