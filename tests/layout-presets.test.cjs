const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const ts = require('typescript');
const { mergeCastRemoteSettings, VersionedStateAuthority, isSameRemoteStreamTarget } = require('../dist-electron/shared/cast-command.js');
const { buildCanonicalUrl, buildWebRoomId, isSafeChannelId } = require('../dist-electron/shared/platforms.js');
const {
  MAX_LAYOUT_PRESETS, MAX_LAYOUT_PRESET_NAME_LENGTH, LAYOUT_PRESET_VERSION,
  applyImportedLayoutPresets, buildLayoutPresetPlan, captureLayoutPreset, deleteLayoutPreset, matchesLayoutPreset,
  mergeImportedLayoutPresets, normalizeLayoutPresetName, renameLayoutPreset, resolvePresetSlot,
  sanitizeLayoutPresets, sanitizeLayoutPresetsRevision, suggestLayoutPresetName, normalizeWebZoom,
  summarizeLayoutPreset, upsertLayoutPreset, validateLayoutPresetName,
} = require('../dist-electron/shared/layout-presets.js');

function channel(platform, roomId, name, overrides = {}) {
  return {
    id: `${platform}-${roomId}`, platform, roomId, name, url: buildCanonicalUrl(platform, roomId),
    group: '综合', createdAt: 1, ...overrides,
  };
}

const a = channel('huya', '100', '虎牙A');
const b = channel('huya', '200', '虎牙B');
const c = channel('huya', '300', '虎牙C');
const d = channel('douyu', '400', '斗鱼D');
const f = channel('douyu', '600', '斗鱼F');
const channels = [a, b, c, d, f];
const webUrl = `https://www.huya.com/200?token=${'a'.repeat(60)}&p=1#播放器`;
const web = {
  id: 'web-1', name: '比赛页', platform: 'web', roomId: buildWebRoomId(webUrl), url: webUrl,
  group: '网页', createdAt: 1,
};
const order = [3, 0, 1];

function settings(rooms = [b, c, d, f], overrides = {}) {
  return {
    layout: '2x2', globalMuted: false, soloSlotIndex: null, splitRatios: { col: 36, row: 65 },
    panes: Array.from({ length: 4 }, (_, slotIndex) => {
      const room = rooms[slotIndex];
      return {
        slotIndex, channelId: room?.id ?? null, platform: room?.platform ?? null, url: room?.url ?? null,
        title: room?.name ?? `画面 ${slotIndex + 1}`, mode: 'pure', muted: slotIndex !== 0, volume: 0.75,
        fitMode: 'cover', preferredQualityId: 'hd', preferredLineId: 'line1',
      };
    }),
    ...overrides,
  };
}

function capture(source = settings(), options = {}) {
  const result = captureLayoutPreset({
    name: '晚间四屏', settings: source, stageDockOrder: order, channels, now: 100, ...options,
  });
  assert.equal(result.ok, true, result.error);
  return result.preset;
}

function plan(preset, currentSettings = settings([]), options = {}) {
  return buildLayoutPresetPlan({ currentSettings, currentStageDockOrder: [1, 2, 3], preset, channels, ...options });
}

for (const [layout, count] of Object.entries({ '1x1': 1, '1x2': 2, '2x1': 2, '1+2': 3, '2x2': 4, stage: 4 })) {
  test(`${layout} 保存、序列化、解码后恢复可见槽位和分隔比例`, () => {
    const source = settings(undefined, { layout, stageDockCount: 3, stageMainSlotIndex: 2, soloSlotIndex: count - 1 });
    const saved = capture(source);
    assert.equal(saved.version, LAYOUT_PRESET_VERSION);
    assert.deepEqual(saved.slots.map((s) => s.title), ['虎牙B', '虎牙C', '斗鱼D', '斗鱼F'].slice(0, count));
    const [preset] = sanitizeLayoutPresets(JSON.parse(JSON.stringify([saved])));
    const current = settings([a, a, a, a], { globalMuted: true, theme: 'dark', danmakuEnabled: true });
    const restored = plan(preset, current);
    assert.equal(restored.visibleSlotCount, count);
    assert.equal(restored.activeSlotIndex, layout === 'stage' ? 2 : 0);
    assert.deepEqual(restored.invalidatedSlots, [0, 1, 2, 3]);
    assert.equal(restored.fallbackSlotCount, 0);
    assert.equal(restored.settings.layout, layout);
    assert.equal(restored.settings.panes.length, 4);
    assert.equal(restored.settings.soloSlotIndex, count - 1);
    assert.equal(restored.settings.globalMuted, true);
    assert.equal(restored.settings.theme, 'dark');
    assert.equal(restored.settings.danmakuEnabled, true);
    assert.deepEqual(restored.settings.splitRatios, source.splitRatios);
    assert.equal(matchesLayoutPreset(restored.settings, restored.stageDockOrder, preset, channels), true);
    for (let i = 0; i < count; i++) {
      for (const field of ['channelId', 'platform', 'url', 'title', 'mode', 'volume', 'muted', 'fitMode']) {
        assert.equal(restored.settings.panes[i][field], source.panes[i][field]);
      }
    }
    for (let i = count; i < 4; i++) assert.equal(restored.settings.panes[i], current.panes[i]);
    if (layout === 'stage') {
      assert.deepEqual(restored.stageDockOrder, order);
      assert.equal(restored.settings.stageDockCount, 3);
      assert.equal(restored.settings.stageMainSlotIndex, 2);
    }
  });
}

test('隐藏槽位不能单独成组，保留可见空槽位置，独听必须指向非空可见槽', () => {
  const source = settings([null, null, d, f], { layout: '1x2', soloSlotIndex: 3 });
  assert.deepEqual(captureLayoutPreset({ name: '双屏', settings: source, stageDockOrder: [], channels }), {
    ok: false, error: '当前没有正在打开的直播间或网页，无法保存看播分组',
  });
  const preset = capture(settings([null, c, null, f], { soloSlotIndex: 2 }));
  assert.deepEqual(preset.slots.map((s) => s?.title ?? null), [null, c.name, null, f.name]);
  assert.equal(preset.soloSlotIndex, null);
  const restored = plan({ ...preset, soloSlotIndex: 5 }, settings());
  assert.equal(restored.activeSlotIndex, 1);
  assert.equal(restored.settings.soloSlotIndex, null);
  assert.deepEqual(restored.settings.panes[2], {
    slotIndex: 2, channelId: null, platform: null, url: null, title: '画面 3',
    muted: true, mode: 'pure', volume: 1, fitMode: 'contain',
  });
  const two = capture(settings(undefined, { layout: '1x2', soloSlotIndex: 3 }));
  assert.equal(two.soloSlotIndex, null);
  assert.equal(plan({ ...two, soloSlotIndex: 3 }, settings()).settings.soloSlotIndex, null);
});

test('收藏改名、删除、同 ID 复用及频道迁移始终按播放身份解析', () => {
  const preset = capture(settings([b], { layout: '1x1' }));
  const slot = preset.slots[0];
  const renamed = { ...b, name: '新名字', url: b.url + '?from=bookmark' };
  const reused = { ...a, id: b.id };
  const migrated = { ...renamed, id: 'new-id' };
  assert.equal(resolvePresetSlot(slot, [renamed]).title, '新名字');
  assert.equal(resolvePresetSlot(slot, [renamed]).url, renamed.url);
  for (const library of [[], [reused], [{ ...b, platform: 'douyu' }]]) {
    const result = plan(preset, settings([]), { channels: library });
    assert.equal(result.fallbackSlotCount, 1);
    assert.equal(result.settings.panes[0].channelId, null);
    assert.equal(result.settings.panes[0].url, b.url);
    assert.equal(resolvePresetSlot(slot, library).matchedChannel, null);
  }
  assert.equal(resolvePresetSlot(slot, [reused, migrated]).matchedChannel, migrated);
  assert.equal(capture(settings([b]), { channels: [reused, migrated] }).slots[0].channelId, migrated.id);
  const old = { ...b, id: '__proto__' };
  const saved = capture(settings([old]), { channels: [old] });
  const authority = new VersionedStateAuthority({ channels: [old], settings: settings([old], { layoutPresets: [saved] }) });
  const state = authority.getState();
  assert.notEqual(state.channels[0].id, old.id);
  assert.equal(resolvePresetSlot(state.settings.layoutPresets[0].slots[0], state.channels).channelId, state.channels[0].id);
});

test('小红书按有效主播 ID 续接新场次，但不复用旧场次播放偏好', () => {
  const hostId = '6ad62b400000000005007c00';
  const old = channel('xiaohongshu', '570501740524334550', '旧场次', { hostId: hostId.toUpperCase() });
  const next = channel('xiaohongshu', '570576144839352149', '新场次', { id: old.id, hostId });
  old.url += '?xsec_token=oldTok';
  next.url += '?xsec_token=newTok';
  const source = settings([old], { layout: '1x1' });
  const preset = capture(source, { channels: [old] });
  const slot = preset.slots[0];
  assert.equal(slot.hostId, hostId);
  assert.equal(resolvePresetSlot(slot, []).url, old.url);
  const result = plan(preset, source, { channels: [next], castActive: true, castTargetSlotIndex: 0 });
  assert.equal(result.settings.panes[0].url, next.url);
  assert.equal(result.castImpact.toTitle, '新场次');
  assert.deepEqual(result.preservedPlaybackSlots, []);
  assert.equal(matchesLayoutPreset(result.settings, [], preset, [next]), true);
  assert.equal(resolvePresetSlot(slot, [{ ...next, id: 'new-id' }]).channelId, 'new-id');
  for (const missing of [undefined, '', 'bad', '0123456789abcdef']) {
    assert.equal(resolvePresetSlot({ ...slot, hostId: missing }, [next]).usedFallbackSnapshot, true);
    assert.equal(resolvePresetSlot(slot, [{ ...next, hostId: missing }]).usedFallbackSnapshot, true);
  }
});

test('直播域名的自由网页保留完整 URL、缩放与 UA，不误绑直连或相同短 roomId 的网页', () => {
  const source = settings([web], { layout: '1x1' });
  Object.assign(source.panes[0], { webZoom: 'auto', webUserAgentMode: 'mobile', mode: 'full' });
  const captured = capture(source, { channels: [{ ...web, roomId: 'legacy' }] });
  assert.equal(captured.slots[0].roomId, buildWebRoomId(webUrl));
  const [preset] = sanitizeLayoutPresets([captured]);
  const slot = preset.slots[0];
  assert.equal(slot.platform, 'web');
  assert.equal(slot.roomId, buildWebRoomId(webUrl));
  const other = { ...web, url: web.url + '2' };
  assert.equal(resolvePresetSlot(slot, [{ ...b, id: web.id }, other]).channelId, null);
  assert.equal(resolvePresetSlot(slot, [other, { ...web, id: 'new-web' }]).channelId, 'new-web');
  const pane = plan(preset).settings.panes[0];
  assert.equal(pane.platform, 'web');
  assert.equal(pane.url, webUrl);
  assert.equal(pane.webZoom, 'auto');
  assert.equal(pane.webUserAgentMode, 'mobile');
  assert.equal(matchesLayoutPreset(settings([other], { layout: '1x1' }), [], preset, [web]), false);
});

test('只为同槽同房同模式保留清晰度和线路，弹幕继承与显式关闭分别恢复', () => {
  const source = settings();
  source.panes[1].danmakuEnabled = false;
  source.panes[2].mode = 'full';
  const preset = capture(source);
  for (const slot of preset.slots) {
    assert.ok(!('preferredQualityId' in slot));
    assert.ok(!('preferredLineId' in slot));
  }
  const current = settings([a, c, d, f]);
  current.panes[0].channelId = b.id;
  current.panes[1].channelId = null;
  current.panes[3].danmakuEnabled = true;
  const result = plan(preset, current);
  assert.deepEqual(result.preservedPlaybackSlots, [1, 3]);
  for (const [i, pane] of result.settings.panes.entries()) {
    assert.equal(pane.preferredQualityId, i % 2 ? 'hd' : undefined);
    assert.equal(pane.preferredLineId, i % 2 ? 'line1' : undefined);
    assert.equal(pane.danmakuEnabled, i === 1 ? false : undefined);
  }
  assert.equal(current.panes[0].preferredLineId, 'line1');
});

test('只对可见的投屏目标换房或清空提示确认，同房切模式、隐藏及未投屏不提示', () => {
  const source = settings([b, null, d], { layout: '1+2' });
  source.panes[2].mode = 'full';
  const preset = capture(source);
  const current = settings([a, c, d, f]);
  const impact = (castTargetSlotIndex, castActive = true) => plan(preset, current, { castActive, castTargetSlotIndex }).castImpact;
  assert.deepEqual(impact(0), { affected: true, slotIndex: 0, fromTitle: a.name, toTitle: b.name });
  assert.deepEqual(impact(1), { affected: true, slotIndex: 1, fromTitle: c.name, toTitle: null });
  assert.equal(impact(2), null);
  assert.equal(impact(3), null);
  assert.equal(impact(0, false), null);
});

test('当前画面只比较可见房间、空槽位置和有效分隔轴，容差为一个百分点', () => {
  for (const [layout, axes] of Object.entries({
    '1x1': [], '1x2': ['col'], '2x1': ['row'], '1+2': ['col', 'row'], '2x2': ['col', 'row'], stage: ['row'],
  })) {
    const current = settings(undefined, { layout, stageMainSlotIndex: 2 });
    const preset = capture(current);
    Object.assign(current.panes[0], { volume: 0, muted: true, title: '临时名', preferredQualityId: 'sd', preferredLineId: 'line2' });
    current.soloSlotIndex = 0;
    for (const axis of ['col', 'row']) {
      for (const delta of [-2, -1, 1, 2]) {
        current.splitRatios[axis] = preset.splitRatios[axis] + delta;
        assert.equal(matchesLayoutPreset(current, order, preset, channels), Math.abs(delta) <= 1 || !axes.includes(axis));
      }
      current.splitRatios[axis] = preset.splitRatios[axis];
    }
    if (layout === 'stage') {
      assert.equal(matchesLayoutPreset(current, [0, 3, 1], preset, channels), false);
      assert.equal(matchesLayoutPreset({ ...current, stageMainSlotIndex: 1 }, order, preset, channels), false);
      assert.equal(matchesLayoutPreset({ ...current, stageDockCount: 2 }, order, preset, channels), false);
    }
    current.panes[0].url = a.url;
    assert.equal(matchesLayoutPreset(current, order, preset, channels), false);
  }
  const two = capture(settings([b], { layout: '1x2' }));
  assert.equal(matchesLayoutPreset(settings([b, null, d], { layout: '1x2' }), [], two, channels), true);
  assert.equal(matchesLayoutPreset(settings([b, c], { layout: '1x2' }), [], two, channels), false);
  assert.equal(matchesLayoutPreset(settings([b], { layout: '2x1' }), [], two, channels), false);
});

test('摘要跟随收藏改名，只有每个直播槽都有可信状态时才提供开播计数', () => {
  const library = [b, c, d, web];
  const preset = capture(settings(library, { layout: 'stage', stageMainSlotIndex: 2 }), { channels: library });
  const updated = [b, c, { ...d, name: '主屏新名' }, web];
  const statuses = {
    [b.id]: { status: 'live', checkedAt: 1 }, [c.id]: { status: 'offline', checkedAt: 1 },
    [d.id]: { status: 'replay', checkedAt: 1 },
  };
  assert.deepEqual(summarizeLayoutPreset(preset, updated, statuses), {
    titles: [b.name, c.name, '主屏新名', web.name], stageMainTitle: '主屏新名',
    roomCount: 4, webCount: 1, liveCount: 2, liveTotal: 3,
  });
  for (const state of [
    undefined, { status: 'unknown' }, { status: 'live', stale: true }, { status: 'bad' },
    { status: 'live', roomId: b.roomId, checkedAt: 1 },
  ]) {
    const summary = summarizeLayoutPreset(preset, updated, { ...statuses, [c.id]: state });
    assert.equal(summary.liveCount, undefined);
    assert.equal(summary.liveTotal, undefined);
  }
  assert.equal(summarizeLayoutPreset(preset, [b, d, web], statuses).liveCount, undefined);
  assert.equal(summarizeLayoutPreset(capture(settings([web])), [web], {}).liveTotal, undefined);
});

test('损坏分组和无效槽位独立降级，限制长度并修正导播台结构、比例和播放偏好', () => {
  const base = capture();
  const slot = base.slots[0];
  const bad = { ...base, slots: [null, {}, { platform: 'web', url: 'javascript:alert(1)' }, { platform: 'invalid' }] };
  const stage = {
    ...base, id: '__proto__', layout: 'stage', stageDockCount: 0, stageMainSlotIndex: 3,
    stageDockOrder: [3, 0, 2, 1, 1], splitRatios: { row: 3, col: 120 }, soloSlotIndex: 1,
    slots: [{ ...slot, volume: -1, danmakuEnabled: 1, fitMode: 'bad', mode: 'bad', muted: 'true' }, null, slot],
  };
  const partial = {
    ...base, splitRatios: { row: 120, col: 2 },
    slots: [
      { ...slot, url: 'file:///bad', volume: 9 },
      { ...slot, roomId: 'bad rid', url: 'bad url' },
      { ...web, title: web.name, webZoom: 99, webUserAgentMode: 'invalid' },
    ],
  };
  const raw = [
    null, false, 'bad', {}, { ...base, layout: '__proto__' }, { ...base, version: 2 }, { ...base, slots: {} },
    bad, stage, partial, { ...base, layout: 'stage', stageDockCount: 99, splitRatios: { row: 90 } },
  ];
  const result = sanitizeLayoutPresets(raw);
  assert.equal(result.length, 3);
  assert.equal(new Set(result.map((p) => p.id)).size, 3);
  assert.ok(result.every((p) => isSafeChannelId(p.id)));
  const [small, normal, large] = result;
  assert.deepEqual(small.splitRatios, { col: 80, row: 45 });
  assert.equal(small.stageDockCount, 1);
  assert.equal(small.stageMainSlotIndex, 0);
  assert.deepEqual(small.stageDockOrder, [1]);
  assert.equal(small.slots.length, 2);
  assert.equal(small.soloSlotIndex, null);
  const cleaned = small.slots[0];
  assert.equal(cleaned.volume, 0);
  assert.equal(cleaned.danmakuEnabled, undefined);
  assert.equal(cleaned.mode, 'pure');
  assert.equal(cleaned.fitMode, 'contain');
  assert.equal(cleaned.muted, false);
  assert.deepEqual(normal.splitRatios, { col: 20, row: 80 });
  assert.equal(normal.slots[0].url, b.url);
  assert.equal(normal.slots[0].volume, 2);
  assert.equal(sanitizeLayoutPresets([{ ...base, slots: [{ ...slot, volume: 1.75 }] }])[0].slots[0].volume, 1.75);
  assert.equal(normal.slots[1], null);
  assert.equal(normal.slots[2].webZoom, 1.5);
  assert.equal(normal.slots[2].webUserAgentMode, undefined);
  assert.equal(normal.slots[3], null);
  assert.equal(large.splitRatios.row, 85);
  assert.equal(large.stageDockCount, 81);
  assert.deepEqual(sanitizeLayoutPresets({}), []);
  assert.equal(sanitizeLayoutPresets(Array(35).fill(base)).length, MAX_LAYOUT_PRESETS);
  for (const url of ['file:///abc', 'data:text/plain,test', 'https://', 'ftp://site.test/', 'www.huya.com/200']) {
    assert.deepEqual(sanitizeLayoutPresets([{ ...base, slots: [{ ...web, url }] }]), []);
  }
});

test('名称校验、覆盖排除和建议序号遵守 24 字符上限，导播台建议名以主屏开头', () => {
  const preset = capture(settings(), { name: '  Team   A  ' });
  assert.equal(preset.name, 'Team A');
  assert.deepEqual(validateLayoutPresetName('team a', [preset], preset.id), { ok: true, name: 'team a' });
  const duplicate = validateLayoutPresetName(' TEAM a ', [preset]);
  assert.equal(duplicate.reason, 'duplicate');
  assert.equal(duplicate.duplicatePresetId, preset.id);
  assert.equal(validateLayoutPresetName('  ', []).reason, 'empty');
  const long = '看'.repeat(MAX_LAYOUT_PRESET_NAME_LENGTH);
  assert.equal(validateLayoutPresetName(long + '看', []).reason, 'too-long');
  assert.equal(normalizeLayoutPresetName(' ' + long + '看'), long);
  const source = settings([b, c, d], { layout: 'stage', stageMainSlotIndex: 2 });
  const name = suggestLayoutPresetName(source, order, channels, []);
  assert.equal(name, '斗鱼D / 虎牙B / 虎牙C');
  assert.equal(suggestLayoutPresetName(source, order, channels, [{ ...preset, name }]), name + ' (2)');
  const single = settings([b], { layout: '1x1' });
  assert.equal(suggestLayoutPresetName(single, [], [{ ...b, name: long }], [{ ...preset, name: long }]),
    long.slice(0, 20) + ' (2)');
});

test('增删改只在成功时递增分组修订号，按最近编辑优先，满额仍能覆盖', () => {
  for (const invalid of [null, undefined, NaN, Infinity, 3.2, -1, '7', Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(sanitizeLayoutPresetsRevision(invalid), 0);
  }
  assert.equal(sanitizeLayoutPresetsRevision(7), 7);
  const first = capture();
  const second = capture(settings(), { name: '第二组', now: 101 });
  const initial = settings();
  const two = upsertLayoutPreset(upsertLayoutPreset(initial, first), second);
  assert.equal(initial.layoutPresets, undefined);
  assert.equal(two.layoutPresetsRevision, 2);
  assert.deepEqual(two.layoutPresets, [second, first]);
  assert.equal(renameLayoutPreset(two, first.id, second.name), two);
  const renamed = renameLayoutPreset(two, first.id, '重命名', 102);
  assert.deepEqual(renamed.layoutPresets[0], { ...first, name: '重命名', updatedAt: 102 });
  assert.equal(renamed.layoutPresetsRevision, 3);
  const removed = deleteLayoutPreset(renamed, second.id);
  assert.equal(removed.layoutPresetsRevision, 4);
  assert.equal(deleteLayoutPreset(removed, second.id), removed);
  const full = settings([], { layoutPresets: Array.from({ length: 30 }, (_, i) => ({ ...first, id: `id-${i}`, name: `组${i}` })) });
  assert.equal(upsertLayoutPreset(full, second), full);
  const overwritten = upsertLayoutPreset(full, { ...second, id: 'id-7' });
  assert.equal(overwritten.layoutPresets.length, 30);
  assert.equal(overwritten.layoutPresets[0].createdAt, first.createdAt);
  assert.equal(overwritten.layoutPresets[0].name, second.name);
});

test('分组修订号独立于全局版本，缺失字段不能清空，删除最后一组后旧快照不能复活', () => {
  const preset = capture();
  const saved = upsertLayoutPreset(settings(), preset);
  const authority = new VersionedStateAuthority({ channels, settings: saved });
  const send = (next) => authority.acceptDesktopSnapshot({ ...authority.getState(), settings: next });
  const old = send({ ...settings(), layoutPresets: [], layoutPresetsRevision: 0, sidebarCollapsed: true });
  assert.equal(old.reconciledStale, true);
  assert.equal(old.state.settings.sidebarCollapsed, true);
  assert.deepEqual(old.state.settings.layoutPresets, [preset]);
  for (const legacy of [settings(), settings([], { layoutPresetsRevision: 99 })]) {
    const result = send(legacy);
    assert.equal(result.reconciledStale, true);
    assert.deepEqual(result.state.settings.layoutPresets, [preset]);
    assert.equal(result.state.settings.layoutPresetsRevision, 1);
  }
  const deleted = send(deleteLayoutPreset(saved, preset.id));
  assert.equal(deleted.reconciledStale, false);
  assert.deepEqual(deleted.state.settings.layoutPresets, []);
  assert.equal(deleted.state.settings.layoutPresetsRevision, 2);
  const delayed = send(saved);
  assert.equal(delayed.reconciledStale, true);
  assert.deepEqual(delayed.state.settings.layoutPresets, []);
  assert.equal(delayed.state.settings.layoutPresetsRevision, 2);
});

test('遥控调音量与桌面写分组交错，两侧都保留另一侧的更新', () => {
  const preset = capture();
  const saved = upsertLayoutPreset(settings(), preset);
  const authority = new VersionedStateAuthority({ channels, settings: saved });
  const prior = authority.getState();
  const edited = renameLayoutPreset(saved, preset.id, '新名称', 200);
  const cmd = { type: 'set-volume', slotIndex: 1, volume: 0.2 };
  const remote = authority.applyRemoteCommand(cmd);
  assert.equal(remote.changed, true);
  assert.deepEqual(remote.state.settings.layoutPresets, [preset]);
  const merged = mergeCastRemoteSettings(edited, remote.state.settings, cmd);
  const accepted = authority.acceptDesktopSnapshot({ ...prior, settings: edited });
  assert.equal(accepted.reconciledStale, true);
  for (const updated of [merged, accepted.state.settings]) {
    assert.equal(updated.panes[1].volume, 0.2);
    assert.equal(updated.layoutPresets[0].name, '新名称');
    assert.equal(updated.layoutPresetsRevision, 2);
  }
});

test('导入兼容 v1 缺字段，按恢复内容去重，冲突 ID 换发，同名不同内容加序号并重新绑定收藏', () => {
  const first = capture(settings([b], { layout: '1x1' }));
  const v1 = { schema: 'yourown-live-backup-v1', channels };
  assert.deepEqual(mergeImportedLayoutPresets([first], v1.layoutPresets, channels), {
    presets: [first], added: 0, skipped: 0, limitSkipped: 0,
  });
  const other = capture(settings([c], { layout: '1x1' }));
  const library = [{ ...a, id: c.id }, { ...c, id: 'migrated' }, b];
  const differentPreferences = { ...other, slots: [{ ...other.slots[0], muted: true }] };
  const v2 = { schema: 'yourown-live-backup-v2', layoutPresets: [
    { ...first, name: '旧名称', id: 'other', slots: [{ ...first.slots[0], channelId: null, title: '旧标题' }] },
    other, differentPreferences, { ...other, splitRatios: { col: 30, row: 40 } }, null,
  ] };
  const result = mergeImportedLayoutPresets([first], v2.layoutPresets, library, 100);
  assert.equal(result.added, 2);
  assert.equal(result.skipped, 3);
  assert.equal(result.limitSkipped, 0);
  assert.equal(new Set(result.presets.map((p) => p.id)).size, 3);
  assert.deepEqual(result.presets.map((p) => p.name), ['晚间四屏', '晚间四屏 (2)', '晚间四屏 (3)']);
  assert.equal(result.presets[1].slots[0].channelId, 'migrated');
  assert.equal(other.slots[0].channelId, c.id);
  assert.equal(mergeImportedLayoutPresets([], [other], [a]).presets[0].slots[0].channelId, null);
});

test('导入逐条计数，已有分组和前置重复项不会挤掉剩余名额', () => {
  const first = capture(settings([b], { layout: '1x1' }));
  const incoming = Array.from({ length: 32 }, (_, i) =>
    capture(settings([channel('douyu', String(1000 + i), `直播${i}`)], { layout: '1x1' })));
  const result = mergeImportedLayoutPresets([first], [...Array(31).fill(first), ...incoming], channels, 200);
  assert.equal(result.presets[0], first);
  assert.equal(result.presets.length, 30);
  assert.equal(result.added, 29);
  assert.equal(result.skipped, 31);
  assert.equal(result.limitSkipped, 3);
});

test('收藏链接与房号冲突或网页协议非法时，不能用收藏覆盖有效快照', () => {
  const source = settings([b, web], { layout: '1x2' });
  const preset = capture(source, { channels: [b, web] });
  const damaged = [{ ...b, url: c.url }, { ...web, url: 'file:///bad', roomId: webUrl }];
  const result = plan(preset, source, { channels: damaged, castActive: true, castTargetSlotIndex: 0 });
  assert.equal(result.fallbackSlotCount, 2);
  assert.equal(result.settings.panes[0].url, b.url);
  assert.equal(result.settings.panes[1].url, webUrl);
  assert.equal(result.castImpact, null);
  assert.equal(matchesLayoutPreset(result.settings, [], preset, damaged), true);
  const raw = { ...preset, slots: [
    { ...preset.slots[0], platform: 'bilibili', url: 'bad' },
    { ...preset.slots[0], url: 'https://www.huya.com/a%20b' },
  ] };
  const [clean] = sanitizeLayoutPresets([raw]);
  assert.equal(clean.slots[0].url, 'https://live.bilibili.com/200');
  assert.equal(clean.slots[1].url, b.url);
  assert.deepEqual(sanitizeLayoutPresets([clean]), [clean]);
});

test('网页缺省缩放和 UA 与显式默认值去重，连续空白不会让建议名再次重名', () => {
  const source = settings([web], { layout: '1x1' });
  const preset = capture(source);
  Object.assign(source.panes[0], { webZoom: 'auto', webUserAgentMode: 'desktop' });
  assert.equal(mergeImportedLayoutPresets([preset], [capture(source)], []).skipped, 1);
  const existing = ['Team A', 'Team A (2)'].map((name) => ({ ...preset, name }));
  source.panes[0].title = 'Team    A';
  assert.equal(suggestLayoutPresetName(source, [], [], existing), 'Team A (3)');
});

test('应用看播分组与遥控调音量并发时，保存新房间且保留遥控实际修改的声音字段', () => {
  const initial = settings([a]);
  const preset = capture(settings([b]));
  preset.slots[0].muted = true;
  for (const volumes of [[0], [0.3], [0.3, 0]]) {
    const authority = new VersionedStateAuthority({ settings: initial, channels });
    const prior = authority.getState();
    const desktop = plan(preset, initial).settings;
    let expected = desktop;
    for (const volume of volumes) {
      const cmd = { type: 'set-volume', slotIndex: 0, volume };
      const remote = authority.applyRemoteCommand(cmd);
      expected = mergeCastRemoteSettings(expected, remote.state.settings, cmd);
    }
    const saved = authority.acceptDesktopSnapshot({ ...prior, settings: desktop }).state.settings;
    assert.deepEqual(saved.panes, expected.panes);
    assert.equal(saved.panes[0].url, b.url);
    assert.equal(saved.panes[0].muted, volumes[0] === 0);
  }
});

test('整批导入看播分组只递增一次修订号，重复、无效、超限和旧备份不触发写入', () => {
  const before = settings([], { layoutPresetsRevision: 9 });
  const first = capture(settings([b]));
  const second = capture(settings([c]));
  const migrated = { ...b, id: 'new-b' };
  const library = [migrated, c];
  const result = applyImportedLayoutPresets(before, [first, second, first], library, 200);
  assert.equal(result.added, 2);
  assert.equal(result.skipped, 1);
  assert.equal(result.settings.layoutPresetsRevision, 10);
  assert.equal(result.settings.layoutPresets[0].slots[0].channelId, migrated.id);
  assert.equal(before.layoutPresets, undefined);
  for (const raw of [undefined, [], [null], [first, second]]) {
    assert.equal(applyImportedLayoutPresets(result.settings, raw, library).settings, result.settings);
  }
  const full = { ...before, layoutPresets: sanitizeLayoutPresets(Array(MAX_LAYOUT_PRESETS).fill(first)) };
  const limited = applyImportedLayoutPresets(full, [second], library);
  assert.equal(limited.settings, full);
  assert.equal(limited.limitSkipped, 1);
  const authority = new VersionedStateAuthority({ channels: library, settings: before });
  authority.acceptDesktopSnapshot({ channels: library, settings: result.settings });
  const stale = authority.acceptDesktopSnapshot({ channels: library, settings: { ...before, layoutPresets: [] } });
  assert.equal(stale.state.settings.layoutPresets.length, 2);
});

test('审计回归：畸形频道不抛错、重名自动去重、保留路径词拒绝、小红书签名保留、遥控局部偏好不回退新房间', () => {
  // F-01 & F-05: 畸形频道（url 为 null/undefined 或非对象）不会导致解析或匹配抛错
  const source = settings([b], { layout: '1x1' });
  const preset = capture(source, { channels: [] });
  const malformedChannels = [null, { ...web, url: null }, { ...web, url: undefined }, { id: 'bad', platform: 'huya' }, b];
  assert.equal(resolvePresetSlot(preset.slots[0], malformedChannels).channelId, b.id);
  assert.equal(matchesLayoutPreset(source, [], preset, malformedChannels), true);
  assert.deepEqual(summarizeLayoutPreset(preset, malformedChannels).titles, [b.name]);

  // F-02: 存档内出现同名看播分组时，清洗自动补齐唯一序号，避免后续更新被重名校验锁死
  const dupSanitized = sanitizeLayoutPresets([preset, { ...preset, id: 'preset-other' }]);
  assert.equal(dupSanitized.length, 2);
  assert.notEqual(dupSanitized[0].name.toLowerCase(), dupSanitized[1].name.toLowerCase());
  assert.equal(validateLayoutPresetName(dupSanitized[0].name, dupSanitized, dupSanitized[0].id).ok, true);
  assert.equal(validateLayoutPresetName(dupSanitized[1].name, dupSanitized, dupSanitized[1].id).ok, true);
  const duplicateIds = sanitizeLayoutPresets([{ ...preset, id: 'stable-id' }, { ...preset, id: 'stable-id' }]);
  assert.equal(duplicateIds.length, 2);
  assert.notEqual(duplicateIds[0].id, duplicateIds[1].id);

  // F-03: 斗鱼保留路径词 directory/topic 不能被当成合法直播间房号放行，但有效房号与直播广场仍可放行
  assert.equal(sanitizeLayoutPresets([{ version: 1, name: '坏斗鱼1', layout: '1x1', slots: [{ platform: 'douyu', roomId: 'directory' }] }]).length, 0);
  assert.equal(sanitizeLayoutPresets([{ version: 1, name: '坏斗鱼2', layout: '1x1', slots: [{ platform: 'douyu', roomId: 'topic' }] }]).length, 0);
  assert.equal(sanitizeLayoutPresets([{ ...preset, slots: [{ ...preset.slots[0], roomId: 'directory', url: 'https://www.douyu.com/?rid=directory' }] }]).length, 0);
  assert.equal(sanitizeLayoutPresets([{ version: 1, name: '小红书广场', layout: '1x1', slots: [{ platform: 'xiaohongshu', roomId: 'home' }] }]).length, 1);

  // F-06: 小红书同场次收藏缺少 xsec_token 时，保留快照中的有效签名链接
  const hostId = '6ad62b400000000005007c00';
  const roomId = '570501740524334550';
  const signedUrl = `${buildCanonicalUrl('xiaohongshu', roomId)}?xsec_token=valid_sig`;
  const bareChannel = { ...a, id: 'xhs-1', platform: 'xiaohongshu', roomId, url: buildCanonicalUrl('xiaohongshu', roomId), name: '小红书主播', hostId };
  const signedPreset = capture(settings([{ ...bareChannel, url: signedUrl }], { layout: '1x1' }), { channels: [] });
  const resolvedSigned = resolvePresetSlot(signedPreset.slots[0], [bareChannel]);
  assert.equal(resolvedSigned.channelId, bareChannel.id);
  assert.equal(resolvedSigned.url, signedUrl);

  // F-04: 应用看播分组与遥控 toggle-mute / toggle-danmaku / select-line / select-quality 并发时不回退旧房间
  for (const cmd of [
    { type: 'toggle-mute', slotIndex: 0 },
    { type: 'toggle-danmaku', slotIndex: 0 },
    { type: 'select-line', slotIndex: 0, lineId: 'old-room-line' },
    { type: 'select-quality', slotIndex: 0, qualityId: 'old-room-q' },
  ]) {
    const initial = settings([a, b], { layout: '1x2', danmakuEnabled: true });
    const nextPreset = capture(settings([c, d], { layout: '1x2' }));
    const auth = new VersionedStateAuthority({ channels, settings: initial });
    const prior = auth.getState();
    const applied = plan(nextPreset, initial).settings;
    auth.applyRemoteCommand(cmd);
    const merged = auth.acceptDesktopSnapshot({ ...prior, settings: applied }).state.settings;
    assert.equal(merged.panes[0].url, c.url, `${cmd.type} 不应把新分组槽位回退为旧房间`);
    if (cmd.type === 'select-line') assert.equal(merged.panes[0].preferredLineId, undefined);
    if (cmd.type === 'select-quality') assert.equal(merged.panes[0].preferredQualityId, undefined);
    if (cmd.type === 'toggle-mute') assert.equal(merged.panes[0].muted, true);
    if (cmd.type === 'toggle-danmaku') assert.equal(merged.panes[0].danmakuEnabled, false);
  }
});

test('审计回归：播放目标比较、网页规范化与 webZoom 边界', () => {
  assert.equal(isSameRemoteStreamTarget({ mode: 'pure', platform: 'huya', url: 'https://www.huya.com/200?a=1' }, { mode: 'pure', platform: 'huya', url: b.url }), true);
  assert.equal(isSameRemoteStreamTarget({ mode: 'full', platform: 'huya', url: b.url }, { mode: 'pure', platform: 'huya', url: b.url }), false);
  assert.equal(isSameRemoteStreamTarget({ mode: 'pure', platform: 'huya', url: b.url }, { mode: 'pure', platform: 'huya', url: c.url }), false);
  assert.equal(isSameRemoteStreamTarget({ mode: 'pure', platform: 'web', url: 'https://EXAMPLE.test/' }, { mode: 'pure', platform: 'web', url: 'https://example.test' }), true);
  assert.equal(isSameRemoteStreamTarget({ mode: 'pure', platform: 'web', url: 'https://example.test/?a=1' }, { mode: 'pure', platform: 'web', url: 'https://example.test/?a=2' }), false);
  assert.equal(isSameRemoteStreamTarget({ mode: 'pure', platform: 'web', url: '' }, { mode: 'pure', platform: 'web', url: 'https://example.test' }), false);
  assert.equal(normalizeWebZoom('auto'), 'auto');
  assert.equal(normalizeWebZoom(0), 0.35);
  assert.equal(normalizeWebZoom(0.376), 0.4);
  assert.equal(normalizeWebZoom(99), 1.5);
  assert.equal(normalizeWebZoom(NaN), undefined);
});

test('审计回归：签名 token、导入 hostId 和修订号饱和保护', () => {
  const hostId = '6ad62b400000000005007c00';
  const roomId = '570501740524334550';
  const signed = `${buildCanonicalUrl('xiaohongshu', roomId)}?xsec_token=valid_sig`;
  const unsigned = `${buildCanonicalUrl('xiaohongshu', roomId)}?xsec_token=%20`;
  const xhs = { ...a, id: 'xhs-new', platform: 'xiaohongshu', roomId, url: buildCanonicalUrl('xiaohongshu', roomId), hostId };
  const snap = { ...capture(settings([{ ...xhs, url: signed }], { layout: '1x1' }), { channels: [] }), name: '签名组' };
  const imported = mergeImportedLayoutPresets([], [snap], [xhs]);
  assert.equal(imported.presets[0].slots[0].channelId, xhs.id);
  assert.equal(imported.presets[0].slots[0].hostId, hostId);
  const noHostChannel = { ...xhs, id: 'xhs-no-host', hostId: undefined };
  const staleHost = { ...snap, slots: [{ ...snap.slots[0], hostId: 'stale-host' }] };
  const rebound = mergeImportedLayoutPresets([], [staleHost], [noHostChannel]);
  assert.equal(rebound.presets[0].slots[0].channelId, noHostChannel.id);
  assert.equal(rebound.presets[0].slots[0].hostId, undefined);
  const sameSigned = mergeImportedLayoutPresets([], [snap, { ...snap, id: 'same-signature', name: '另名' }], [xhs]);
  assert.equal(sameSigned.added, 1);
  const differentSigned = mergeImportedLayoutPresets([], [snap, { ...snap, id: 'different-signature', name: '另名', slots: [{ ...snap.slots[0], url: `${buildCanonicalUrl('xiaohongshu', roomId)}?xsec_token=other_sig` }] }], []);
  assert.equal(differentSigned.added, 2);
  const blank = { ...snap, name: '空签名', slots: [{ ...snap.slots[0], url: unsigned }] };
  assert.equal(resolvePresetSlot(blank.slots[0], [xhs]).url, xhs.url);
  assert.equal(sanitizeLayoutPresetsRevision(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER - 1024);
  const saturated = upsertLayoutPreset(settings([], { layoutPresetsRevision: Number.MAX_SAFE_INTEGER }), capture(settings([b]), { name: '饱和' }));
  assert.equal(saturated.layoutPresetsRevision, Number.MAX_SAFE_INTEGER - 1023);
});

test('审计回归：select-channel 不覆盖桌面局部偏好，toggle-mute 保护 solo', () => {
  const initial = settings([a], { layout: '1x1', soloSlotIndex: 0 });
  const auth = new VersionedStateAuthority({ channels: [a, b], settings: initial });
  const prior = auth.getState();
  auth.applyRemoteCommand({ type: 'select-channel', slotIndex: 0, channelId: b.id });
  const stale = { ...prior, settings: { ...prior.settings, panes: prior.settings.panes.map((p, i) => i === 0 ? ({ ...p, volume: 0.23, muted: true, mode: 'full', danmakuEnabled: false }) : p) } };
  const merged = auth.acceptDesktopSnapshot(stale).state.settings;
  assert.equal(merged.panes[0].url, b.url);
  assert.equal(merged.panes[0].volume, 0.23);
  assert.equal(merged.panes[0].muted, true);
  assert.equal(merged.panes[0].mode, 'full');
  const soloAuth = new VersionedStateAuthority({ channels: [a], settings: settings([a], { layout: '1x1', soloSlotIndex: 0 }) });
  const soloPrior = soloAuth.getState();
  soloAuth.applyRemoteCommand({ type: 'toggle-mute', slotIndex: 0 });
  const soloMerged = soloAuth.acceptDesktopSnapshot(soloPrior).state.settings;
  assert.equal(soloMerged.soloSlotIndex, null);
});

test('审计回归：full 模式同场签名 URL 保持 webview 连续，实际 URL 变化不保留线路', () => {
  const hostId = '6ad62b400000000005007c00';
  const roomId = '570501740524334550';
  const currentUrl = `${buildCanonicalUrl('xiaohongshu', roomId)}?xsec_token=current_sig`;
  const xhs = { ...a, id: 'xhs-full', platform: 'xiaohongshu', roomId, url: buildCanonicalUrl('xiaohongshu', roomId), hostId };
  const current = settings([{ ...xhs, url: currentUrl }], { layout: '1x1' });
  current.panes[0].mode = 'full';
  current.panes[0].preferredLineId = 'line-old';
  const preset = capture(settings([{ ...xhs, url: buildCanonicalUrl('xiaohongshu', roomId) }], { layout: '1x1' }), { channels: [] });
  preset.slots[0].mode = 'full';
  const restored = buildLayoutPresetPlan({ currentSettings: current, currentStageDockOrder: [], preset, channels: [xhs] });
  assert.equal(restored.settings.panes[0].url, currentUrl);
  assert.deepEqual(restored.preservedPlaybackSlots, [0]);
  preset.slots[0].url = `${buildCanonicalUrl('xiaohongshu', '570501740524334551')}?xsec_token=other`;
  preset.slots[0].roomId = '570501740524334551';
  const changed = buildLayoutPresetPlan({ currentSettings: current, currentStageDockOrder: [], preset, channels: [] });
  assert.equal(changed.preservedPlaybackSlots.includes(0), false);
});

const repoRoot = path.resolve(__dirname, '..');

function loadTsxModule(relativePath, replacements = {}, globals = {}) {
  const file = path.join(repoRoot, 'src', relativePath);
  const localRequire = createRequire(file);
  const mod = { exports: {} };
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    fileName: file,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  });
  const scopedRequire = (id) => {
    if (Object.hasOwn(replacements, id)) return replacements[id];
    if (id.startsWith('../shared/') || id.startsWith('../../shared/')) {
      return require(path.join(repoRoot, 'dist-electron', 'shared', path.basename(id) + '.js'));
    }
    return localRequire(id);
  };
  new Function('require', 'module', 'exports', ...Object.keys(globals), outputText)(
    scopedRequire,
    mod,
    mod.exports,
    ...Object.values(globals)
  );
  return mod.exports;
}

function collectElements(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectElements(item, pred, out);
    return out;
  }
  if (pred(node)) out.push(node);
  if (node.props && node.props.children !== undefined) {
    collectElements(node.props.children, pred, out);
  }
  return out;
}

function createComponentHarness() {
  let hookIdx = 0;
  const states = [];
  const refs = [];
  const memos = [];
  const effects = [];
  const layoutEffects = [];
  let dirty = false;

  const depsChanged = (prev, next) =>
    !prev || !next || prev.length !== next.length || next.some((d, idx) => !Object.is(d, prev[idx]));

  const hooks = {
    memo: (fn) => fn,
    useState: (init) => {
      const i = hookIdx++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      return [
        states[i],
        (next) => {
          const value = typeof next === 'function' ? next(states[i]) : next;
          if (!Object.is(states[i], value)) {
            states[i] = value;
            dirty = true;
          }
        },
      ];
    },
    useRef: (init) => {
      const i = hookIdx++;
      if (!(i in refs)) refs[i] = { current: init };
      return refs[i];
    },
    useMemo: (fn, deps) => {
      const i = hookIdx++;
      if (!(i in memos) || depsChanged(memos[i].deps, deps)) {
        memos[i] = { value: fn(), deps };
      }
      return memos[i].value;
    },
    useCallback: (fn, deps) => {
      const i = hookIdx++;
      if (!(i in memos) || depsChanged(memos[i].deps, deps)) {
        memos[i] = { value: fn, deps };
      }
      return memos[i].value;
    },
    useLayoutEffect: (fn, deps) => {
      const i = hookIdx++;
      const prev = layoutEffects[i];
      if (!prev || depsChanged(prev.deps, deps)) {
        layoutEffects[i] = { fn, deps, cleanup: prev?.cleanup, pending: true };
      }
    },
    useEffect: (fn, deps) => {
      const i = hookIdx++;
      const prev = effects[i];
      if (!prev || depsChanged(prev.deps, deps)) {
        effects[i] = { fn, deps, cleanup: prev?.cleanup, pending: true };
      }
    },
  };

  function runEffectList(list) {
    for (const entry of list) {
      if (!entry || !entry.pending) continue;
      entry.pending = false;
      if (typeof entry.cleanup === 'function') entry.cleanup();
      const cleanup = entry.fn();
      entry.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
    }
  }

  function render(Component, props, onTree) {
    let tree = null;
    for (let pass = 0; pass < 12; pass++) {
      dirty = false;
      hookIdx = 0;
      tree = Component(props);
      if (onTree) onTree(tree);
      runEffectList(layoutEffects);
      runEffectList(effects);
      if (!dirty) break;
    }
    return tree;
  }

  function unmount() {
    for (const list of [layoutEffects, effects]) {
      for (const entry of list) {
        if (typeof entry?.cleanup === 'function') entry.cleanup();
        if (entry) entry.cleanup = undefined;
      }
    }
  }

  return { hooks, render, unmount };
}

function makeFakeWebview(initialUrl) {
  let currentUrl = initialUrl;
  let zoom = 1;
  const listeners = new Map();
  const loadCalls = [];
  const mutedCalls = [];
  return {
    loadCalls,
    mutedCalls,
    setUrl(url) {
      currentUrl = url;
    },
    getURL() {
      return currentUrl;
    },
    loadURL(url) {
      loadCalls.push(url);
      currentUrl = url;
      return Promise.resolve();
    },
    setAudioMuted(muted) {
      mutedCalls.push(muted);
    },
    getZoomFactor() {
      return zoom;
    },
    setZoomFactor(z) {
      zoom = z;
    },
    canGoBack() {
      return false;
    },
    canGoForward() {
      return false;
    },
    getWebContentsId() {
      return 42;
    },
    insertCSS() {
      return Promise.resolve();
    },
    send() {},
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    emit(type, payload = {}) {
      for (const fn of [...(listeners.get(type) ?? [])]) {
        fn(payload);
      }
    },
  };
}

function makeBaseLivePaneProps(overrides = {}) {
  const noop = () => {};
  return {
    pane: {
      slotIndex: 0,
      channelId: 'ch-0',
      url: 'https://live.bilibili.com/3001',
      platform: 'bilibili',
      title: '测试直播间',
      muted: false,
      mode: 'pure',
      volume: 0.8,
      fitMode: 'contain',
    },
    isActive: true,
    isMaximized: false,
    isHiddenByMaximize: false,
    isMiniTarget: false,
    isHiddenByMini: false,
    isPlayerFullscreen: false,
    effectiveMuted: false,
    isPlatformLoggedIn: false,
    platformReloadEpoch: 0,
    isObscured: false,
    canMaximize: false,
    bossHidden: false,
    authStatus: {
      huya: { loggedIn: false },
      bilibili: { loggedIn: false },
      douyu: { loggedIn: false },
      douyin: { loggedIn: false },
      xiaohongshu: { loggedIn: false },
    },
    reloadEpochs: { huya: 0, bilibili: 0, douyu: 0, douyin: 0, xiaohongshu: 0 },
    slotReloadTick: 0,
    channelOptions: [],
    webviewPreloadPath: '/fake/preload.js',
    autoHighestQuality: true,
    hideGiftEffects: true,
    danmakuEnabled: false,
    danmakuArea: 'half',
    danmakuOpacity: 0.85,
    danmakuFontSize: 18,
    danmakuSpeed: 'normal',
    danmakuMode: 'scroll',
    danmakuBlockKeywords: [],
    danmakuShowSuperChat: true,
    globalMuted: false,
    isSolo: false,
    hasSolo: false,
    onSelectPane: noop,
    onToggleMaximize: noop,
    onToggleFullscreen: noop,
    onWebviewHtmlFullscreenChange: noop,
    onDetectedCategory: noop,
    onBookmarkFromPane: noop,
    getPaneNavigationGeneration: () => 1,
    onLoadUrlInPane: noop,
    onLoadChannelInPane: noop,
    onSelectChannelId: noop,
    onToggleMute: noop,
    onToggleSolo: noop,
    onToggleMode: noop,
    onUpdateTitle: noop,
    onUpdatePanePrefs: noop,
    onChangeRoomPlaybackDelay: noop,
    onClearPane: noop,
    onSwapPanes: noop,
    onLoginPlatform: noop,
    onChangeDanmakuArea: noop,
    onChangeDanmakuOpacity: noop,
    onChangeDanmakuFontSize: noop,
    onChangeDanmakuSpeed: noop,
    onChangeDanmakuMode: noop,
    onChangeDanmakuBlockKeywords: noop,
    onChangeDanmakuShowSuperChat: noop,
    ...overrides,
  };
}

test('PR#24 回归1a：LivePane 同槽同房恢复不重新拉流、不中断播放，真实换房与未完成解析正常重拉', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const harness = createComponentHarness();
  const DirectPlayerStub = () => null;
  const resolveCalls = [];
  const pendingResolvers = [];

  const fakeWindow = {
    innerWidth: 1280,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    addEventListener: () => {},
    removeEventListener: () => {},
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    livehub: {
      resolveStream: (req) => {
        resolveCalls.push(req);
        return new Promise((resolve) => {
          pendingResolvers.push({ req, resolve });
        });
      },
      startDanmaku: () => Promise.resolve(),
      stopDanmaku: () => Promise.resolve(),
    },
  };

  const { LivePane } = loadTsxModule(
    'renderer/components/LivePane.tsx',
    {
      react: harness.hooks,
      '../codec-probe': { getClientFlvCodecCapabilities: () => ['avc'], supportsMseHevc: () => false },
      '../watch-stats-tracker': { watchStatsTracker: { clearSlot: () => {}, updateSlot: () => {} } },
      '../playback/usePlaybackLease': {
        usePlaybackLease: () => ({ leaseId: null, granted: true, waiting: false, blockedReason: null }),
      },
      './DirectPlayer': { DirectPlayer: DirectPlayerStub },
      './MiniWindowControls': { MiniWindowControls: () => null },
    },
    {
      window: fakeWindow,
      document: { querySelector: () => null, addEventListener: () => {}, removeEventListener: () => {} },
    }
  );

  let navGen = 1;
  let props = makeBaseLivePaneProps({
    getPaneNavigationGeneration: () => navGen,
  });

  // 1) Initial load of room 3001
  let tree = harness.render(LivePane, props);
  t.mock.timers.tick(80);
  assert.equal(resolveCalls.length, 1);
  assert.equal(resolveCalls[0].roomId, '3001');

  // Resolve room 3001 stream
  pendingResolvers.shift().resolve({
    ok: true,
    platform: 'bilibili',
    roomId: '3001',
    status: 'live',
    referer: 'https://live.bilibili.com/',
    flvUrl: 'https://stream.test/3001/v1.flv',
    qualities: [{ id: '1080', label: '原画', active: true }],
    lines: [{ id: 'l1', label: '线路1', active: true }],
  });
  await Promise.resolve();
  tree = harness.render(LivePane, props);
  let players = collectElements(tree, (el) => el.type === DirectPlayerStub);
  assert.equal(players.length, 1);
  assert.equal(players[0].props.flvUrl, 'https://stream.test/3001/v1.flv');
  const initialReloadToken = players[0].props.reloadToken;

  // 2) Same-slot same-room preset restore (navigationGeneration bumps 1 -> 2, volume changes 0.8 -> 0.4)
  navGen = 2;
  props = { ...props, pane: { ...props.pane, volume: 0.4 } };
  tree = harness.render(LivePane, props);
  t.mock.timers.tick(200);
  assert.equal(resolveCalls.length, 1, '同槽同房恢复不应重新触发 resolveStream');
  players = collectElements(tree, (el) => el.type === DirectPlayerStub);
  assert.equal(players.length, 1, '同槽同房恢复应保持 DirectPlayer 挂载');
  assert.equal(players[0].props.reloadToken, initialReloadToken, '同槽同房恢复不应递增 reloadToken');
  assert.equal(players[0].props.flvUrl, 'https://stream.test/3001/v1.flv');
  assert.equal(players[0].props.volume, 0.4);

  // 3) Real source change to room 3002 (navigationGeneration bumps 2 -> 3)
  navGen = 3;
  props = {
    ...props,
    pane: { ...props.pane, channelId: 'ch-2', url: 'https://live.bilibili.com/3002', title: '新直播间' },
  };
  tree = harness.render(LivePane, props);
  players = collectElements(tree, (el) => el.type === DirectPlayerStub);
  assert.equal(players.length, 0, '真实切房应先卸载旧流播放器');
  t.mock.timers.tick(80);
  assert.equal(resolveCalls.length, 2, '真实切房应重新拉取新房间流地址');
  assert.equal(resolveCalls[1].roomId, '3002');

  // 4) If preset restore happens while room 3002 is still resolving (not yet ok), re-extract under new generation
  navGen = 4;
  tree = harness.render(LivePane, props);
  t.mock.timers.tick(80);
  assert.equal(resolveCalls.length, 3, '未解析完成时遇到同房恢复应按新代次重拉，避免永久卡住');
  // Stale gen=3 resolution must be ignored, gen=4 resolution applies
  pendingResolvers.shift().resolve({
    ok: true,
    platform: 'bilibili',
    roomId: '3002',
    status: 'live',
    referer: '',
    flvUrl: 'https://stream.test/3002/stale.flv',
    qualities: [],
    lines: [],
  });
  await Promise.resolve();
  tree = harness.render(LivePane, props);
  assert.equal(collectElements(tree, (el) => el.type === DirectPlayerStub).length, 0);

  pendingResolvers.shift().resolve({
    ok: true,
    platform: 'bilibili',
    roomId: '3002',
    status: 'live',
    referer: '',
    flvUrl: 'https://stream.test/3002/fresh.flv',
    qualities: [],
    lines: [],
  });
  await Promise.resolve();
  tree = harness.render(LivePane, props);
  players = collectElements(tree, (el) => el.type === DirectPlayerStub);
  assert.equal(players.length, 1);
  assert.equal(players[0].props.flvUrl, 'https://stream.test/3002/fresh.flv');
  harness.unmount();
});

test('PR#24 回归1b：DirectPlayer 同房恢复导航代次变化不销毁重建 FLV 播放器，真实换源才重建', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const harness = createComponentHarness();
  let createCount = 0;
  let destroyCount = 0;
  const fakeMpegts = {
    isSupported: () => true,
    Events: { ERROR: 'error', MEDIA_INFO: 'media_info', STATISTICS_INFO: 'stats' },
    createPlayer: () => {
      createCount++;
      return {
        on: () => {},
        attachMediaElement: () => {},
        load: () => {},
        play: () => Promise.resolve(),
        pause: () => {},
        unload: () => {},
        detachMediaElement: () => {},
        destroy: () => { destroyCount++; },
      };
    },
  };
  const fakeVideo = {
    muted: false,
    volume: 1,
    paused: false,
    playbackRate: 1,
    currentTime: 0,
    readyState: 4,
    buffered: { length: 0 },
    play: () => Promise.resolve(),
    pause: () => {},
    load: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    removeAttribute: () => {},
    setAttribute: () => {},
  };
  const fakeWindow = {
    innerWidth: 1280,
    location: { origin: 'https://app.test' },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (id) => clearInterval(id),
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const { DirectPlayer } = loadTsxModule(
    'renderer/components/DirectPlayer.tsx',
    {
      react: harness.hooks,
      'react-dom': { createPortal: (x) => x },
      'mpegts.js': fakeMpegts,
      'hls.js': { isSupported: () => false, Events: {} },
      '../player/douyu-flv-loader': { createDouyuFlvLoader: () => {} },
      '../player/huya-hevc-loader': { createHuyaHevcLoader: () => {} },
      './DanmakuOverlay': { DanmakuOverlay: () => null },
      './DanmakuSettingsPopover': { DanmakuSettingsPopover: () => null },
      './VolumeBoostPopover': { VolumeBoostPopover: () => null, VolumeBoostConfirmDialog: () => null },
      './SuperChatPanel': { SuperChatPanel: () => null },
    },
    {
      window: fakeWindow,
      document: { querySelector: () => null, addEventListener: () => {}, removeEventListener: () => {}, hidden: false },
    }
  );

  const attachVideoRef = (tree) => {
    const videos = collectElements(tree, (el) => el.type === 'video');
    for (const v of videos) {
      if (v.props?.ref && typeof v.props.ref === 'object') v.props.ref.current = fakeVideo;
    }
  };

  let navGen = 1;
  const baseProps = {
    slotIndex: 0,
    platform: 'bilibili',
    roomId: '3001',
    streamKey: 'bilibili:3001',
    flvUrl: 'https://stream.test/3001/v1.flv',
    muted: false,
    volume: 0.8,
    reloadToken: 1,
    navigationGeneration: navGen,
    getNavigationGeneration: () => navGen,
    onToggleMute: () => {},
    onReload: () => {},
    onChangeVolume: () => {},
  };

  harness.render(DirectPlayer, baseProps, attachVideoRef);
  assert.equal(createCount, 1);
  assert.equal(destroyCount, 0);

  // Same-room preset restore bumps navigationGeneration without changing stream source
  navGen = 2;
  harness.render(DirectPlayer, { ...baseProps, navigationGeneration: navGen, volume: 0.5 }, attachVideoRef);
  assert.equal(createCount, 1, '同房恢复导航代次变化不应重建 mpegts 播放器');
  assert.equal(destroyCount, 0, '同房恢复导航代次变化不应销毁正在播放的 FLV 实例');

  // Real source reload/switch increments reloadToken and updates flvUrl
  navGen = 3;
  harness.render(
    DirectPlayer,
    { ...baseProps, navigationGeneration: navGen, reloadToken: 2, flvUrl: 'https://stream.test/3002/v2.flv', streamKey: 'bilibili:3002', roomId: '3002' },
    attachVideoRef
  );
  assert.equal(destroyCount, 1, '真实换源应销毁旧 FLV 实例');
  assert.equal(createCount, 2, '真实换源应创建新 FLV 实例');
  harness.unmount();
});

test('PR#24 回归2：恢复相同网页时加载遮罩不卡死，仅在实际导航或切换 UA 时重置加载状态', () => {
  const harness = createComponentHarness();
  const fakeWindow = {
    innerWidth: 1280,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    addEventListener: () => {},
    removeEventListener: () => {},
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    livehub: {
      registerFreeWebContents: () => Promise.resolve(),
      wakeWebview: () => Promise.resolve(),
      stopDanmaku: () => Promise.resolve(),
    },
  };

  const { LivePane } = loadTsxModule(
    'renderer/components/LivePane.tsx',
    {
      react: harness.hooks,
      '../codec-probe': { getClientFlvCodecCapabilities: () => ['avc'], supportsMseHevc: () => false },
      '../watch-stats-tracker': { watchStatsTracker: { clearSlot: () => {}, updateSlot: () => {} } },
      '../playback/usePlaybackLease': {
        usePlaybackLease: () => ({ leaseId: null, granted: true, waiting: false, blockedReason: null }),
      },
      './DirectPlayer': { DirectPlayer: () => null },
      './MiniWindowControls': { MiniWindowControls: () => null },
    },
    {
      window: fakeWindow,
      document: { querySelector: () => null, addEventListener: () => {}, removeEventListener: () => {} },
    }
  );

  // 2a) Free-Web pane: same entry URL already loaded -> preset restore keeps loading bar hidden and domReady intact
  let webview = makeFakeWebview('https://example.com/');
  let lastWebviewKey = null;
  const attachWebviewRef = (tree) => {
    const els = collectElements(tree, (el) => el.type === 'webview');
    if (els.length > 0) {
      if (lastWebviewKey !== null && els[0].key !== lastWebviewKey) {
        webview = makeFakeWebview(els[0].props.src);
      }
      lastWebviewKey = els[0].key;
      if (typeof els[0].props?.ref === 'function') els[0].props.ref(webview);
    }
  };

  let navGen = 1;
  let props = makeBaseLivePaneProps({
    getPaneNavigationGeneration: () => navGen,
    pane: {
      slotIndex: 0,
      channelId: 'web-1',
      url: 'https://example.com/',
      platform: 'web',
      title: '示例网页',
      muted: false,
      mode: 'pure',
      volume: 1,
      webUserAgentMode: 'desktop',
    },
  });

  let tree = harness.render(LivePane, props, attachWebviewRef);
  assert.equal(collectElements(tree, (el) => el.props?.className === 'web-loading-bar').length, 1);

  webview.emit('dom-ready');
  webview.emit('did-finish-load');
  tree = harness.render(LivePane, props, attachWebviewRef);
  assert.equal(collectElements(tree, (el) => el.props?.className === 'web-loading-bar').length, 0);

  // Restore preset with SAME URL and SAME UA mode (no navigation occurs, no new dom-ready)
  navGen = 2;
  props = { ...props, effectiveMuted: true, pane: { ...props.pane, muted: true } };
  tree = harness.render(LivePane, props, attachWebviewRef);
  assert.deepEqual(webview.loadCalls, [], '当前 URL 与入口一致时不应调用 loadURL');
  assert.equal(
    collectElements(tree, (el) => el.props?.className === 'web-loading-bar').length,
    0,
    '未发生实际导航时加载条不应重新出现并卡死'
  );
  assert.equal(webview.mutedCalls.at(-1), true, 'domReady 应保持为 true，静音变更继续生效');

  // 2b) User navigated away inside webview -> preset restore DOES navigate back to entry URL
  webview.setUrl('https://example.com/subpage');
  navGen = 3;
  tree = harness.render(LivePane, props, attachWebviewRef);
  assert.deepEqual(webview.loadCalls, ['https://example.com/']);
  webview.emit('did-start-loading');
  tree = harness.render(LivePane, props, attachWebviewRef);
  assert.equal(collectElements(tree, (el) => el.props?.className === 'web-loading-bar').length, 1);
  webview.emit('did-finish-load');
  tree = harness.render(LivePane, props, attachWebviewRef);
  assert.equal(collectElements(tree, (el) => el.props?.className === 'web-loading-bar').length, 0);

  // 2c) Preset restore with SAME URL but DIFFERENT UA mode -> webview remounts and resets loading state
  navGen = 4;
  props = { ...props, pane: { ...props.pane, webUserAgentMode: 'mobile' } };
  tree = harness.render(LivePane, props, attachWebviewRef);
  assert.equal(
    collectElements(tree, (el) => el.props?.className === 'web-loading-bar').length,
    1,
    '切换 UA 触发 webview 重建时应显示加载态'
  );
  webview.emit('dom-ready');
  tree = harness.render(LivePane, props, attachWebviewRef);
  assert.equal(collectElements(tree, (el) => el.props?.className === 'web-loading-bar').length, 0);

  // 2d) Live-Web mode (mode: 'full') restoring same live room -> overlay must NOT get stuck
  navGen = 5;
  props = {
    ...props,
    pane: {
      slotIndex: 0,
      channelId: 'bili-3001',
      url: 'https://live.bilibili.com/3001',
      platform: 'bilibili',
      title: 'B站网页房',
      muted: false,
      mode: 'full',
      volume: 1,
    },
  };
  tree = harness.render(LivePane, props, attachWebviewRef);
  assert.equal(collectElements(tree, (el) => el.props?.className === 'pane-loading-overlay').length, 1);
  webview.setUrl('https://live.bilibili.com/3001?spm_id_from=333');
  webview.emit('dom-ready');
  tree = harness.render(LivePane, props, attachWebviewRef);
  assert.equal(collectElements(tree, (el) => el.props?.className === 'pane-loading-overlay').length, 0);

  navGen = 6;
  tree = harness.render(LivePane, props, attachWebviewRef);
  assert.deepEqual(webview.loadCalls, [], '同房网页模式恢复不应重复导航');
  assert.equal(
    collectElements(tree, (el) => el.props?.className === 'pane-loading-overlay').length,
    0,
    '同房网页模式恢复不应使加载遮罩卡死'
  );

  // 2e) Live-Web suspended by TV cast -> webview unmounts, resuming resets loading state cleanly until new dom-ready
  props = { ...props, isCastSuspended: true };
  tree = harness.render(LivePane, props, attachWebviewRef);
  assert.equal(collectElements(tree, (el) => el.type === 'webview').length, 0);
  webview = makeFakeWebview('https://live.bilibili.com/3001');
  props = { ...props, isCastSuspended: false };
  tree = harness.render(LivePane, props, attachWebviewRef);
  assert.equal(
    collectElements(tree, (el) => el.props?.className === 'pane-loading-overlay').length,
    1,
    '投屏挂起后恢复 Live-Web 重建 webview 应重新进入加载态'
  );
  webview.emit('dom-ready');
  tree = harness.render(LivePane, props, attachWebviewRef);
  assert.equal(collectElements(tree, (el) => el.props?.className === 'pane-loading-overlay').length, 0);

  // 2f) Restore the same room after the remounted webview has finished loading.
  webview.emit('did-finish-load');
  tree = harness.render(LivePane, props, attachWebviewRef);
  navGen++;
  props = { ...props, pane: { ...props.pane } };
  tree = harness.render(LivePane, props, attachWebviewRef);
  assert.deepEqual(webview.loadCalls, []);
  assert.equal(
    collectElements(tree, (el) => el.props?.className === 'pane-loading-overlay').length,
    0,
    '恢复本机同看后再次打开同房分组不应重新显示加载遮罩'
  );
  props = { ...props, effectiveMuted: !props.effectiveMuted };
  harness.render(LivePane, props, attachWebviewRef);
  assert.equal(webview.mutedCalls.at(-1), props.effectiveMuted, 'WebView 应继续响应静音变化');
  harness.unmount();
});

test('PR#24 回归3：调音后立即恢复分组，待提交计时器被取消且播放器/状态/持久化音量完全同步', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const harness = createComponentHarness();
  const fakeVideo = {
    muted: false,
    volume: 0.8,
    paused: true,
    playbackRate: 1,
    currentTime: 0,
    readyState: 0,
    buffered: { length: 0 },
    play: () => Promise.resolve(),
    pause: () => {},
    load: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    removeAttribute: () => {},
    setAttribute: () => {},
  };
  const fakeWindow = {
    innerWidth: 1280,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const { DirectPlayer } = loadTsxModule(
    'renderer/components/DirectPlayer.tsx',
    {
      react: harness.hooks,
      'react-dom': { createPortal: (x) => x },
      'mpegts.js': { isSupported: () => false, Events: {} },
      'hls.js': { isSupported: () => false, Events: {} },
      '../player/douyu-flv-loader': {},
      '../player/huya-hevc-loader': {},
      './DanmakuOverlay': { DanmakuOverlay: () => null },
      './DanmakuSettingsPopover': { DanmakuSettingsPopover: () => null },
      './VolumeBoostPopover': { VolumeBoostPopover: () => null, VolumeBoostConfirmDialog: () => null },
      './SuperChatPanel': { SuperChatPanel: () => null },
    },
    {
      window: fakeWindow,
      document: { querySelector: () => null, addEventListener: () => {}, removeEventListener: () => {} },
    }
  );

  const attachVideoRef = (tree) => {
    const videos = collectElements(tree, (el) => el.type === 'video');
    for (const v of videos) {
      if (v.props?.ref && typeof v.props.ref === 'object') v.props.ref.current = fakeVideo;
    }
  };
  const readSliderVolume = (tree) => {
    const sliders = collectElements(tree, (el) => el.type === 'input' && el.props?.type === 'range');
    assert.ok(sliders.length > 0, '应渲染音量滑块');
    return Number(sliders[0].props.value);
  };

  const persistedCalls = [];
  let currentGen = 1;
  const makeProps = (overrides = {}) => ({
    slotIndex: 0,
    platform: 'bilibili',
    roomId: '3001',
    streamKey: 'bilibili:3001',
    muted: false,
    volume: 0.8,
    miniMode: false,
    reloadToken: 1,
    navigationGeneration: currentGen,
    getNavigationGeneration: () => currentGen,
    onToggleMute: () => {},
    onReload: () => {},
    onChangeVolume: (v) => persistedCalls.push(v),
    ...overrides,
  });

  // 3a) Drag volume 0.8 -> 0.75 (240ms debounce pending), then restore preset with DIFFERENT volume 0.4
  let tree = harness.render(DirectPlayer, makeProps(), attachVideoRef);
  tree.props.onWheel({ deltaY: 100, preventDefault: () => {}, target: null });
  assert.equal(fakeVideo.volume, 0.75);

  t.mock.timers.tick(100);
  currentGen = 2;
  tree = harness.render(DirectPlayer, makeProps({ volume: 0.4, navigationGeneration: 2 }), attachVideoRef);
  assert.equal(fakeVideo.volume, 0.4, '恢复分组后 video.volume 应立即同步为分组音量');
  assert.equal(readSliderVolume(tree), 0.4, '恢复分组后本地音量状态应立即同步为分组音量');

  t.mock.timers.tick(500);
  assert.deepEqual(persistedCalls, [], '待提交的旧音量计时器必须被取消，不能覆盖恢复后的持久化值');
  assert.equal(fakeVideo.volume, 0.4);

  // 3b) Drag volume 0.4 -> 0.35 (persisted prop is still 0.4), then restore preset whose saved volume is ALSO 0.4
  tree.props.onWheel({ deltaY: 100, preventDefault: () => {}, target: null });
  assert.equal(fakeVideo.volume, 0.35);

  t.mock.timers.tick(100);
  currentGen = 3;
  tree = harness.render(DirectPlayer, makeProps({ volume: 0.4, navigationGeneration: 3 }), attachVideoRef);
  assert.equal(fakeVideo.volume, 0.4, '即使恢复的目标音量与旧 propVolume 相同，也必须把未提交的拖拽音量回滚到恢复值');
  assert.equal(readSliderVolume(tree), 0.4);

  t.mock.timers.tick(500);
  assert.deepEqual(persistedCalls, []);
  assert.equal(fakeVideo.volume, 0.4);

  // 3b-2) Drag volume 0.4 -> 0.35 while muted, then restore preset unmuting + setting volume 0.65 simultaneously
  tree = harness.render(DirectPlayer, makeProps({ volume: 0.4, muted: true, navigationGeneration: 3 }), attachVideoRef);
  tree.props.onWheel({ deltaY: 100, preventDefault: () => {}, target: null });
  t.mock.timers.tick(100);
  currentGen = 4;
  tree = harness.render(DirectPlayer, makeProps({ volume: 0.65, muted: false, navigationGeneration: 4 }), attachVideoRef);
  assert.equal(fakeVideo.muted, false);
  assert.equal(fakeVideo.volume, 0.65, '同帧取消静音并恢复分组音量时，video.volume 不应回闪旧值');
  assert.equal(readSliderVolume(tree), 0.65);
  t.mock.timers.tick(500);
  assert.deepEqual(persistedCalls, []);

  // 3c) Drag volume 0.65 -> 0.6, then preset restore bumps generation and immediately unmounts DirectPlayer
  // (e.g. 2x2 -> 1x1 or pure -> full) WITHOUT re-rendering DirectPlayer first
  tree.props.onWheel({ deltaY: 100, preventDefault: () => {}, target: null });
  t.mock.timers.tick(100);
  currentGen = 5;
  harness.unmount();
  t.mock.timers.tick(500);
  assert.deepEqual(persistedCalls, [], '卸载清理读取最新导航代次后，不得把旧槽位待提交音量冲刷写入新分组');
});

test('custom 稀疏布局、扩展导播台（>3 副屏）和 dualSplitReversed 看播分组保存、去重与恢复', () => {
  const { createCustomTemplateTree, getCustomLayoutSlots } = require('../dist-electron/shared/custom-layout.js');
  const rooms = [a, b, c, d, f, channel('bilibili', '700', 'B站G')];
  const sixPaneSettings = {
    layout: 'custom',
    globalMuted: false,
    soloSlotIndex: 5,
    splitRatios: { col: 50, row: 50 },
    customLayout: createCustomTemplateTree('top-1-bottom-2', [5, 1, 3]),
    panes: rooms.map((room, slotIndex) => ({
      slotIndex,
      channelId: room.id,
      platform: room.platform,
      url: room.url,
      title: room.name,
      mode: 'pure',
      muted: slotIndex !== 5,
      volume: 0.8,
      fitMode: 'contain',
    })),
  };

  // Capture canonicalizes [5, 1, 3] -> [0, 1, 2] and remaps soloSlotIndex 5 -> 0
  const saved = capture(sixPaneSettings, { channels: rooms });
  assert.equal(saved.layout, 'custom');
  assert.deepEqual(getCustomLayoutSlots(saved.customLayout), [0, 1, 2]);
  assert.deepEqual(saved.slots.map((s) => s.title), [rooms[5].name, b.name, d.name]);
  assert.equal(saved.soloSlotIndex, 0);

  // Round-trip sanitize & dedup ignores random node IDs
  const [clean] = sanitizeLayoutPresets(JSON.parse(JSON.stringify([saved])));
  const dupWithDiffIds = {
    ...clean,
    id: 'other-id',
    name: '换名分组',
    customLayout: createCustomTemplateTree('top-1-bottom-2', [0, 1, 2]),
  };
  assert.equal(mergeImportedLayoutPresets([clean], [dupWithDiffIds], rooms).skipped, 1);

  // Applying onto a 6-slot state preserves hidden slots 3, 4, 5 and matches preset
  const restored = plan(clean, sixPaneSettings, { channels: rooms });
  assert.equal(restored.settings.panes.length, 6);
  assert.equal(restored.settings.panes[0].url, rooms[5].url);
  assert.equal(restored.settings.panes[1].url, b.url);
  assert.equal(restored.settings.panes[2].url, d.url);
  assert.equal(restored.settings.panes[5].url, rooms[5].url);
  assert.equal(restored.settings.soloSlotIndex, 0);
  assert.equal(matchesLayoutPreset(restored.settings, [], clean, rooms), true);

  // Applying a 1x1 preset onto a 6-slot state keeps 6 slots; onto a 4-slot state keeps 4 slots
  const singlePreset = capture(settings([a], { layout: '1x1' }));
  assert.equal(plan(singlePreset, sixPaneSettings, { channels: rooms }).settings.panes.length, 6);
  assert.equal(plan(singlePreset, settings([b]), { channels: rooms }).settings.panes.length, 4);

  // Extended stage (1+5 = 6 slots) round-trips cleanly
  const extStage = {
    ...sixPaneSettings,
    layout: 'stage',
    customLayout: undefined,
    stageDockCount: 5,
    stageMainSlotIndex: 5,
    stageDockOrder: [2, 0, 4, 1, 3],
    splitRatios: { col: 50, row: 72 },
  };
  const savedStage = capture(extStage, { stageDockOrder: [2, 0, 4, 1, 3], channels: rooms });
  assert.equal(savedStage.stageDockCount, 5);
  assert.deepEqual(savedStage.stageDockOrder, [2, 0, 4, 1, 3]);
  const [cleanStage] = sanitizeLayoutPresets(JSON.parse(JSON.stringify([savedStage])));
  const restoredStage = plan(cleanStage, settings([a]), { channels: rooms });
  assert.equal(restoredStage.settings.panes.length, 6);
  assert.equal(restoredStage.settings.stageDockCount, 5);
  assert.deepEqual(restoredStage.stageDockOrder, [2, 0, 4, 1, 3]);
  assert.equal(matchesLayoutPreset(restoredStage.settings, restoredStage.stageDockOrder, cleanStage, rooms), true);

  // dualSplitReversed preserved & distinguished in match/dedup
  const revDual = capture(settings([a, b], { layout: '1x2', dualSplitReversed: true }));
  const normDual = capture(settings([a, b], { layout: '1x2', dualSplitReversed: false }));
  assert.equal(revDual.dualSplitReversed, true);
  assert.equal(normDual.dualSplitReversed, undefined);
  assert.equal(matchesLayoutPreset(settings([a, b], { layout: '1x2' }), [], revDual, channels), false);
  assert.equal(mergeImportedLayoutPresets([revDual], [normDual], channels).added, 1);

  // R-15: Sparse stage preset canonicalized on save must immediately match the live sparse stage
  const sparseStage = {
    ...sixPaneSettings,
    layout: 'stage',
    customLayout: undefined,
    stageDockCount: 4,
    stageMainSlotIndex: 0,
    stageDockOrder: [1, 3, 4, 5],
    splitRatios: { col: 50, row: 74 },
  };
  const savedSparseStage = capture(sparseStage, { stageDockOrder: [1, 3, 4, 5], channels: rooms });
  assert.equal(savedSparseStage.stageMainSlotIndex, 0);
  assert.deepEqual(savedSparseStage.stageDockOrder, [1, 2, 3, 4]);
  assert.equal(matchesLayoutPreset(sparseStage, [1, 3, 4, 5], savedSparseStage, rooms), true);
  assert.equal(
    matchesLayoutPreset({ ...sparseStage, stageDockOrder: [3, 1, 4, 5] }, [3, 1, 4, 5], savedSparseStage, rooms),
    false
  );
});
