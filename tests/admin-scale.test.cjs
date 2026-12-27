const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setImmediate: tick } = require('node:timers/promises');
const { loadTsxModule, collectElements, createComponentHarness } = require('./component-harness.cjs');

test('管理台轮询和保存失败保留弹幕缩放草稿，保存成功后恢复跟随服务器', async (t) => {
  const harness = createComponentHarness();
  t.after(harness.unmount);
  let poll;
  let scale = 1.45;
  let persist = false;
  const submitted = [];
  const { AdminApp } = loadTsxModule('admin/AdminApp.tsx', { react: harness.hooks }, {
    window: {
      setInterval(fn) { poll = fn; return 1; },
      clearInterval() {},
    },
    fetch: async (url, init) => {
      const reply = (data, status = 200) => ({ status, json: async () => data });
      if (url === '/admin/api/session') return reply({ authenticated: true });
      if (url === '/admin/api/tv/command') {
        const cmd = JSON.parse(init.body);
        submitted.push(cmd.danmakuScale);
        if (persist) scale = cmd.danmakuScale;
        return reply({ ok: true, persisted: persist }, persist ? 200 : 500);
      }
      assert.equal(url, '/admin/api/status');
      return reply({
        ok: true, serverInstanceId: 'gateway', qr: {},
        cast: { tvDanmakuScale: scale, pendingPairings: [], pairedDevices: [] },
      });
    },
  });

  const render = () => harness.render(AdminApp, {});
  const input = () => collectElements(render(), el => el.type === 'input' && el.props.type === 'number')[0];
  const save = async () => {
    collectElements(render(), el => el.type === 'button' && el.props.children === '保存')[0].props.onClick();
    await tick();
  };
  render();
  await tick();
  assert.equal(input().props.value, '1.45');
  input().props.onChange({ target: { value: '2.1' } });
  poll();
  await tick();
  assert.equal(input().props.value, '2.1', '轮询不应覆盖草稿');
  await save();
  assert.equal(input().props.value, '2.1', '保存失败后仍可重试');
  persist = true;
  const saving = save();
  input().props.onChange({ target: { value: '1.95' } });
  await saving;
  assert.equal(input().props.value, '1.95', '保存期间继续编辑的内容应保留');
  await save();
  assert.deepEqual(submitted, [2.1, 2.1, 1.95]);
  scale = 1.8;
  poll();
  await tick();
  assert.equal(input().props.value, '1.8');
});
