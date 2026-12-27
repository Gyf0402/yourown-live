import { useCallback, useEffect, useRef, useState } from 'react';
import type { CastServerStatus, PlatformId } from '../shared/types';

interface AdminStatusPayload {
  ok: boolean;
  serverInstanceId: string;
  cast: CastServerStatus;
  qr: { tv: string | null; pad: string | null; remote: string | null };
  channels: Array<{ id: string; platform: PlatformId; roomId: string; name: string; group: string }>;
  panes: Array<{ slotIndex: number; title: string; platform: string | null; channelId: string | null }>;
  authSummary: Array<{
    platform: PlatformId;
    name: string;
    loggedIn: boolean;
    accountHint?: string;
    danmakuReady: boolean;
    scopeNote: string;
  }>;
}

function qrDataUrl(svg: string | null): string | null {
  return svg ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}` : null;
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<{ status: number; data: T }> {
  const resp = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const data = (await resp.json().catch(() => ({}))) as T;
  return { status: resp.status, data };
}

export function AdminApp() {
  const [authChecked, setAuthChecked] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [tokenInput, setTokenInput] = useState('');
  const [loginError, setLoginError] = useState<string | null>(null);
  const [status, setStatus] = useState<AdminStatusPayload | null>(null);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [scaleDraft, setScaleDraft] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const loadStatus = useCallback(async () => {
    const { status: code, data } = await apiJson<AdminStatusPayload & { error?: string }>('/admin/api/status');
    if (code === 401) {
      setAuthenticated(false);
      setStatus(null);
      setScaleDraft(null);
      return;
    }
    if (data.ok) {
      setStatus(data);
    } else {
      setNotice({ kind: 'err', text: data.error || '读取网关状态失败' });
    }
  }, []);

  useEffect(() => {
    void apiJson<{ authenticated?: boolean }>('/admin/api/session').then(({ data }) => {
      setAuthenticated(Boolean(data.authenticated));
      setAuthChecked(true);
      if (data.authenticated) void loadStatus();
    });
  }, [loadStatus]);

  useEffect(() => {
    if (!authenticated) return;
    const timer = window.setInterval(() => void loadStatus(), 5000);
    return () => window.clearInterval(timer);
  }, [authenticated, loadStatus]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setLoginError(null);
    try {
      const { status: code, data } = await apiJson<{ ok?: boolean; error?: string }>('/admin/api/login', {
        method: 'POST',
        body: JSON.stringify({ token: tokenInput }),
      });
      if (code === 200 && data.ok) {
        setTokenInput('');
        setAuthenticated(true);
        setNotice(null);
        await loadStatus();
      } else {
        setLoginError(data.error || '登录失败');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleLogout = async () => {
    await apiJson('/admin/api/logout', { method: 'POST', body: '{}' });
    setAuthenticated(false);
    setStatus(null);
    setScaleDraft(null);
  };

  const handleRefreshQr = async (role: 'pad' | 'remote') => {
    setBusy(true);
    try {
      const { data } = await apiJson<{ ok?: boolean; error?: string }>('/admin/api/qr/refresh', {
        method: 'POST',
        body: JSON.stringify({ role }),
      });
      setNotice(data.ok ? { kind: 'ok', text: `已刷新 ${role === 'pad' ? '平板' : '遥控器'} 配对二维码` } : { kind: 'err', text: data.error || '刷新失败' });
      await loadStatus();
    } finally {
      setBusy(false);
    }
  };

  const handleRespondPairing = async (requestId: string, approve: boolean) => {
    setBusy(true);
    try {
      const { data } = await apiJson<{ ok?: boolean; error?: string }>('/admin/api/pairing/respond', {
        method: 'POST',
        body: JSON.stringify({ requestId, approve }),
      });
      setNotice(data.ok ? { kind: 'ok', text: approve ? '已批准配对请求' : '已拒绝配对请求' } : { kind: 'err', text: data.error || '操作失败' });
      await loadStatus();
    } finally {
      setBusy(false);
    }
  };

  const handleRevoke = async (deviceId: string) => {
    setBusy(true);
    try {
      const { data } = await apiJson<{ ok?: boolean; error?: string }>('/admin/api/devices/revoke', {
        method: 'POST',
        body: JSON.stringify({ deviceId }),
      });
      setNotice(data.ok ? { kind: 'ok', text: '已撤销设备并写入磁盘' } : { kind: 'err', text: data.error || '撤销失败' });
      await loadStatus();
    } finally {
      setBusy(false);
    }
  };

  const handleTvCommand = async (payload: Record<string, unknown>, okText: string) => {
    setBusy(true);
    try {
      const { status: code, data } = await apiJson<{ ok?: boolean; persisted?: boolean; error?: string }>('/admin/api/tv/command', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      const saved = code === 200 && data.ok && data.persisted !== false;
      if (saved) {
        setNotice({ kind: 'ok', text: okText });
      } else {
        setNotice({ kind: 'err', text: data.error || `切换失败 (HTTP ${code})` });
      }
      await loadStatus();
      if (saved && payload.type === 'update-danmaku-prefs') {
        // Keep any edit made while the request was in flight.
        setScaleDraft((current) => current === scaleDraft ? null : current);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleImportCookieFile = async (file: File) => {
    setBusy(true);
    try {
      // Check raw file byte size BEFORE reading into memory (A-36).
      if (file.size > 2 * 1024 * 1024) {
        setNotice({ kind: 'err', text: 'Cookie 文件超出 2 MiB 上限' });
        return;
      }
      const text = await file.text();
      if (new TextEncoder().encode(text).byteLength > 2 * 1024 * 1024) {
        setNotice({ kind: 'err', text: 'Cookie 文件超出 2 MiB（UTF-8 字节）上限' });
        return;
      }
      try {
        JSON.parse(text);
      } catch {
        setNotice({ kind: 'err', text: '文件不是合法 JSON' });
        return;
      }
      const { status: code, data } = await apiJson<{
        ok?: boolean;
        importedCount?: number;
        removedCount?: number;
        skippedCount?: number;
        warnings?: string[];
        error?: string;
      }>('/admin/api/cookies/import', {
        method: 'POST',
        // Send raw JSON text directly without extra wrapper overhead (A-36).
        body: text,
      });
      if (code === 200 && data.ok) {
        const warnText = data.warnings?.length ? `（${data.warnings.join(' ')}）` : '';
        setNotice({
          kind: 'ok',
          text: `导入成功：写入 ${data.importedCount ?? 0} 条，替换旧 Cookie ${data.removedCount ?? 0} 条，跳过 ${data.skippedCount ?? 0} 条 ${warnText}`,
        });
      } else {
        setNotice({ kind: 'err', text: data.error || `导入失败 (HTTP ${code})` });
      }
      await loadStatus();
    } finally {
      setBusy(false);
    }
  };

  const handleClearCookies = async (platform: PlatformId) => {
    setBusy(true);
    try {
      const { data } = await apiJson<{ ok?: boolean; removedCount?: number; error?: string }>('/admin/api/cookies/clear', {
        method: 'POST',
        body: JSON.stringify({ platform }),
      });
      setNotice(data.ok ? { kind: 'ok', text: `已清除 ${platform} 的 ${data.removedCount ?? 0} 条 Cookie` } : { kind: 'err', text: data.error || '清除失败' });
      await loadStatus();
    } finally {
      setBusy(false);
    }
  };

  if (!authChecked) {
    return <div className="login-wrap"><div className="muted">正在连接管理服务…</div></div>;
  }

  if (!authenticated) {
    return (
      <div className="login-wrap">
        <form className="login-card" onSubmit={(e) => void handleLogin(e)}>
          <h1 className="login-title">YourOwn Live 无头网关</h1>
          <p className="login-sub">请输入启动参数中配置的管理员口令（仅局域网受控管理端口）</p>
          <input
            type="password"
            className="input"
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            placeholder="管理员口令"
            autoComplete="current-password"
            style={{ marginBottom: 12 }}
          />
          {loginError && <div className="notice err">{loginError}</div>}
          <button type="submit" className="btn primary" style={{ width: '100%' }} disabled={busy || !tokenInput}>
            {busy ? '验证中…' : '登录管理后台'}
          </button>
        </form>
      </div>
    );
  }

  const cast = status?.cast;
  const scaleValue = scaleDraft ?? String(cast?.tvDanmakuScale ?? 1.45);
  const tvQr = qrDataUrl(status?.qr.tv ?? null);
  const padQr = qrDataUrl(status?.qr.pad ?? null);
  const remoteQr = qrDataUrl(status?.qr.remote ?? null);

  return (
    <div className="admin-shell">
      <div className="topbar">
        <div className="brand">
          <h1>YourOwn Live · 无头网关管理台</h1>
          <small>
            网关 {cast?.listening ? `${cast.bindAddress}:${cast.actualPort}` : '未监听'} · 实例 {status?.serverInstanceId.slice(0, 8) ?? '-'}
          </small>
        </div>
        <div className="btn-row">
          <button className="btn" onClick={() => void loadStatus()} disabled={busy}>刷新状态</button>
          <button className="btn danger" onClick={() => void handleLogout()}>退出登录</button>
        </div>
      </div>

      {notice && <div className={`notice ${notice.kind}`}>{notice.text}</div>}

      {cast && cast.pendingPairings.length > 0 && (
        <div className="card">
          <h2>待审批配对请求 ({cast.pendingPairings.length})</h2>
          {cast.pendingPairings.map((req) => (
            <div key={req.requestId} className="pending-item">
              <div>
                <span className="code-badge">{req.code}</span>
                <span style={{ marginLeft: 10 }}>
                  {req.role.toUpperCase()} · {req.deviceHint} ({req.ip})
                </span>
              </div>
              <div className="btn-row">
                <button className="btn primary" disabled={busy} onClick={() => void handleRespondPairing(req.requestId, true)}>批准</button>
                <button className="btn danger" disabled={busy} onClick={() => void handleRespondPairing(req.requestId, false)}>拒绝</button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="grid-3">
        <div className="card qr-box">
          <h2>TV 大屏入口</h2>
          {tvQr && <img src={tvQr} alt="TV 入口二维码" />}
          <div className="url-mono">{cast?.tvUrl ?? '未就绪'}</div>
        </div>
        <div className="card qr-box">
          <h2>Pad 平板配对</h2>
          {padQr && <img src={padQr} alt="Pad 配对二维码" />}
          <div className="url-mono">{cast?.padPairingUrl ?? '未就绪'}</div>
          <button className="btn" disabled={busy} onClick={() => void handleRefreshQr('pad')}>刷新二维码</button>
        </div>
        <div className="card qr-box">
          <h2>Remote 遥控配对</h2>
          {remoteQr && <img src={remoteQr} alt="Remote 配对二维码" />}
          <div className="url-mono">{cast?.remotePairingUrl ?? '未就绪'}</div>
          <button className="btn" disabled={busy} onClick={() => void handleRefreshQr('remote')}>刷新二维码</button>
        </div>
      </div>

      <div className="grid-2">
        <div className="card">
          <h2>TV 输出控制（经权威状态落盘）</h2>
          <div className="field-row">
            <label>目标槽位</label>
            <select
              className="select"
              style={{ width: 'auto', flex: 1 }}
              value={cast?.targetSlotIndex ?? 0}
              onChange={(e) => void handleTvCommand({ type: 'select-slot', slotIndex: Number(e.target.value) }, '已切换 TV 输出槽位')}
              disabled={busy}
            >
              {(status?.panes ?? []).map((p) => (
                <option key={p.slotIndex} value={p.slotIndex}>
                  槽位 {p.slotIndex + 1} · {p.title}
                </option>
              ))}
            </select>
          </div>
          <div className="field-row">
            <label>快速切台</label>
            <select
              className="select"
              style={{ width: 'auto', flex: 1 }}
              defaultValue=""
              onChange={(e) => {
                const channelId = e.target.value;
                if (!channelId) return;
                void handleTvCommand({ type: 'select-channel', channelId, slotIndex: cast?.targetSlotIndex ?? 0 }, '已切换 TV 频道并落盘');
                e.target.value = '';
              }}
              disabled={busy}
            >
              <option value="">选择收藏频道…</option>
              {(status?.channels ?? []).map((c) => (
                <option key={c.id} value={c.id}>
                  [{c.platform}] {c.name} ({c.roomId})
                </option>
              ))}
            </select>
          </div>
          <div className="field-row">
            <label>TV 弹幕缩放</label>
            <input
              type="number"
              min="0.8"
              max="2.4"
              step="0.05"
              className="input"
              style={{ width: 110 }}
              value={scaleValue}
              onChange={(e) => setScaleDraft(e.target.value)}
            />
            <button
              className="btn"
              disabled={busy}
              onClick={() => void handleTvCommand({ type: 'update-danmaku-prefs', danmakuScale: Number(scaleValue) }, '已保存 TV 弹幕缩放')}
            >
              保存
            </button>
          </div>
        </div>

        <div className="card">
          <h2>已配对设备 ({cast?.pairedDevices.length ?? 0})</h2>
          {!cast?.pairedDevices.length ? (
            <div className="muted">暂无已配对设备</div>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>角色</th>
                  <th>设备</th>
                  <th>状态</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {cast.pairedDevices.map((d) => (
                  <tr key={d.deviceId}>
                    <td>{d.role.toUpperCase()}</td>
                    <td>
                      <div>{d.deviceHint}</div>
                      <div className="muted">{d.ip}</div>
                    </td>
                    <td>
                      <span className={`pill ${d.connected ? 'ok' : 'off'}`}>
                        {d.connected ? '在线' : '离线'}
                      </span>
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <button className="btn danger" disabled={busy} onClick={() => void handleRevoke(d.deviceId)}>撤销</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      <div className="card">
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 10, marginBottom: 12 }}>
          <h2 style={{ margin: 0 }}>平台登录态与 Cookie 迁移（不回传明文 Cookie）</h2>
          <div>
            <button className="btn primary" disabled={busy} onClick={() => fileRef.current?.click()}>
              导入 Cookie JSON 包（上限 2 MiB）
            </button>
            <input
              ref={fileRef}
              type="file"
              accept=".json,application/json"
              style={{ display: 'none' }}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleImportCookieFile(file);
                e.target.value = '';
              }}
            />
          </div>
        </div>
        <p className="muted" style={{ marginTop: 0 }}>
          按平台整组替换；会话 Cookie 无法跨容器重启保留。抖音与小红书直连模式始终走匿名流，不受登录态影响。
        </p>
        <table className="table">
          <thead>
            <tr>
              <th>平台</th>
              <th>登录态</th>
              <th>发弹幕就绪</th>
              <th>作用范围说明</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {(status?.authSummary ?? []).map((item) => (
              <tr key={item.platform}>
                <td>{item.name}</td>
                <td>
                  <span className={`pill ${item.loggedIn ? 'ok' : 'off'}`}>
                    {item.loggedIn ? `已登录${item.accountHint ? ` · ${item.accountHint}` : ''}` : '未登录'}
                  </span>
                </td>
                <td>
                  {item.platform === 'bilibili' || item.platform === 'douyu' ? (
                    <span className={`pill ${item.danmakuReady ? 'ok' : 'warn'}`}>
                      {item.danmakuReady ? '可发送' : '未就绪'}
                    </span>
                  ) : (
                    <span className="muted">—</span>
                  )}
                </td>
                <td className="muted">{item.scopeNote}</td>
                <td style={{ textAlign: 'right' }}>
                  <button className="btn danger" disabled={busy} onClick={() => void handleClearCookies(item.platform)}>
                    清除
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
