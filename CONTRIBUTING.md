# 参与贡献 YourOwn Live

感谢你关注并愿意参与 **YourOwn Live**！无论是反馈问题、提出建议，还是提交代码和文档改进，都非常欢迎。

为了让大家少走弯路、减少沟通成本，提交 Issue 和 Pull Request 前请花 1 分钟浏览下面的简单约定。

---

## 提交 Issue

- **优先使用表单**：请使用「问题反馈」或「功能建议」模板，一个 Issue 尽量只讨论一件事。
- **提交前先搜索**：先看看已有 Issue（包括已关闭的）是否已有相同问题或讨论。
- **反馈 Bug 时附上关键信息**：
  - 操作系统（Windows / macOS）与当前应用版本
  - 涉及的平台（虎牙 / 斗鱼 / B 站 / 抖音 / 小红书）与模式（直连 / 网页 / 小窗 / 投屏 / Pad）
  - 复现步骤与报错原文（截图或录屏作为补充）
  - 如涉及卡顿、黑屏、弹幕断连，可在「设置中心 → 连接诊断」导出或复制记录，**发布前请务必隐去个人 Cookie、Token 及带凭据的链接**。

---

## 提交 Pull Request

### 1. 小改动直接提，大改动建议先聊一下

- **可直接提 PR**：Bug 修复、细节体验优化、文案/文档修正、补充单元测试。
- **建议先开 Issue 对齐**：较大新功能、主界面布局或快捷键大改、投屏/Pad 局域网协议变更、以及 `crates/livehub-core` 原生层改动。先简单聊下方案可以避免方向冲突或重复劳动。

### 2. 保持 PR 聚焦与可验证

- **一个 PR 聚焦一件事**：尽量把不相关的重构、格式化顺手改动拆开，方便审阅和回滚。
- **接进真实入口并自测**：不要提交暂时无人调用的“备用模块”；UI 或交互改动请在 PR 描述里附截图或录屏，并注明验证的系统环境。
- **欢迎使用 AI 辅助开发**：提交前请亲自通读一遍 diff，确认逻辑简洁、没有冗余代码，并实际跑通主流程。
- **不要提交无关或敏感文件**：请勿提交构建产物（`dist/`、`dist-electron/`、`release/`、`.exe`、`.dmg` 等）、个人 `.env`/Cookie，以及本地编辑器或 AI 工具目录（如 `.workbuddy/`、`.claude/`、`.cursor/`、`.agents/` 等）。

### 3. PR 标题与 Commit 建议

推荐使用清晰的前缀（不强制死板校验，能一眼看懂改动内容即可）：

- `feat:` 新功能
- `fix:` Bug 修复
- `perf:` 性能优化
- `refactor:` 代码重构
- `docs:` 文档更新
- `test:` 测试补充
- `chore:` 构建或杂项维护

---

## 本地开发与自检

环境要求：**Node.js 22.13+**、**pnpm 11**。Apple Silicon Mac 或需要修改 Rust 原生核心 `crates/livehub-core` 时，还需安装 Rust / Cargo。

```bash
# 安装依赖
pnpm install --frozen-lockfile

# 启动开发模式
pnpm dev

# 提交 PR 前请至少跑过构建与测试
pnpm build
pnpm test
```

如果你修改了 `crates/livehub-core/` 下的 Rust 代码，提交前请执行：

```bash
# 编译并同步本机原生模块（或运行 cargo check）
pnpm build:rust
```

PR 提交后，GitHub Actions 会自动运行代码构建、单元测试、产物清洁检查，以及 macOS Apple Silicon 构建校验。
