const assert = require('node:assert/strict');
const test = require('node:test');
const { launchAtLogin } = require('../dist-electron/main/launch-at-login');

for (const platform of ['win32', 'darwin']) {
  test(`${platform} 开机自启默认关闭，只在主动切换时写入系统`, () => {
    const writes = [];
    let enabled = false;
    const app = {
      isPackaged: true,
      getLoginItemSettings: () => ({ openAtLogin: enabled, executableWillLaunchAtLogin: enabled }),
      setLoginItemSettings: settings => {
        writes.push(settings);
        enabled = settings.openAtLogin;
      },
    };
    assert.equal(launchAtLogin(app, platform).enabled, false);
    assert.deepEqual(writes, []);
    assert.equal(launchAtLogin(app, platform, true).enabled, true);
    assert.equal(launchAtLogin(app, platform).enabled, true);
    assert.equal(launchAtLogin(app, platform, false).enabled, false);
    assert.deepEqual(writes, [{ openAtLogin: true }, { openAtLogin: false }]);
  });
}

test('开发模式和不支持的平台不访问系统登录项', () => {
  assert.equal(launchAtLogin({ isPackaged: false }, 'darwin', true).unavailable, true);
  assert.equal(launchAtLogin({ isPackaged: true }, 'linux', true).unavailable, true);
});

test('Windows 禁用启动项后以系统实际状态为准，更改未生效时给出提示', () => {
  const app = {
    isPackaged: true,
    setLoginItemSettings() {},
    getLoginItemSettings: () => ({ openAtLogin: true, executableWillLaunchAtLogin: false }),
  };
  assert.equal(launchAtLogin(app, 'win32').enabled, false);
  const result = launchAtLogin(app, 'win32', true);
  assert.equal(result.enabled, false);
  assert.match(result.message, /未生效/);
});

test('macOS 需要批准时提示用户检查登录项', () => {
  const app = {
    isPackaged: true,
    getLoginItemSettings: () => ({ openAtLogin: false, status: 'requires-approval' }),
  };
  const result = launchAtLogin(app, 'darwin');
  assert.equal(result.enabled, false);
  assert.match(result.message, /登录项/);
});
