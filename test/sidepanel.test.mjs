/**
 * 右键菜单里的「容器侧边栏」—— 打开的必须是**浏览器自己的侧边栏**。
 *
 * 这一条出过三次问题，三次都表现为"界面上看不出原因"：
 *   1. 调用写在 `enqueue()` 的 Promise 链里，手势令牌早过期 → 点了没反应；
 *   2. 参数只给 `windowId`，个别上下文里它是空的 → `open({})` 被拒 →
 *      静默退回"开一个标签页"，用户看到的是一页而不是侧边栏；
 *   3. 第一次被拒之后**再**试第二个参数 —— 那时手势早就用完了，第二次注定
 *      也被拒，于是每次都掉进"开标签页"那一档。
 *
 * 所以这里钉四件事：先按 `tabId` 试、**两次尝试在同一拍里一起发**、
 * 两个都不行才开标签页**并且把原因带过去**、没有 windowId 时不发空参数。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createMockChrome } from './mock-chrome.mjs';
import { createApp } from '../src/background/app.js';

async function boot(seed = {}) {
  const env = createMockChrome(seed);
  const app = createApp(env.chrome);
  app.start();
  await app.bootstrap();
  return { env, app };
}

/** 让挂在 promise 上的 then/catch 链跑完。 */
const tick = () => new Promise((r) => setTimeout(r, 0));

/** 模拟右键菜单点击：Chrome 会把 (info, tab) 一起递进来。 */
function clickSide(env, tab, over = {}) {
  env.chrome.contextMenus.onClicked._emit(
    { menuItemId: 'dc:side', windowId: tab.windowId, tab, ...over },
    tab
  );
}

/** 有没有把 sidepanel.html 开成一个普通标签页（= 兜底路径被走到）。 */
const openedAsTab = (env) =>
  [...env.tabs.values()].some((t) => String(t.url).includes('sidepanel.html'));

test('侧边栏：右键菜单先按 tabId 开（点的是哪一页就开哪一页的侧边栏）', async () => {
  const { env, app } = await boot();
  const tab = env.addTab(7, 'https://one.test/');
  await app.flush();

  clickSide(env, tab);
  await tick();

  assert.deepEqual(env.chrome.sidePanel.attempts[0], { tabId: 7 }, '第一次尝试必须带 tabId');
  assert.ok(env.chrome.sidePanel.openedWith, '侧边栏要真的被打开');
  assert.equal(openedAsTab(env), false, '开成了侧边栏就不该再多开一个标签页');
});

test('侧边栏：两次尝试在同一拍里发出（被拒后再试已经没有手势了）', async () => {
  const { env, app } = await boot();
  const tab = env.addTab(7, 'https://one.test/');
  await app.flush();

  clickSide(env, tab);
  // **不 await**：手势只在这一拍有效，第二次尝试必须现在就发出去。
  // 等 promise 落定再试，Chrome 一定回 "may only be called in response to
  // a user gesture"，于是永远掉进"开一个标签页"那一档。
  assert.deepEqual(
    env.chrome.sidePanel.attempts,
    [{ tabId: 7 }, { windowId: 1 }],
    '两个参数要当场都试一遍'
  );
});

test('侧边栏：tabId 被拒就由同一拍的 windowId 兜住（不开标签页）', async () => {
  const { env, app } = await boot();
  const tab = env.addTab(7, 'https://one.test/');
  await app.flush();

  env.chrome.sidePanel.failTimes = 1;
  clickSide(env, tab);
  await tick();

  assert.equal(env.chrome.sidePanel.attempts.length, 2, '两种参数都要试');
  assert.deepEqual(env.chrome.sidePanel.openedWith, { windowId: 1 });
  assert.equal(openedAsTab(env), false, '第二次成功了就不该再开标签页');
});

test('侧边栏：两种参数都不行才开标签页，并且把原因写在地址里', async () => {
  const { env, app } = await boot();
  const tab = env.addTab(7, 'https://one.test/');
  await app.flush();

  env.chrome.sidePanel.failTimes = 9;
  clickSide(env, tab);
  await tick();

  const page = [...env.tabs.values()].find((t) => String(t.url).includes('sidepanel.html'));
  assert.ok(page, '兜底必须真的开出一个页面，不能什么都不发生');
  assert.match(decodeURIComponent(page.url), /\?why=.*user gesture/);
});

test('侧边栏：没有 windowId 也不至于退化成 open({})', async () => {
  const { env, app } = await boot();
  const tab = env.addTab(7, 'https://one.test/');
  await app.flush();

  // 两个来源都拿不到窗口：`info.windowId` 空、`tab.windowId` 也没有。
  // 这时只能按 tabId 开 —— 绝不能把空对象交给 Chrome（`open({})` 没有目标，
  // 必然被拒，于是退回"开一个标签页"）。
  const bare = { ...tab, windowId: undefined };
  env.chrome.contextMenus.onClicked._emit({ menuItemId: 'dc:side', tab: bare }, bare);
  await tick();

  assert.deepEqual(env.chrome.sidePanel.attempts, [{ tabId: 7 }], '不该出现空参数调用');
  assert.deepEqual(env.chrome.sidePanel.openedWith, { tabId: 7 });
  assert.equal(openedAsTab(env), false);
});

test('侧边栏：浏览器没有 sidePanel 接口时直接开页面并说明原因', async () => {
  const { env, app } = await boot();
  const tab = env.addTab(7, 'https://one.test/');
  await app.flush();

  delete env.chrome.sidePanel;
  clickSide(env, tab);
  await tick();

  const page = [...env.tabs.values()].find((t) => String(t.url).includes('sidepanel.html'));
  assert.ok(page);
  assert.match(decodeURIComponent(page.url), /why=/);
});
