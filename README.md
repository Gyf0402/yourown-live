![YourOwn Live · 五个平台，一个收藏夹。电脑端四分屏界面示例](./docs/screenshots/overview.jpg)

<p align="center">
  <a href="https://github.com/Gyf0402/yourown-live/releases/latest"><b>下载最新版</b></a> · <a href="#快速上手">快速上手</a> · <a href="#多设备看播">平板与投屏</a> · <a href="#使用技巧">使用技巧</a> · <a href="#从源码运行">从源码运行</a>
</p>

**YourOwn Live** 是一款开源直播播放器，支持 Windows 和 macOS（Apple Silicon）。收藏虎牙、斗鱼、B 站、抖音和小红书的主播，打开就知道谁在播。直连模式只看画面和弹幕，少了网页上的礼物特效和推广弹窗。

电脑上最多 **4 路同看**。左边放比赛，右边开二路解说，按一下数字键就能切换声音。中场休息时，留着比赛画面，在旁边刷抖音、逛 B 站。想去沙发上看，还能把直播投到电视上，用手机换台。

> **想在平板上看？** [平板工作台](#多设备看播)已合入主分支，最多可独立播放 3 路直播。v0.1.22 安装包尚未包含这项功能。

## 快速上手

打开 [GitHub Releases](https://github.com/Gyf0402/yourown-live/releases/latest)，在 **Assets** 里选择适合你电脑的文件。Windows 版适用于 64 位 Windows 10 / 11。

| 系统 | 下载文件 | 怎么用 |
| --- | --- | --- |
| Windows 安装版 | `*-win-x64-Setup.exe` | 双击安装，可选目录 |
| Windows 免安装版 | `*-win-x64-Portable.zip` | 解压后运行 `YourOwn Live.exe` |
| macOS（Apple Silicon） | `*-mac-arm64.dmg` | 打开后把应用拖入「应用程序」 |

1. **加主播**。把直播间链接粘贴到左上角，点 `+` 收藏。也可以粘贴抖音、小红书的分享口令，或输入带平台前缀的房间号，如 `hy:660000`。
2. **选画面**。点击侧栏的「开播」隐藏未开播的主播。点主播名开始播放，切到左右双屏，再把另一位主播拖到右侧。
3. **选声音**。按 `1` 独听左边，按 `2` 独听右边。再按一次同一个键取消独听。每一路的音量都能单独调。

<details>
<summary>安装、更新与版本说明</summary>

**Windows** 启动时会检查更新，也可以打开「设置中心」手动检查。收藏、分组、设置和登录状态保存在 `%APPDATA%\yourown-live\`，与程序安装目录分开。

**macOS** 安装包使用临时签名，尚未经过 Apple 公证。首次打开若被拦截，请先核实下载来源，再按「系统设置 → 隐私与安全性」中的提示操作。点击红色按钮或按 `⌘W` 隐藏窗口，点击 Dock 图标重新打开，按 `⌘Q` 退出。更新入口会打开 Releases 页面。

**[v0.1.22](https://github.com/Gyf0402/yourown-live/releases/tag/v0.1.22)** 支持为直播间单独设置播放延迟，也能拖动并锁定醒目留言（SC）按钮。每个分屏会记住按钮位置和锁定状态。界面和弹幕优先使用本机已安装的 MiSans，未安装时使用系统字体。

[全部版本记录](https://github.com/Gyf0402/yourown-live/releases) · [macOS 开发版构建](https://github.com/Gyf0402/yourown-live/actions/workflows/build-macos.yml)

</details>

## 多设备看播

**电视上继续看比赛，平板上另选主播。** 手机控制投到电视的那一路。平板和电脑共用主播库，各自选择播放布局。在平板上换台，电脑和电视的画面照常播放。

![平板选择导播 1+2，手机遥控器选择投到电视的画面 3，可调节音量、画质和弹幕](./docs/screenshots/pad-and-remote.jpg)

让设备连到同一局域网。点击电脑顶栏的电视图标，开启局域网大屏服务。看播期间请保持电脑端运行，其他设备用浏览器即可连接。

- **平板工作台（主分支）**　扫描「Pad 平板工作台」的二维码，打开主播库。选「导播 1+2」后，点下方小窗换主屏，拖动分隔线调整比例。也可以开启触控锁，避免拿起平板时误触。
- **电视投屏**　在电视或盒子的浏览器输入面板里的短地址。核对两边显示的 6 位配对码，在电脑上点「允许接入」，再选择一路直连画面投到电视。
- **手机遥控**　扫描「手机遥控器」的二维码，选择画面或收藏主播。可以换线路、调音量，也能把电视上的弹幕字号调大。

## 使用技巧

### 比赛开了好几场，怎么看关键局？

选顶栏的**导播台**，上面放主画面，下面留 1～3 个小窗。哪场打起来了，点一下小窗就能切到主屏，原来的主屏会移到下方并静音。想让每路画面一样大，切到四分屏即可。

![浅色模式下的导播台，上方是主画面，下方三路直播可点选切换](./docs/screenshots/stage-layout.jpg)

### 解说提前喊出了结果，怎么对齐？

如果解说比比赛快 5 秒，点一下**解说那一路**，在直连模式按 `D`，输入 `5` 并确定。画面、弹幕和醒目留言会一起延后。每个直播间可以单独保存 0～30 秒的额外延迟。

<details>
<summary>查看延迟设置的位置</summary>

![画面顶部的延迟输入框，填写 5 秒后点击确定](./docs/screenshots/playback-delay.jpg)

</details>

### 等下一局时，怎么边看边刷？

切到双屏，在空白分屏里选「边看边刷」，打开抖音、B 站、小红书或任意网页。拖动中线给直播多留一点位置，双击中线恢复比例。把网页静音，就能听到比赛什么时候开始。

<details>
<summary>查看直播与网页同屏截图、操作动图（v0.1.14 实录）</summary>

![左侧直连赛事直播，右侧浏览 B 站首页](./docs/screenshots/watch-and-scroll.png)

**操作演示**　从单屏切到直播和网页同屏，再调整主副屏比例，切换四分屏和浅色主题。

![v0.1.14 桌面端分屏和主题切换演示](./docs/screenshots/demo-preview.gif)

</details>

### 四路同时看一小时，统计里算多久？

打开顶栏的**观看时长统计**。如果四个不同的直播间同时播放一小时，「真实陪伴」记 1 小时，「各路观看总时长」合计 4 小时。排行榜还会单独列出每位主播的主听时长。

<details>
<summary>查看主播陪伴报告（示例数据）</summary>

![观看统计，包括近 14 天趋势、平台占比、活跃时段和主播排行榜](./docs/screenshots/watch-stats.jpg)

可以按今日、近 7 天、近 30 天或全部累计查看。换电脑前，分别导出主播库和观看统计，在新电脑上导入恢复。

</details>

<details>
<summary>主播分组、画质、弹幕和省流设置</summary>

- **主播库**　支持备注、置顶、自定义分组和按分区自动归类。点击侧栏排序按钮可在开播优先、常看优先和自定义顺序之间切换。主播和网页收藏可以用 JSON 导入导出。
- **直连与网页**　直连模式只加载直播画面和弹幕，避开平台网页里的礼物特效和推广弹窗。需要站内互动时切换到网页模式。部分清晰度需要先登录对应平台，具体以直播间提供的选项为准。
- **画质与线路**　支持自动选择最高画质，也能手动切换清晰度和线路。虎牙可在兼容设备上使用 H.265。遇到播放问题，可在设置中心查看硬件解码能力和连接诊断。
- **弹幕**　可选滚屏或迷你聊天流，调整字号、区域、速度和透明度，按关键词或正则表达式屏蔽消息。登录斗鱼或 B 站后，可直接发送弹幕，点选消息再点 `+1` 可跟发。
- **省流**　临时放大一路时，被遮挡的静音分屏会在一段时间后暂停拉流。手动暂停超过 10 秒会保留静帧并断流，继续播放时重新连接。

</details>

<details>
<summary>桌面端快捷键</summary>

| 按键 | 操作 |
| --- | --- |
| `1` ～ `4` | 独听对应分屏，再按一次取消 |
| `M` / `R` | 静音或恢复当前分屏 / 刷新当前分屏 |
| `Tab` | 普通分屏布局下切换焦点 |
| `Space` | 暂停或继续当前直连画面 |
| `D` | 设置当前直连直播间的额外延迟 |
| `Enter` | 在支持的直播间打开弹幕输入框 |
| `F` / 双击画面 | 进入或退出播放器全屏 |
| 滚轮 / `↑` `↓` | 调整当前直连画面的音量 |
| `Esc` | 退出全屏、还原放大画面或关闭弹窗 |
| `Alt+X` / Mac `⌥X` | 静音并隐藏窗口，可在设置里改键 |

</details>

<sub>封面、导播台、平板与遥控器、延迟和统计图使用主分支界面与示例数据。播放画面取自项目已有的演示截图，开播状态和观看记录仅作展示。</sub>

## 从源码运行

<details>
<summary>开发环境、启动命令与打包</summary>

建议使用 Node.js 22.13+ 和 pnpm 11。仓库已包含适用于 Windows x64 的预编译原生模块。Apple Silicon Mac 还需要 Rust、Cargo 和 Xcode 命令行工具（`xcode-select --install`）。

```bash
git clone https://github.com/Gyf0402/yourown-live.git
cd yourown-live
pnpm install --frozen-lockfile

# Apple Silicon Mac 首次运行或修改 Rust 代码后执行
# pnpm build:rust

pnpm dev
```

Windows 也可运行项目根目录下的 `启动YourOwnLive.bat`。使用 `pnpm start` 构建并启动，`pnpm test` 运行测试。在对应系统上执行 `pnpm dist:win` 或 `pnpm dist:mac`，安装包输出到 `release/`。

**技术栈**　桌面端使用 Electron、React、TypeScript 和 Vite。Rust 原生模块 `livehub-core` 通过 napi-rs 接入。播放器使用 mpegts.js 和 hls.js，弹幕由 Canvas 绘制。

</details>

## 贡献者与社区

感谢[所有贡献者](https://github.com/Gyf0402/yourown-live/graphs/contributors)提供代码、测试和反馈。

- [@zhexin233-ui](https://github.com/zhexin233-ui)（[@zhexin233](https://github.com/zhexin233)）贡献了 Apple Silicon 适配与 DMG 打包、直播间播放延迟和平板工作台（[#9](https://github.com/Gyf0402/yourown-live/pull/9)、[#15](https://github.com/Gyf0402/yourown-live/pull/15)、[#16](https://github.com/Gyf0402/yourown-live/pull/16)）。
- [@XZX317568](https://github.com/XZX317568) 改进了虎牙 HEVC 画质、Annex-B FLV 重封装和播放器交互（[#4](https://github.com/Gyf0402/yourown-live/pull/4)、[#5](https://github.com/Gyf0402/yourown-live/pull/5)、[#7](https://github.com/Gyf0402/yourown-live/pull/7)）。
- 感谢 [LINUX DO](https://linux.do) 社区的支持与建议。

## 使用说明与许可

本项目仅供个人学习、技术研究和本地看播使用。直播流与弹幕来自对应平台，局域网投屏和平板播放由运行客户端的电脑转发。请遵守各平台用户协议和相关法律法规。

项目采用 [MIT License](./LICENSE) 开源。欢迎[反馈问题](https://github.com/Gyf0402/yourown-live/issues)或提交 PR。
