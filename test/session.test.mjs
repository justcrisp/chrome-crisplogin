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

test('关标签页：还剩同域标签页时不清，最后一个关掉才清', async () => {
  const env = createMockChrome({ cookies: [cookie()] });
  const app = createApp(env.chrome);
  app.start();
  await app.bootstrap();
  await app.setPolicy('example.com', { autoWipe: true });

  env.addTab(1, 'https://example.com/a');
  env.addTab(2, 'https://example.com/b');
  await app.flush();

  env.closeTab(1);
  await app.flush();
  assert.equal(env.cookiesFor('example.com').length, 1, '还有一个标签页，不该清');

  env.closeTab(2);
  await app.flush();
  assert.equal(env.cookiesFor('example.com').length, 0, '最后一个关掉，必须清干净');
});

test('关标签页：子域与主域算同一个作用域', async () => {
  const env = createMockChrome({ cookies: [cookie()] });
  const app = createApp(env.chrome);
  app.start();
  await app.bootstrap();
  await app.setPolicy('example.com', { autoWipe: true });

  env.addTab(1, 'https://example.com/a');
  env.addTab(2, 'https://mail.example.com/b');
  await app.flush();

  env.closeTab(1);
  await app.flush();
  assert.equal(env.cookiesFor('example.com').length, 1, 'mail 子域还开着，不该清');

  env.closeTab(2);
  await app.flush();
  assert.equal(env.cookiesFor('example.com').length, 0);
});

test('关标签页：autoWipe 关闭时一律不清', async () => {
  const env = createMockChrome({ cookies: [cookie()] });
  const app = createApp(env.chrome);
  app.start();
  await app.bootstrap();
  await app.setPolicy('example.com', { autoWipe: false });

  env.addTab(1, 'https://example.com/a');
  await app.flush();
  env.closeTab(1);
  await app.flush();

  assert.equal(env.cookiesFor('example.com').length, 1);
});

test('关标签页：没设过策略的域不受影响', async () => {
  const env = createMockChrome({ cookies: [cookie({ domain: '.other.com' })] });
  const app = createApp(env.chrome);
  app.start();
  await app.bootstrap();

  env.addTab(1, 'https://other.com/a');
  await app.flush();
  env.closeTab(1);
  await app.flush();

  assert.equal(env.cookiesFor('other.com').length, 1);
});

test('历史：访问即抹，不给别人留补全线索', async () => {
  const env = createMockChrome({
    history: [
      { url: 'https://example.com/x', title: 'x', lastVisitTime: 1 },
      { url: 'https://other.com/y', title: 'y', lastVisitTime: 2 },
    ],
  });
  const app = createApp(env.chrome);
  await app.setPolicy('example.com', { wipeHistory: true });

  await app.handleVisit({ url: 'https://example.com/x' });

  assert.deepEqual(
    env.history.map((h) => h.url),
    ['https://other.com/y']
  );
});

test('历史：wipeHistory 关闭时保留', async () => {
  const env = createMockChrome({
    history: [{ url: 'https://example.com/x', title: 'x', lastVisitTime: 1 }],
  });
  const app = createApp(env.chrome);
  await app.setPolicy('example.com', { wipeHistory: false });

  await app.handleVisit({ url: 'https://example.com/x' });
  assert.equal(env.history.length, 1);
});

test('启动清扫：崩溃残留被清掉', async () => {
  const env = createMockChrome({ cookies: [cookie()] });
  const app = createApp(env.chrome);
  await app.setPolicy('example.com', { wipeOnStartup: true, intentional: false });

  await app.startupSweep();
  assert.equal(env.cookiesFor('example.com').length, 0);
});

test('启动清扫：恢复过的容器不许被当成残留清掉', async () => {
  const env = createMockChrome({ cookies: [cookie()] });
  const app = createApp(env.chrome);
  await app.setPolicy('example.com', { wipeOnStartup: true, intentional: true });

  await app.startupSweep();
  assert.equal(env.cookiesFor('example.com').length, 1);
});

/* ------------------------------------------------ 「自动清理」开关：按界面的路径走 */

/**
 * 界面上点一下「自动清理」= SET_POLICY {autoWipe, wipeHistory}，然后 STATUS 刷新。
 * 这里完整走一遍：开关打开 → 关掉该域最后一个标签页要清干净；
 * 开关关掉 → 什么都不该发生。这条是用户最先会去点的开关，不能只测内部函数。
 */
async function toggleAutoWipe(env, app, on) {
  await app.handleMessage({
    type: 'SET_POLICY',
    domain: 'example.com',
    patch: { autoWipe: on, wipeHistory: on },
  });
  const st = await app.handleMessage({ type: 'STATUS', domain: 'example.com', tabId: 1, windowId: 1 });
  return st.policy;
}

test('自动清理开关：打开后关掉最后一个标签页，cookie / 站点数据 / 历史都清掉', async () => {
  const env = createMockChrome({
    cookies: [cookie()],
    history: [{ url: 'https://example.com/a', title: 'a', lastVisitTime: 1 }],
    siteStorage: { 'https://example.com': { localStorage: { token: 't' } } },
    tabs: [{ id: 1, url: 'https://example.com/a' }],
  });
  const app = createApp(env.chrome);
  app.start();
  await app.bootstrap();

  // 真实环境里标签页是导航时被记录的，种子里塞的标签页不会自己触发 onUpdated
  env.navigate(1, 'https://example.com/a');
  await app.flush();

  const pol = await toggleAutoWipe(env, app, true);
  assert.equal(pol.autoWipe, true, '开关打开后 STATUS 要能读回 true');
  assert.equal(pol.wipeHistory, true, '自动清理同时负责不留历史');

  env.closeTab(1);
  await app.flush();

  assert.equal(env.cookiesFor('example.com').length, 0, 'cookie 必须清干净');
  assert.deepEqual(env.siteStorage.get('https://example.com').localStorage, {}, '站点数据也要清');
  assert.equal(env.history.length, 0, '历史要按域删掉');
});

test('自动清理开关：关掉后关标签页什么都不清（别偷偷抹掉登录态）', async () => {
  const env = createMockChrome({
    cookies: [cookie()],
    history: [{ url: 'https://example.com/a', title: 'a', lastVisitTime: 1 }],
    siteStorage: { 'https://example.com': { localStorage: { token: 't' } } },
    tabs: [{ id: 1, url: 'https://example.com/a' }],
  });
  const app = createApp(env.chrome);
  app.start();
  await app.bootstrap();

  env.navigate(1, 'https://example.com/a');
  await app.flush();

  const pol = await toggleAutoWipe(env, app, false);
  assert.equal(pol.autoWipe, false);

  env.closeTab(1);
  await app.flush();

  assert.equal(env.cookiesFor('example.com').length, 1, '开关关着，cookie 必须留着');
  assert.deepEqual(env.siteStorage.get('https://example.com').localStorage, { token: 't' });
});
