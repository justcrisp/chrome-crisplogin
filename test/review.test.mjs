/**
 * 评价提示（啊哈时刻）。
 *
 * 判据只有两条，都放在后台一处算：
 *   · 存下**第 2 条**快照 —— "有号可切了"；
 *   · **切了 3 次**号 —— 真的用上了。
 * 第一次存快照不算：那时候用户还不知道这东西值不值，问了只会换来一个差评。
 *
 * 界面只读一个 `due` 布尔值。判断放两处（popup 一份、侧边栏一份）的后果是
 * 两边各弹一次，或者一个弹一个不弹 —— 这类 bug 只有用户会同时看到。
 */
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
  const env = createMockChrome({
    language: 'zh-CN',
    cookies: [cookie()],
    siteStorage: { 'https://site.test': { localStorage: { token: 't1' } } },
    ...seed,
  });
  const app = createApp(env.chrome);
  app.start();
  await app.bootstrap();
  env.addTab(1, 'https://site.test/');
  await app.flush();
  return { env, app };
}

const review = async (app) => (await app.handleMessage({ type: 'STATUS', domain: 'site.test' })).review;
const stored = async (env) => env.local.get('review') || {};

test('第 1 条快照不点亮提示（用户还不知道值不值）', async () => {
  const { app } = await boot();
  await app.snapshotDomain('site.test', '号1');
  assert.equal((await review(app)).due, false);
});

test('存下第 2 条快照就是啊哈时刻', async () => {
  const { app } = await boot();
  await app.snapshotDomain('site.test', '号1');
  await app.snapshotDomain('site.test', '号2');
  assert.equal((await review(app)).due, true);
});

test('切 3 次号也点亮（存过 1 条，靠切号次数够）', async () => {
  /* 种一个"已经切过 2 次、只存过 1 条"的状态：再切一次就该点亮，
     而这一次的自动存档只把 snapshots 推到 1，不会走"第 2 条快照"那条路。 */
  const { env, app } = await boot({ local: { review: { switches: 2, snapshots: 1 } } });
  await app.switchAccount('site.test');
  assert.equal((await stored(env)).switches, 3, '切号要计数');
  assert.equal((await review(app)).due, true);
});

test('「以后再说」之后 30 天内不再亮，哪怕又存了快照', async () => {
  const { env, app } = await boot();
  await app.snapshotDomain('site.test', '号1');
  await app.snapshotDomain('site.test', '号2');
  assert.equal((await review(app)).due, true);

  await app.handleMessage({ type: 'REVIEW_SNOOZE' });
  assert.equal((await review(app)).due, false);
  assert.ok((await stored(env)).snoozedUntil > Date.now(), '要记一个未来时间');

  await app.snapshotDomain('site.test', '号3');
  assert.equal((await review(app)).due, false, '打盹期间再攒数据也不能再问一次');
});

test('评过之后永不再问', async () => {
  const { env, app } = await boot();
  await app.snapshotDomain('site.test', '号1');
  await app.snapshotDomain('site.test', '号2');

  await app.handleMessage({ type: 'REVIEW_RATED' });
  assert.equal((await review(app)).due, false);
  assert.ok((await stored(env)).ratedAt > 0);

  /* 之后无论怎么用都不再亮：已经请人评过一次了，再问就是骚扰 */
  await app.switchAccount('site.test');
  await app.snapshotDomain('site.test', '号3');
  assert.equal((await review(app)).due, false);
});
