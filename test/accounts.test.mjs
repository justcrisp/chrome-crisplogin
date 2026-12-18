import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createMockChrome } from './mock-chrome.mjs';
import { createApp } from '../src/background/app.js';

function cookie(over = {}) {
  return {
    name: 'sid',
    value: 'abc',
    domain: '.site.test',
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

async function boot(seed = {}) {
  const env = createMockChrome(seed);
  const app = createApp(env.chrome);
  app.start();
  await app.bootstrap();
  return { env, app };
}

/* ------------------------------------------------ 关标签页：不能把号弄丢 */

test('关标签页：抹掉登录态，快照不跟着变', async () => {
  const { env, app } = await boot({ cookies: [cookie()] });

  env.addTab(3, 'https://site.test/app');
  await app.flush();

  const snap = await app.snapshotDomain('site.test', '工作号');
  assert.equal((await app.profilesFor('site.test')).length, 1);

  env.closeTab(3);
  await app.flush();

  const profiles = await app.profilesFor('site.test');
  assert.equal(profiles.length, 1, '关页不是"再存一条"，快照数量不该变');
  assert.equal(profiles[0].id, snap.id);
  assert.equal(profiles[0].label, '工作号', '关页不该动用户起的名字');
  assert.equal(env.cookiesFor('site.test').length, 0, '浏览器里的痕迹仍要清干净');
});

test('关标签页：没建档的域不会被偷偷建档', async () => {
  const { env, app } = await boot({ cookies: [cookie()] });
  await app.setPolicy('site.test', { autoWipe: true });

  env.addTab(4, 'https://site.test/');
  await app.flush();
  env.closeTab(4);
  await app.flush();

  assert.equal((await app.profilesFor('site.test')).length, 0);
  assert.equal(env.cookiesFor('site.test').length, 0, '没有档案也照样清');
});

test('关标签页：登录了新号也不会被偷偷存一条（自动捕获已移除）', async () => {
  const { env, app } = await boot({ cookies: [cookie()] });

  env.addTab(5, 'https://site.test/app');
  await app.flush();
  await app.snapshotDomain('site.test', '旧号');
  env.closeTab(5);
  await app.flush();

  // 抹除后 activeProfile 被清空；再登录一次（有 cookie），关掉
  env.addTab(6, 'https://site.test/app');
  await app.flush();
  await env.chrome.cookies.set({ url: 'https://site.test/', name: 'sid', value: 'new-user' });
  env.closeTab(6);
  await app.flush();

  const profiles = await app.profilesFor('site.test');
  assert.equal(profiles.length, 1, '关页只清理，不再顺手建档 —— 存号是用户的动作');
  assert.equal(profiles[0].label, '旧号');
  assert.equal(env.cookiesFor('site.test').length, 0, '该清的照样清');
});

/* ------------------------------- 本地客户端登录：关标签页就是收尾那一刻 */

test('客户端登录：授权码跳回本机后再关标签页，清的是提供方', async () => {
  const { env, app } = await boot({
    cookies: [
      cookie({ domain: '.github.com', name: 'user_session' }),
      cookie({ domain: '.unrelated.test' }),
    ],
  });
  await app.setPolicy('github.com', { autoWipe: true });

  // gh auth login：浏览器先停在提供方，然后 302 到本机回调
  env.addTab(1, 'https://github.com/login/device');
  await app.flush();
  env.navigate(1, 'http://127.0.0.1:8085/?code=4/0A&state=xyz');
  await app.flush();

  // 此刻标签页地址已经是 127.0.0.1 —— 只看"当前域名"就会以为没什么可清的
  env.closeTab(1);
  await app.flush();

  assert.equal(env.cookiesFor('github.com').length, 0, '提供方的登录态必须跟着这个标签页一起走');
  assert.equal(env.cookiesFor('unrelated.test').length, 1, '不相干的站一个都不能碰');
});

test('标签页被冻到 about:blank 后关掉，仍然算这个域的容器', async () => {
  const { env, app } = await boot({ cookies: [cookie()] });
  await app.setPolicy('site.test', { autoWipe: true });

  env.addTab(1, 'https://site.test/app');
  await app.flush();
  env.navigate(1, 'about:blank');
  await app.flush();

  env.closeTab(1);
  await app.flush();

  assert.equal(env.cookiesFor('site.test').length, 0);
});

test('两个标签页碰过同一个托管域：最后一个关掉才清', async () => {
  const { env, app } = await boot({ cookies: [cookie()] });
  await app.setPolicy('site.test', { autoWipe: true });

  env.addTab(1, 'https://site.test/a');
  env.addTab(2, 'https://site.test/b');
  await app.flush();

  // 1 号离开该域，但它仍然是"碰过 site.test 的标签页"
  env.navigate(1, 'https://other.test/x');
  await app.flush();
  env.closeTab(1);
  await app.flush();
  assert.equal(env.cookiesFor('site.test').length, 1, '2 号还开着，不该清');

  env.closeTab(2);
  await app.flush();
  assert.equal(env.cookiesFor('site.test').length, 0);
});

/* ------------------------------------------------ 打开即切 */

test('自动切号：打开站点就切到指定档案', async () => {
  const { env, app } = await boot({ cookies: [cookie()] });

  env.addTab(1, 'https://site.test/');
  await app.flush();

  const p = await app.snapshotDomain('site.test', '工作号');
  // 摆成"这个容器还没用任何快照"的样子
  await app.sessions.setActive('normal', 'site.test', '');
  await app.setPolicy('site.test', { autoSwitch: true, autoProfile: p.id });

  env.addTab(2, 'https://site.test/inbox');
  await app.flush();

  assert.equal(
    (await app.sessions.get('normal')).active['site.test'],
    p.id,
    '打开页面后应该自动切过去'
  );
});

test('自动切号有防抖：切号引起的重载不会把它再触发一遍', async () => {
  const { env, app } = await boot({ cookies: [cookie()] });

  env.addTab(1, 'https://site.test/');
  await app.flush();

  const p = await app.snapshotDomain('site.test', '工作号');
  await app.sessions.setActive('normal', 'site.test', '');
  await app.setPolicy('site.test', { autoSwitch: true, autoProfile: p.id });
  await app.flush();

  const navigations = () => env.calls.filter((c) => c.type === 'tab.update').length;
  const tab = await env.chrome.tabs.get(1);

  const before = navigations();
  await app.maybeAutoSwitch(tab);
  await app.flush();
  const afterFirst = navigations();
  assert.ok(afterFirst > before, '第一次应该真的切了');

  // 切号本身会让标签页重载，从而再次走到这里 —— 没有防抖就是无限重载
  await app.maybeAutoSwitch(tab);
  await app.flush();
  assert.equal(navigations(), afterFirst, '8 秒内重复触发不该再切一次');
});
