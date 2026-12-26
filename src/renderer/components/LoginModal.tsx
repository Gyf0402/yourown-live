import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowUpCircle,
  Copy,
  Download,
  ExternalLink,
  KeyRound,
  RefreshCw,
  Trash2,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import {
  DEFAULT_BOSS_KEY_SHORTCUT,
  PLATFORM_COOKIE_SCOPE_NOTES,
  PLATFORM_LIST,
  formatBossKeyShortcut,
  parseBackupChannels,
} from '../../shared/platforms';
import { sanitizeLayoutPresets } from '../../shared/layout-presets';
import type {
  AppInfo,
  AppUpdateCheckResult,
  AuthStatusMap,
  Channel,
  CoreBenchmarkComparison,
  DiagnosticLogEntry,
  LaunchAtLoginState,
  LayoutPreset,
  PlatformId,
} from '../../shared/types';
import { probeCodecCapabilities } from '../codec-probe';

interface LoginModalProps {
  bossKeyShortcut: string;
  authStatus: AuthStatusMap;
  channels: Channel[];
  layoutPresets: LayoutPreset[];
  customGroups: string[];
  updateInfo: AppUpdateCheckResult | null;
  checkingUpdate: boolean;
  appInfo: AppInfo | null;
  autoDownloadHotUpdate: boolean;
  onAutoDownloadHotUpdateChange: (enabled: boolean) => void;
  onCheckUpdate: () => Promise<AppUpdateCheckResult | null>;
  onOpenUpdateModal: () => void;
  onClose: () => void;
  onUpdateBossKey: (shortcut: string) => Promise<{ ok: boolean; error?: string }>;
  onRefreshAuth: () => Promise<void>;
  onClearPlatformCookies: (platform: PlatformId) => Promise<void>;
  onReloadAllPanes: () => void;
  onImportChannels: (imported: Channel[], importedGroups?: string[]) => Promise<{
    added: number; skipped: number; persisted?: boolean; channels: Channel[];
  }>;
  onImportLayoutPresets: (raw: unknown, latestChannels?: Channel[]) => {
    added: number; skipped: number; limitSkipped: number;
  };
}

type ModalTab = 'auth' | 'backup' | 'diagnostics';

const DECODER_LABELS = { douyu: '斗鱼', bilibili: 'B 站', huya: '虎牙', douyin: '抖音' };
const FALLBACK_LABELS = {
  disabled: '已禁用原生核心',
  'not-found': '未安装原生模块',
  'load-error': '原生模块加载失败',
  partial: '当前模块缺少部分解码能力，已按平台回退',
};

function formatTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function LaunchAtLoginToggle() {
  const [state, setState] = useState<LaunchAtLoginState | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    void window.livehub.getLaunchAtLogin().then(
      result => { if (active) setState(result); },
      () => {
        if (active) setState({ enabled: false, unavailable: true, message: '读取失败，请重新打开设置' });
      },
    );
    return () => { active = false; };
  }, []);

  const handleChange = async (enabled: boolean) => {
    if (!state || state.unavailable || saving) return;
    setSaving(true);
    try {
      setState(await window.livehub.setLaunchAtLogin(enabled));
    } catch {
      setState({ ...state, message: '更改失败，请检查系统启动项设置' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <label className="update-settings-row update-settings-toggle">
      <input type="checkbox" name="launchAtLogin" checked={state?.enabled ?? false}
        disabled={!state || state.unavailable || saving}
        onChange={event => void handleChange(event.target.checked)} />
      <span>开机自启</span>
      {state?.message && <span role="status">{state.message}</span>}
    </label>
  );
}

export function LoginModal({
  bossKeyShortcut,
  authStatus,
  channels,
  layoutPresets,
  customGroups,
  updateInfo,
  checkingUpdate,
  appInfo,
  autoDownloadHotUpdate,
  onAutoDownloadHotUpdateChange,
  onCheckUpdate,
  onOpenUpdateModal,
  onClose,
  onUpdateBossKey,
  onRefreshAuth,
  onClearPlatformCookies,
  onReloadAllPanes,
  onImportChannels,
  onImportLayoutPresets,
}: LoginModalProps) {
  const platform = window.livehub.platform;
  const shortcutLabel = formatBossKeyShortcut(bossKeyShortcut, platform);
  const [activeTab, setActiveTab] = useState<ModalTab>('auth');
  const [shortcutInput, setShortcutInput] = useState(shortcutLabel);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  useEffect(() => {
    setShortcutInput(shortcutLabel);
  }, [shortcutLabel]);
  const [logs, setLogs] = useState<DiagnosticLogEntry[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [importing, setImporting] = useState(false);
  const [cookieTransferring, setCookieTransferring] = useState(false);
  const updateCheckMounted = useRef(false);
  useEffect(() => {
    updateCheckMounted.current = true;
    return () => { updateCheckMounted.current = false; };
  }, []);
  const [benchRunning, setBenchRunning] = useState(false);
  const [benchResult, setBenchResult] = useState<CoreBenchmarkComparison | null>(null);

  const codecInfo = useMemo(() => probeCodecCapabilities(), []);
  const core = appInfo?.rustCore;

  useEffect(() => {
    void onRefreshAuth();
    if (typeof window.livehub.getDiagnostics === 'function') {
      void window.livehub.getDiagnostics().then(setLogs);
    }
    const unsub =
      typeof window.livehub.onDiagnosticLog === 'function'
        ? window.livehub.onDiagnosticLog((entry) => {
            setLogs((prev) => [...prev.slice(-119), entry]);
          })
        : () => {};
    return unsub;
  }, [onRefreshAuth]);

  const handleOpenLogin = (platform: PlatformId) => {
    void window.livehub.openPlatformLogin(platform);
    setStatusMsg('已打开登录窗口，扫码登录成功后会自动同步 Cookie 并刷新对应画质。');
  };

  const handleClearCookies = async (platform: PlatformId) => {
    await onClearPlatformCookies(platform);
    setStatusMsg(`已清理 ${platform} Cookie`);
  };

  const handleSaveShortcut = async () => {
    const trimmed = shortcutInput.trim();
    const accelerator = platform === 'darwin'
      ? trimmed.replace(/\bOption(?=\s*\+)/gi, 'Alt')
      : trimmed;
    const res = await onUpdateBossKey(accelerator);
    if (res.ok) {
      const label = formatBossKeyShortcut(accelerator, platform);
      setShortcutInput(label);
      setStatusMsg(label ? `老板键已更新为 ${label}` : '老板键快捷键已禁用');
    } else {
      setStatusMsg(res.error || '更新失败');
    }
  };

  const handleExportJson = () => {
    const payload = {
      schema: 'yourown-live-backup-v2',
      exportedAt: new Date().toISOString(),
      customGroups,
      channels,
      layoutPresets: sanitizeLayoutPresets(layoutPresets),
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const dateTag = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `yourown-live-backup-${dateTag}.json`;
    a.click();
    URL.revokeObjectURL(url);
    setStatusMsg(`已导出 ${channels.length} 个收藏直播间、${customGroups.length} 个自定义分组和 ${payload.layoutPresets.length} 个看播分组`);
  };

  const handleImportFile = async (file: File) => {
    setImporting(true);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as
        | Channel[]
        | { channels?: Channel[]; customGroups?: string[]; layoutPresets?: unknown };
      const rawChannels = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.channels)
          ? parsed.channels
          : [];
      const rawGroups = !Array.isArray(parsed) && Array.isArray(parsed?.customGroups)
        ? parsed.customGroups.filter((group) => typeof group === 'string')
        : [];
      const rawPresets = Array.isArray(parsed) ? undefined : parsed?.layoutPresets;
      const validChannels = parseBackupChannels(rawChannels);
      if (!validChannels.length && !sanitizeLayoutPresets(rawPresets).length) {
        setStatusMsg('未在文件中找到有效的直播间或看播分组');
        return;
      }
      const res = validChannels.length || rawGroups.length ? await onImportChannels(validChannels, rawGroups) : null;
      const merged = onImportLayoutPresets(rawPresets, res?.channels);
      const skipped = rawChannels.length - validChannels.length + (res?.skipped ?? 0);
      setStatusMsg(
        `直播间新增 ${res?.added ?? 0} 个，跳过 ${skipped} 个。` +
        `看播分组新增 ${merged.added} 个，跳过 ${merged.skipped} 个，超出上限跳过 ${merged.limitSkipped} 个。` +
        (res?.persisted === false ? '正在重试写入磁盘。' : '')
      );
    } catch {
      setStatusMsg('导入失败，请确认文件格式正确后重试');
    } finally {
      setImporting(false);
    }
  };

  const handleExportCookies = async () => {
    setCookieTransferring(true);
    try {
      const res = await window.livehub.exportAuthCookies();
      if (res.cancelled) return;
      if (res.ok) {
        const warnText = res.warnings.length ? `（${res.warnings.join(' ')}）` : '';
        setStatusMsg(
          `已安全导出 ${res.exportedCount ?? 0} 条平台 Cookie（跳过 ${res.skippedCount} 条，权限 0600）${warnText}`
        );
      } else {
        setStatusMsg(`导出 Cookie 失败：${res.error || '未知错误'}`);
      }
    } catch {
      setStatusMsg('导出 Cookie 失败，请重试');
    } finally {
      setCookieTransferring(false);
    }
  };

  const handleImportCookies = async () => {
    setCookieTransferring(true);
    try {
      const res = await window.livehub.importAuthCookies();
      if (res.cancelled) return;
      if (res.ok) {
        await onRefreshAuth();
        const warnText = res.warnings.length ? `（${res.warnings.join(' ')}）` : '';
        setStatusMsg(
          `已导入 ${res.importedCount ?? 0} 条 Cookie（替换旧记录 ${res.removedCount ?? 0} 条，跳过 ${res.skippedCount} 条）${warnText}`
        );
      } else {
        setStatusMsg(`导入 Cookie 失败：${res.error || '未知错误'}`);
      }
    } catch {
      setStatusMsg('导入 Cookie 失败，请重试');
    } finally {
      setCookieTransferring(false);
    }
  };

  const handleCopyLogs = async () => {
    const codecSummary = `MSE H.264:${codecInfo.mseH264 ? '支持' : '不支持'} | MSE HEVC:${codecInfo.mseHevc ? '支持' : '不支持'} | AV1:${codecInfo.av1 ? '支持' : '不支持'}`;
    const header = appInfo
      ? `[环境] YourOwn Live v${appInfo.version} | Electron ${appInfo.electron} | Chrome ${appInfo.chrome} | ${codecSummary}`
      : `[环境] ${codecSummary}`;
    const body = logs
      .map((l) => `[${formatTime(l.ts)}] [${l.level.toUpperCase()}] [${l.source}] ${l.message}`)
      .join('\n');
    const text = body ? `${header}\n${body}` : `${header}\n（暂无诊断日志）`;
    try {
      await navigator.clipboard.writeText(text);
      setStatusMsg('诊断日志已复制到剪贴板');
    } catch {
      setStatusMsg('复制失败');
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card modal-card-wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title">设置中心 · 账号 / 备份 / 诊断</div>
          <button className="mini-btn" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-tabs" role="tablist">
          <button
            type="button"
            className={`modal-tab-btn ${activeTab === 'auth' ? 'active' : ''}`}
            onClick={() => {
              setActiveTab('auth');
              setStatusMsg(null);
            }}
          >
            <KeyRound size={13} />
            <span>账号与快捷键</span>
          </button>
          <button
            type="button"
            className={`modal-tab-btn ${activeTab === 'backup' ? 'active' : ''}`}
            onClick={() => {
              setActiveTab('backup');
              setStatusMsg(null);
            }}
          >
            <Download size={13} />
            <span>备份与恢复</span>
          </button>
          <button
            type="button"
            className={`modal-tab-btn ${activeTab === 'diagnostics' ? 'active' : ''}`}
            onClick={() => {
              setActiveTab('diagnostics');
              setStatusMsg(null);
            }}
          >
            <Activity size={13} />
            <span>连接诊断 ({logs.length})</span>
          </button>
        </div>

        {activeTab === 'auth' && (
          <>
            <div className="platform-login-grid">
              {PLATFORM_LIST.map((p) => {
                const auth = authStatus[p.id];
                return (
                  <div key={p.id} className="login-card">
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 6,
                      }}
                    >
                      <span
                        className="platform-badge"
                        style={{ color: p.color, background: p.bgTint, fontSize: 12 }}
                      >
                        {p.name}
                      </span>
                      <span className={`auth-status-tag ${auth?.loggedIn ? 'online' : 'offline'}`}>
                        {auth?.loggedIn
                          ? `已登录${auth.accountHint ? ` · ${auth.accountHint}` : ''}`
                          : p.id === 'xiaohongshu'
                            ? '未登录 · 游客模式'
                            : '未登录 · 游客画质'}
                      </span>
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: -2 }}>
                      {PLATFORM_COOKIE_SCOPE_NOTES[p.id]}
                      {(p.id === 'bilibili' || p.id === 'douyu') && auth?.loggedIn && (
                        <span> · 弹幕发送：{auth.danmakuAuth?.ready ? '已就绪' : '缺少发送凭据'}</span>
                      )}
                    </div>
                    <div className="login-card-actions">
                      <button
                        className="primary-btn"
                        style={{ flex: 1, height: 29 }}
                        onClick={() => handleOpenLogin(p.id)}
                      >
                        <ExternalLink size={12} />
                        <span>{auth?.loggedIn ? '切换 / 续期登录' : '扫码 / 账号登录'}</span>
                      </button>
                      {auth?.loggedIn && (
                        <button
                          className="icon-btn danger"
                          style={{ height: 29 }}
                          onClick={() => void handleClearCookies(p.id)}
                          title="退出并清理该平台 Cookie"
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <button
                className="icon-btn"
                onClick={() => {
                  onReloadAllPanes();
                  setStatusMsg('已通知所有正在播放的分屏刷新加载最新高画质。');
                }}
              >
                <RefreshCw size={13} />
                <span>立即刷新在播分屏</span>
              </button>
              <button
                className="icon-btn"
                onClick={() =>
                  void onRefreshAuth().then(() => setStatusMsg('已重新检测各平台登录状态。'))
                }
              >
                <span>重新检测登录态</span>
              </button>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 12, color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
                全局老板键：
              </span>
              <input
                className="text-input"
                value={shortcutInput}
                onChange={(e) => setShortcutInput(e.target.value)}
                placeholder={`留空禁用，例如 ${formatBossKeyShortcut(DEFAULT_BOSS_KEY_SHORTCUT, platform)} 或 Ctrl+Shift+H`}
              />
              <button className="primary-btn" onClick={() => void handleSaveShortcut()}>
                应用
              </button>
            </div>

            <LaunchAtLoginToggle />

            <div className="update-settings-row">
              <div className="update-settings-info">
                <span className="update-settings-ver">
                  当前版本 <strong>{appInfo?.version || updateInfo?.currentVersion
                    ? `v${appInfo?.version || updateInfo?.currentVersion}`
                    : '读取中'}</strong>
                </span>
                {appInfo?.isHotUpdated && (
                  <span className="update-settings-badge has-update">热更新 · 基座 v{appInfo.baseVersion}</span>
                )}
                {updateInfo?.hasUpdate && updateInfo.latestVersion ? (
                  <span className="update-settings-badge has-update">
                    发现新版本 v{updateInfo.latestVersion}
                  </span>
                ) : updateInfo?.ok ? (
                  <span className="update-settings-badge up-to-date">已是最新版</span>
                ) : null}
              </div>
              <div className="update-settings-actions">
                {appInfo?.isHotUpdated && (
                  <button type="button" className="icon-btn" onClick={async () => {
                    if (!window.confirm('回退将重启应用并恢复内置版本，确定继续？')) return;
                    const result = await window.livehub.rollbackHotUpdate().catch(() => null);
                    if (!result?.ok) setStatusMsg(result?.error || '无法回退到内置版本');
                  }}>
                    回退内置版
                  </button>
                )}
                {updateInfo?.hasUpdate && (
                  <button
                    type="button"
                    className="primary-btn"
                    style={{ height: 29 }}
                    onClick={onOpenUpdateModal}
                  >
                    <ArrowUpCircle size={13} />
                    <span>查看更新</span>
                  </button>
                )}
                <button
                  type="button"
                  className="icon-btn"
                  style={{ height: 29 }}
                  disabled={checkingUpdate}
                  onClick={() => {
                    void onCheckUpdate().then((res) => {
                      if (!res || !updateCheckMounted.current) return;
                      if (!res.ok) {
                        setStatusMsg(`检查更新失败：${res.error || '网络异常'}`);
                      } else if (res.hasUpdate && res.latestVersion) {
                        setStatusMsg(`发现新版本 v${res.latestVersion}！`);
                        onOpenUpdateModal();
                      } else {
                        setStatusMsg(`当前 v${res.currentVersion} 已是最新版本。`);
                      }
                    });
                  }}
                >
                  <RefreshCw size={12} className={checkingUpdate ? 'spin-icon' : ''} />
                  <span>{checkingUpdate ? '检查中...' : '检查更新'}</span>
                </button>
              </div>
            </div>
            <label className="update-settings-row update-settings-toggle">
              <input type="checkbox" checked={autoDownloadHotUpdate}
                onChange={(event) => onAutoDownloadHotUpdateChange(event.target.checked)} />
              <span>发现热更新时后台静默下载（下次重启生效）</span>
            </label>
            {appInfo?.lastHotUpdateRollback && (
              <div className="update-compat-note" role="status">
                {appInfo.lastHotUpdateRollback.reason === '用户手动回退到内置版本'
                  ? '已手动回退到内置版本。'
                  : `热更新 v${appInfo.lastHotUpdateRollback.fromVersion} 已自动回退到${appInfo.lastHotUpdateRollback.toVersion === 'builtin'
                    ? '内置版本' : ` v${appInfo.lastHotUpdateRollback.toVersion}`}（${appInfo.lastHotUpdateRollback.reason}）。`}
              </div>
            )}

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <button
                className="icon-btn"
                onClick={() => {
                  setActiveTab('backup');
                  setStatusMsg(null);
                }}
              >
                <Download size={13} />
                <span>迁移登录态（导出/导入 Cookie）</span>
              </button>
            </div>

            <div className="info-box">
              <div>• 快捷键：`1`~`4` 切对应分屏独听 · `M` 静音当前屏 · `R` 刷新当前屏 · `Tab` 切焦点 · `Esc` 还原临时放大 · 滚轮调音量。</div>
              <div>• 登录状态保存在本机，供各分屏及斗鱼、B站直连发弹幕使用。</div>
              {appInfo && (
                <div style={{ marginTop: 4, color: 'var(--text-muted)' }}>
                  Electron {appInfo.electron} · Chromium {appInfo.chrome} ·{' '}
                  {appInfo.rustCore?.active
                    ? `Rust Core v${appInfo.rustCore.version || '0.1.0'} 已激活`
                    : 'Node 兼容管线'}{' '}
                  · 数据目录：{appInfo.userDataPath}
                </div>
              )}
            </div>
          </>
        )}

        {activeTab === 'backup' && (
          <div className="modal-section-stack">
            <div className="info-box">
              <div>• 备份包含 <strong>{channels.length}</strong> 个收藏直播间、<strong>{customGroups.length}</strong> 个自定义分组和 <strong>{layoutPresets.length}</strong> 个看播分组。</div>
              <div>• 备份文件包含已保存的网页地址及访问参数，请妥善保管。</div>
              <div>• 导入时会自动合并收藏和看播分组，跳过重复内容，保留已有备注。</div>
            </div>

            <div style={{ display: 'flex', gap: 10 }}>
              <button className="primary-btn" style={{ flex: 1, height: 36 }} onClick={handleExportJson}>
                <Download size={14} />
                <span>导出 JSON 备份</span>
              </button>
              <button
                className="icon-btn"
                style={{ flex: 1, height: 36, borderRadius: 10 }}
                onClick={() => fileInputRef.current?.click()}
                disabled={importing}
              >
                <Upload size={14} />
                <span>{importing ? '正在导入…' : '从 JSON 导入合并'}</span>
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void handleImportFile(file);
                  e.target.value = '';
                }}
              />
            </div>

            <div className="info-box" style={{ marginTop: 10 }}>
              <div style={{ fontWeight: 600, marginBottom: 4 }}>平台登录态迁移（Cookie）</div>
              <div>• 导出/导入仅通过主进程原生文件对话框读写，原始 Cookie 不会经过渲染进程，导出文件权限固定为 <code>0600</code>。</div>
              <div>• 按平台整组替换：导入或清除前会取消对应平台排队/在途弹幕发送并递增身份代次；仅覆盖六大平台域（含虎牙 <code>yy.com</code>），不会删除自由网页或第三方 OAuth Cookie。</div>
              <div>• 会话 Cookie（无过期时间）重启后无法保留，分区（CHIPS）Cookie 会被跳过。B 站/斗鱼支持高画质与直连发弹幕；虎牙仅部分高画质；抖音/小红书直连模式始终走匿名流（Cookie 仅用于桌面网页模式）。</div>
            </div>

            <div style={{ display: 'flex', gap: 10 }}>
              <button
                className="primary-btn"
                style={{ flex: 1, height: 36 }}
                disabled={cookieTransferring || typeof window.livehub.exportAuthCookies !== 'function'}
                onClick={() => void handleExportCookies()}
              >
                <Download size={14} />
                <span>{cookieTransferring ? '处理中…' : '导出平台 Cookie'}</span>
              </button>
              <button
                className="icon-btn"
                style={{ flex: 1, height: 36, borderRadius: 10 }}
                disabled={cookieTransferring || typeof window.livehub.importAuthCookies !== 'function'}
                onClick={() => void handleImportCookies()}
              >
                <Upload size={14} />
                <span>{cookieTransferring ? '处理中…' : '导入平台 Cookie（整组替换）'}</span>
              </button>
            </div>
          </div>
        )}

        {activeTab === 'diagnostics' && (
          <div className="modal-section-stack">
            <div className="diag-codec-grid">
              <div className={`diag-pill ${appInfo?.rustCore?.active ? 'ok' : 'warn'}`}>
                Rust 核心: {appInfo?.rustCore?.active ? `v${appInfo.rustCore.version || '0.1.0'}` : 'Node 回退'}
              </div>
              <div className={`diag-pill ${codecInfo.workerMse ? 'ok' : 'warn'}`}>
                Worker 环境: {codecInfo.workerMse ? '支持' : '主线程'}
              </div>
              <div className={`diag-pill ${codecInfo.mseH264 ? 'ok' : 'bad'}`}>
                MSE H.264: {codecInfo.mseH264 ? '支持' : '不支持'}
              </div>
              <div className={`diag-pill ${codecInfo.mseHevc ? 'ok' : 'warn'}`}>
                HEVC FLV: {codecInfo.mseHevc ? '支持' : '回退 HLS'}
              </div>
              <div className={`diag-pill ${codecInfo.mseAv1 ? 'ok' : 'warn'}`}>
                AV1 FLV: {codecInfo.mseAv1 ? '支持' : '回退 HLS'}
              </div>
              <div className={`diag-pill ${core?.active && !core.fallbackReason ? 'ok' : 'warn'}`}>
                原生弹幕解码 {core ? Object.values(core.decoders).filter(Boolean).length : '–'}/4
              </div>
            </div>

            {core && (
              <div className="info-box">
                <strong>弹幕解码</strong>　{(Object.keys(DECODER_LABELS) as Array<keyof typeof DECODER_LABELS>)
                  .map(key => `${DECODER_LABELS[key]} ${core.decoders[key] ? 'Rust' : 'JS'}`).join('　')}
                {core.addonFile && <div>{core.addonFile} · {core.arch}</div>}
                {core.fallbackReason && <div>{FALLBACK_LABELS[core.fallbackReason]}</div>}
              </div>
            )}

            <div
              className="info-box"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                padding: '9px 12px',
              }}
            >
              <div style={{ fontSize: 11.5, lineHeight: 1.5 }}>
                {benchResult ? (
                  <>
                    <strong>
                      {benchResult.totalPackets.toLocaleString()} 压缩帧 /{' '}
                      {benchResult.decodedMessages.toLocaleString()} 条弹幕：
                    </strong>{' '}
                    {benchResult.rustMs !== null ? (
                      <>
                        Rust <strong>{benchResult.rustMs} ms</strong> vs Node.js{' '}
                        <strong>{benchResult.jsMs} ms</strong>
                        {benchResult.speedup ? `（提速 ${benchResult.speedup}×）` : ''}
                      </>
                    ) : (
                      <>Node.js 耗时 {benchResult.jsMs} ms</>
                    )}
                  </>
                ) : (
                  <span>
                    合成压缩帧微基准（Brotli + Gzip Protobuf + Zlib + STT）：对比 Rust 原生编解码与 Node.js 纯算法吞吐。
                  </span>
                )}
              </div>
              <button
                type="button"
                className="primary-btn"
                style={{ height: 28, flexShrink: 0 }}
                disabled={benchRunning || typeof window.livehub.runCoreBenchmark !== 'function'}
                onClick={() => {
                  if (typeof window.livehub.runCoreBenchmark !== 'function') return;
                  setBenchRunning(true);
                  void window.livehub
                    .runCoreBenchmark(1000)
                    .then((res) => {
                      setBenchResult(res);
                    })
                    .catch((err: unknown) => {
                      setStatusMsg(err instanceof Error ? err.message : '压测执行失败');
                    })
                    .finally(() => {
                      setBenchRunning(false);
                    });
                }}
              >
                <Zap size={12} />
                <span>{benchRunning ? '压测中...' : '协议微基准'}</span>
              </button>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                最近抓流与弹幕连接事件（最多保留 120 条）
              </span>
              <div style={{ display: 'flex', gap: 6 }}>
                <button className="icon-btn" onClick={() => void handleCopyLogs()}>
                  <Copy size={12} />
                  <span>复制</span>
                </button>
                <button
                  className="icon-btn danger"
                  onClick={() => {
                    void window.livehub.clearDiagnostics?.();
                    setLogs([]);
                    setStatusMsg('已清空诊断日志');
                  }}
                >
                  <Trash2 size={12} />
                  <span>清空</span>
                </button>
              </div>
            </div>

            <div className="diag-log-list">
              {logs.length === 0 ? (
                <div className="diag-log-empty">暂无诊断记录</div>
              ) : (
                [...logs].reverse().map((entry) => (
                  <div key={entry.id} className={`diag-log-row level-${entry.level}`}>
                    <span className="diag-log-time">{formatTime(entry.ts)}</span>
                    <span className="diag-log-src">{entry.source}</span>
                    <span className="diag-log-msg">{entry.message}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {statusMsg && (
          <div style={{ fontSize: 12, color: 'var(--success)', fontWeight: 500 }}>{statusMsg}</div>
        )}
      </div>
    </div>
  );
}
