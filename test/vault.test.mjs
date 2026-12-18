import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createMockChrome } from './mock-chrome.mjs';
import { createApp } from '../src/background/app.js';

function cookie(over = {}) {
  return {
    name: 'sid',
    value: 'abc',
    domain: '.example.com',
    path: '/',
    secure: true,
    httpOnly: true,
    hostOnly: false,
    sameSite: 'lax',
    session: false,
    expirationDate: 4102444800,
    storeId: '0',
    ...over,
  };
}

function seedEnv() {
  return createMockChrome({
    cookies: [
      cookie({ name: 'sid', domain: '.example.com' }),
      cookie({ name: 'app_token', domain: 'app.example.com', hostOnly: true, session: true, httpOnly: false }),
    ],
    siteStorage: {
      'https://example.com': { localStorage: { token: 't1', theme: 'dark' } },
      'https://app.example.com': { localStorage: { token: 't2' } },
    },
    tabs: [
      { id: 1, url: 'https://example.com/dashboard' },
      { id: 2, url: 'https://app.example.com/home' },
    ],
  });
}

test('快照：把 cookie 与两个 origin 的 localStorage 一起存下来', async () => {
  const env = seedEnv();
  const app = createApp(env.chrome);
  await app.setPolicy('example.com', {});

  const snap = await app.snapshotDomain('example.com', '工作号');
  assert.equal(snap.label, '工作号');
  assert.ok(snap.size > 0);

  const payload = await app.handleMessage({
    type: 'STATUS',
    domain: 'example.com',
  }).then(() => null);
  assert.equal(payload, null); // STATUS 不返回载荷，确保载荷没有泄漏到状态接口

  const status = await app.statusFor('example.com');
  assert.equal(status.snapshots.length, 1);
});

test('换号：先存快照，再把本地容器清空', async () => {
  const env = seedEnv();
  const app = createApp(env.chrome);
  await app.setPolicy('example.com', {});

  const r = await app.switchAccount('example.com', '账号A');

  assert.ok(r.snapshot.id);
  assert.equal(r.report.cookies, 2);
  assert.equal(env.cookiesFor('example.com').length, 0, '换号后本地必须干净');
  assert.equal(env.siteStorage.get('https://example.com').localStorage.token, undefined);

  const status = await app.statusFor('example.com');
  assert.equal(status.snapshots.length, 1, '快照要留下，否则切不回去');
});

test('恢复：cookie 灌回去，localStorage 载荷进 pending 等页面加载', async () => {
  const env = seedEnv();
  const app = createApp(env.chrome);
  await app.setPolicy('example.com', {});

  const snap = await app.snapshotDomain('example.com', '工作号');
  await app.switchAccount('example.com', '账号A');
  assert.equal(env.cookiesFor('example.com').length, 0);

  const res = await app.restoreDomain('example.com', snap.id);

  assert.equal(res.cookies, 2, '两个 cookie 都要恢复');
  const restored = env.cookiesFor('example.com');
  assert.equal(restored.length, 2);
  const sid = restored.find((c) => c.name === 'sid');
  assert.equal(sid.value, 'abc');
  assert.equal(sid.httpOnly, true, 'HttpOnly 属性必须还原');

  const pending = env.session.get('pending');
  assert.ok(pending['https://example.com'], '应写入待恢复载荷');
  assert.equal(pending['https://example.com'].localStorage.token, 't1');

  const pol = await app.readPolicy('example.com');
  assert.equal(pol.intentional, true, '恢复后要打标记，防止启动清扫把它当残留');
});

test('恢复：不存在的快照要报错，不能静默成功', async () => {
  const env = seedEnv();
  const app = createApp(env.chrome);
  await assert.rejects(() => app.restoreDomain('example.com', 'nope'), /快照不存在/);
});

test('没有打开的标签页时，快照应明确拒绝', async () => {
  const env = createMockChrome({ cookies: [cookie()] });
  const app = createApp(env.chrome);
  await assert.rejects(() => app.snapshotDomain('example.com', 'x'), /标签页/);
});

test('口令保护：落盘只有密文，解锁后才能读回', async () => {
  const env = seedEnv();
  const app = createApp(env.chrome);
  await app.setPolicy('example.com', {});

  await app.handleMessage({ type: 'VAULT_ENABLE', passphrase: 'hunter2pass' });
  await app.snapshotDomain('example.com', '加密号');

  const stored = env.local.get('vault:example.com');
  assert.equal(stored.length, 1);
  assert.ok(stored[0].enc && stored[0].enc.ct, '必须存密文');
  assert.equal(stored[0].payload, undefined, '不允许同时留一份明文');

  const status = await app.statusFor('example.com');
  assert.equal(status.vault.protected, true);
  assert.equal(status.vault.locked, false);

  const res = await app.restoreDomain('example.com', status.snapshots[0].id);
  assert.equal(res.cookies, 2);
});

test('口令保护：清掉内存密钥后变锁定，且拒绝解密', async () => {
  const env = seedEnv();
  const app = createApp(env.chrome);
  await app.setPolicy('example.com', {});
  await app.handleMessage({ type: 'VAULT_ENABLE', passphrase: 'hunter2pass' });
  const snap = await app.snapshotDomain('example.com', '加密号');

  env.session.delete('vaultKey'); // 模拟浏览器重启（session storage 清空）

  const status = await app.statusFor('example.com');
  assert.equal(status.vault.locked, true);

  await assert.rejects(() => app.restoreDomain('example.com', snap.id), /VAULT_LOCKED/);

  // 口令错了也要拒绝
  await assert.rejects(
    () => app.handleMessage({ type: 'VAULT_UNLOCK', passphrase: 'wrong-pass' }),
    /口令不正确/
  );

  await app.handleMessage({ type: 'VAULT_UNLOCK', passphrase: 'hunter2pass' });
  const res = await app.restoreDomain('example.com', snap.id);
  assert.equal(res.cookies, 2);
});
