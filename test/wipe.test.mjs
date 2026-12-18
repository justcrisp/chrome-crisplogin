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
      cookie({ name: 'other', domain: '.other.com', value: 'y' }),
    ],
    history: [
      { url: 'https://example.com/a', title: 'a', lastVisitTime: 1 },
      { url: 'https://app.example.com/b', title: 'b', lastVisitTime: 2 },
      { url: 'https://other.com/c', title: 'c', lastVisitTime: 3 },
    ],
    siteStorage: {
      'https://example.com': { localStorage: { token: 't1', theme: 'dark' } },
      'https://app.example.com': { localStorage: { token: 't2' } },
      'https://other.com': { localStorage: { keep: '1' } },
    },
    tabs: [
      { id: 1, url: 'https://example.com/dashboard' },
      { id: 2, url: 'https://app.example.com/home' },
      { id: 3, url: 'https://other.com/c' },
    ],
  });
}

test('wipe：cookie / 存储 / 历史 全部清掉，且不越界到别的域', async () => {
  const env = seedEnv();
  const app = createApp(env.chrome);

  const report = await app.wipeDomain('example.com');

  assert.equal(report.cookies, 2, '应统计到主域 + 子域共 2 个 cookie');
  assert.equal(env.cookiesFor('example.com').length, 0, 'example.com 的 cookie 应清空');
  assert.equal(env.cookiesFor('other.com').length, 1, 'other.com 的 cookie 不能动');

  assert.equal(env.siteStorage.get('https://example.com').localStorage.token, undefined);
  assert.equal(env.siteStorage.get('https://app.example.com').localStorage.token, undefined);
  assert.equal(env.siteStorage.get('https://other.com').localStorage.keep, '1');

  assert.equal(report.history, 2, '应删掉该域 2 条历史');
  assert.deepEqual(
    env.history.map((h) => h.url),
    ['https://other.com/c'],
    '别的域历史必须保留'
  );
});

test('wipe：先冻结标签页再清 cookie（否则会被页面 JS 写回去）', async () => {
  const env = seedEnv();
  const app = createApp(env.chrome);

  await app.wipeDomain('example.com');

  const blankIdx = env.calls.findIndex((c) => c.type === 'tab.update' && c.url === 'about:blank');
  const cookieIdx = env.calls.findIndex((c) => c.type === 'browsingData' && c.types.cookies);

  assert.ok(blankIdx >= 0, '必须先把标签页导航到 about:blank');
  assert.ok(cookieIdx > blankIdx, '清 cookie 必须发生在冻结之后');
  assert.equal(
    env.calls.filter((c) => c.type === 'tab.update' && c.url === 'about:blank').length,
    2,
    '两个该域标签页都要冻结'
  );
});

test('wipe：清完把标签页导航回原地址', async () => {
  const env = seedEnv();
  const app = createApp(env.chrome);

  await app.wipeDomain('example.com');

  assert.equal(env.tabs.get(1).url, 'https://example.com/dashboard');
  assert.equal(env.tabs.get(2).url, 'https://app.example.com/home');
});

test('wipe：keepTabs 模式不动标签页（用于快照恢复）', async () => {
  const env = seedEnv();
  const app = createApp(env.chrome);

  await app.wipeDomain('example.com', { keepTabs: true });

  assert.equal(
    env.calls.filter((c) => c.type === 'tab.update' && c.url === 'about:blank').length,
    0
  );
  assert.equal(env.cookiesFor('example.com').length, 0);
});

test('wipe：sessionStorage 与 window.name 也要清（browsingData 管不到）', async () => {
  const env = createMockChrome({
    cookies: [cookie()],
    siteStorage: {
      'https://example.com': { localStorage: { a: '1' }, sessionStorage: { sid: 's1' } },
    },
    tabs: [{ id: 1, url: 'https://example.com/app' }],
  });
  env.tabWindowName.set(1, 'evercookie-id-42');

  const app = createApp(env.chrome);
  await app.wipeDomain('example.com');

  assert.deepEqual(
    env.siteStorage.get('https://example.com').sessionStorage,
    {},
    'sessionStorage 会跨导航存活，必须显式清'
  );
  assert.equal(env.tabWindowName.get(1), '', 'window.name 是经典 evercookie 载体，必须清');
});

test('wipe：把策略标记为「不持有有意保留的容器」', async () => {
  const env = seedEnv();
  const app = createApp(env.chrome);

  await app.setPolicy('example.com', { intentional: true });
  await app.wipeDomain('example.com');

  const pol = await app.readPolicy('example.com');
  assert.equal(pol.intentional, false);
  assert.ok(pol.lastWipeAt > 0);
});
