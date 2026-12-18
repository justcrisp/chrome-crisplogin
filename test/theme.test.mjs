/**
 * 主题：设置里存什么、首屏怎么落地。
 *
 * 这一版加主题，真正容易坏的地方有两处，都不是"颜色好不好看"：
 *
 * 1. 脏值。`settings.theme` 从 storage 里读出来，中间可能被旧版本、手改、
 *    或者某个写坏的 patch 塞进任意字符串。`getSettings()` 是浅合并，不做校验，
 *    所以校验只能落在 `setSettings` 上。要是漏了，`data-theme` 会变成
 *    `data-theme="purple"`，所有 `[data-theme="dark"]` 选择器一起失效 ——
 *    页面变成"变量没定义"的半白半透明状态，比不换主题难看得多。
 *
 * 2. 首屏闪白。`chrome.storage.local` 只有异步接口，而 module 脚本是 defer 的，
 *    等它跑完第一帧已经画完了。所以 theme.js 必须是 head 里的普通脚本，
 *    靠 localStorage 镜像同步落地。这条只能真的把文件跑起来才验得到 ——
 *    于是下面用 vm 造一个假 window 把 theme.js 原样执行一遍。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { createMockChrome } from './mock-chrome.mjs';
import { createApp } from '../src/background/app.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const THEME_SRC = readFileSync(path.join(HERE, '..', 'src', 'shared', 'theme.js'), 'utf8');

async function boot() {
  const env = createMockChrome({ language: 'zh-CN' });
  const app = createApp(env.chrome);
  app.start();
  await app.bootstrap();
  return { env, app };
}

/* ------------------------------------------------- 一、设置里的 theme 字段 */

test('主题：没设置过时默认 auto', async () => {
  const { app } = await boot();
  const s = await app.getSettings();
  assert.equal(s.theme, 'auto');
});

test('主题：存进去能原样读回来', async () => {
  const { app } = await boot();
  await app.setSettings({ theme: 'dark' });
  assert.equal((await app.getSettings()).theme, 'dark');

  await app.setSettings({ theme: 'light' });
  assert.equal((await app.getSettings()).theme, 'light');
});

test('主题：脏值被夹回 auto，而不是原样落盘', async () => {
  const { env, app } = await boot();

  for (const junk of ['purple', '', null, 42, {}, 'DARK', undefined]) {
    await app.setSettings({ theme: junk });
    const s = await app.getSettings();
    assert.equal(s.theme, 'auto', `patch.theme=${String(junk)} 应被夹回 auto`);
    // 关键：脏值不能落到 storage 里 —— theme.js 是拿 storage 里的值重绘的
    const raw = await env.chrome.storage.local.get('settings');
    assert.equal(raw.settings.theme, 'auto');
  }
});

test('主题：改主题不会顺手把别的设置重置掉', async () => {
  const { app } = await boot();
  await app.setSettings({ nearTab: true, autoGroup: true });
  await app.setSettings({ theme: 'dark' });

  const s = await app.getSettings();
  assert.equal(s.theme, 'dark');
  assert.equal(s.nearTab, true, 'nearTab 被主题写丢了');
  assert.equal(s.autoGroup, true, 'autoGroup 被主题写丢了');
});

test('主题：走 SET_SETTINGS 消息通道也能改（设置页点按钮走的就是这条路）', async () => {
  const { app } = await boot();
  const res = await app.handleMessage({ type: 'SET_SETTINGS', patch: { theme: 'light' } });
  assert.equal(res.theme, 'light');
  assert.equal((await app.getSettings()).theme, 'light');
});

/* ------------------------------------- 二、theme.js 的首屏落地（假 DOM 里真跑） */

function makeRoot() {
  const attrs = new Map();
  return {
    attrs,
    style: {},
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    getAttribute(k) {
      return attrs.has(k) ? attrs.get(k) : null;
    },
  };
}

/**
 * 把 theme.js 跑起来。
 *
 * `defer` 用来控制 storage.local.get 的回调什么时候触发：默认先压着，
 * 这样才能断言"异步还没回来，第一帧已经是对的颜色"。
 */
function runTheme({ ls = null, stored = undefined, systemDark = false } = {}) {
  const root = makeRoot();
  const lsMap = new Map(ls === null ? [] : [['crisp:theme', ls]]);
  const storeMap = new Map(stored === undefined ? [] : [['settings', { theme: stored }]]);
  const pending = [];
  const changeListeners = [];
  const mqListeners = [];

  const mq = {
    matches: systemDark,
    addEventListener(type, fn) {
      if (type === 'change') mqListeners.push(fn);
    },
  };

  const ctx = { console };
  ctx.window = ctx;
  ctx.document = { documentElement: root };
  ctx.localStorage = {
    getItem(k) {
      return lsMap.has(k) ? lsMap.get(k) : null;
    },
    setItem(k, v) {
      lsMap.set(k, String(v));
    },
  };
  ctx.matchMedia = () => mq;
  ctx.chrome = {
    storage: {
      local: {
        get(key, cb) {
          pending.push(() => cb({ [key]: storeMap.get(key) }));
        },
      },
      onChanged: {
        addListener(fn) {
          changeListeners.push(fn);
        },
      },
    },
  };

  createContext(ctx);
  runInContext(THEME_SRC, ctx);

  return {
    root,
    theme: () => root.getAttribute('data-theme'),
    mode: () => root.getAttribute('data-theme-mode'),
    colorScheme: () => root.style.colorScheme,
    ls: () => lsMap.get('crisp:theme') || null,
    /** 放行挂起的 storage.local.get 回调 */
    flushStorage() {
      for (const fn of pending.splice(0)) fn();
    },
    /** 模拟别的页面 SET_SETTINGS 之后 storage 变化广播过来 */
    fireChange(theme) {
      for (const fn of changeListeners) fn({ settings: { newValue: { theme } } }, 'local');
    },
    fireSystemChange(dark) {
      mq.matches = dark;
      for (const fn of mqListeners) fn({ matches: dark });
    },
    api: () => ctx.window.crispTheme,
  };
}

test('theme.js：localStorage 里有值就同步落地，不等 storage 异步回调', () => {
  const t = runTheme({ ls: 'dark' });
  // 一行 pending 都还没放行，颜色就已经对了 —— 这就是不闪白的前提
  assert.equal(t.theme(), 'dark');
  assert.equal(t.mode(), 'dark');
  assert.equal(t.colorScheme(), 'dark', '原生控件（滚动条/select 弹层）靠 color-scheme 上色');
});

test('theme.js：镜像为空时按 auto 落地，不留下未定义状态', () => {
  const t = runTheme({ ls: null, systemDark: false });
  assert.equal(t.theme(), 'light');
  assert.equal(t.mode(), 'auto');
});

test('theme.js：镜像里是脏值也不会让 data-theme 变成乱码', () => {
  const t = runTheme({ ls: 'purple' });
  assert.equal(t.theme(), 'light', '脏值应按 auto 处理');
  assert.equal(t.mode(), 'auto');
});

test('theme.js：auto 跟随系统深浅色', () => {
  const t = runTheme({ ls: 'auto', systemDark: true });
  assert.equal(t.theme(), 'dark');

  t.fireSystemChange(false);
  assert.equal(t.theme(), 'light');

  // 已经手动选了 light，系统再变也不该动
  t.api().paint('light');
  t.fireSystemChange(true);
  assert.equal(t.theme(), 'light', '手动指定后不应再跟随系统');
});

test('theme.js：storage 里的值优先于镜像，并回写镜像', () => {
  const t = runTheme({ ls: 'light', stored: 'dark' });
  assert.equal(t.theme(), 'light', '异步还没回来，先用镜像');

  t.flushStorage();
  assert.equal(t.theme(), 'dark', 'storage 是 source of truth');
  assert.equal(t.ls(), 'dark', '镜像要跟着对齐，下次首屏才不会闪');
});

test('theme.js：storage 里是脏值就忽略，不覆盖已落地的主题', () => {
  const t = runTheme({ ls: 'dark', stored: 'neon' });
  t.flushStorage();
  assert.equal(t.theme(), 'dark');
  assert.equal(t.ls(), 'dark');
});

test('theme.js：别的页面改主题，这边靠 onChanged 跟着重绘', () => {
  const t = runTheme({ ls: 'light' });
  t.fireChange('dark');
  assert.equal(t.theme(), 'dark');
  assert.equal(t.ls(), 'dark');

  // 只关心 settings 这一个 key，别的 key 变化不该误触发
  t.fireChange(undefined);
  assert.equal(t.theme(), 'dark', '没有 theme 字段的变更应被忽略');
});
