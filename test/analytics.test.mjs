/**
 * analytics.test.mjs —— 功能使用统计（GA4 测量协议）
 *
 * 这个模块有三条不能破的线，测试就照着这三条写：
 *
 *   1. **没配就一个请求都不发。** 开发构建 / 测试 / 用户自己 clone 下来的
 *      源码都是"没配"。破了这条的后果不是多几条数据，是每台开发机都在往
 *      生产属性灌脏数据，而且没人会想到去查。
 *   2. **只发形状，不发内容。** 参数里不许出现 URL / 域名 / 标题。
 *      破了这条是隐私问题，不是数据质量问题。
 *   3. **统计失败不能影响功能。** track() 必须同步、不抛、不返回 Promise。
 *
 * 所以下面大量断言都是"**没有**发生什么"，而不是"发生了什么"。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadInjected, loadVerbatim } from './inject.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ANALYTICS_SRC = join(ROOT, 'src', 'shared', 'analytics.js');

/** 打包后的统计配置（与 tools/lib/config.mjs 的 analyticsOf 同构）。 */
const injected = (over = {}) => ({
  CG_ANALYTICS_CFG: {
    kind: 'json',
    value: {
      enabled: true,
      id: 'G-TEST123',
      secret: 's3cret',
      endpoint: 'https://www.google-analytics.com/mp/collect',
      debug: false,
      app: { version: '4.3.0', target: 'chrome', env: 'production' },
      ...over,
    },
  },
});

/** 假 chrome：只实现 storage.local 的两个方法。 */
function fakeChrome(seed = {}) {
  const map = new Map(Object.entries(seed));
  return {
    storage: {
      local: {
        async get(key) {
          const out = {};
          for (const k of Array.isArray(key) ? key : [key]) if (map.has(k)) out[k] = map.get(k);
          return out;
        },
        async set(obj) {
          for (const [k, v] of Object.entries(obj)) map.set(k, v);
        },
      },
    },
  };
}

/** 拦下所有出网请求；返回收集器。 */
function stubFetch() {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init: init || {} });
    return { ok: true, status: 204 };
  };
  return {
    calls,
    restore() { globalThis.fetch = original; },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test('analytics：没打包时整个模块退化为空操作', async () => {
  const mod = await loadVerbatim(ANALYTICS_SRC);
  assert.equal(mod.ANALYTICS_CFG.enabled, false, '源码状态下必须判成"没配"');

  const net = stubFetch();
  try {
    const a = mod.createAnalytics(fakeChrome());
    assert.equal(a.enabled, false);
    a.track('CREATE_SESSION', { foo: 'bar' });
    a.trackAction('CREATE_SESSION', { ok: true });
    a.trackStart();
    await tick();
    await a.flush();
    assert.equal(net.calls.length, 0, '没配统计时一个请求都不许发');
  } finally {
    net.restore();
  }
});

test('analytics：配了 id 但 secret 为空也不发（半套配置等于没配）', async () => {
  const mod = await loadInjected(ANALYTICS_SRC, injected({ secret: '' }));
  assert.equal(mod.ANALYTICS_CFG.enabled, false);

  const net = stubFetch();
  try {
    const a = mod.createAnalytics(fakeChrome());
    a.track('SWITCH');
    await tick();
    await a.flush();
    assert.equal(net.calls.length, 0);
  } finally {
    net.restore();
  }
});

test('analytics：事件名转成 GA4 认的 cg_snake_case', async () => {
  const mod = await loadInjected(ANALYTICS_SRC, injected());
  assert.equal(mod.eventName('CREATE_SESSION'), 'cg_create_session');
  assert.equal(mod.eventName('SAVE_PROXIES'), 'cg_save_proxies');
  // GA4 只认小写字母 / 数字 / 下划线，且必须以字母开头
  for (const action of mod.TRACKED_ACTIONS) {
    assert.match(mod.eventName(action), /^[a-z][a-z0-9_]*$/);
    assert.ok(mod.eventName(action).length <= 40, `${action} 的事件名超过 GA4 的 40 字符上限`);
  }
});

test('analytics：读接口不进白名单（否则 popup 一开就刷屏）', async () => {
  const mod = await loadInjected(ANALYTICS_SRC, injected());
  const tracked = new Set(mod.TRACKED_ACTIONS);
  for (const readOnly of ['STATUS', 'OVERVIEW', 'PROFILES', 'SESSIONS', 'PROXIES',
    'GET_SETTINGS', 'GET_DEFAULTS', 'LIST_POLICIES', 'PING', 'ISOLATION_CONFIG']) {
    assert.ok(!tracked.has(readOnly), `${readOnly} 是界面轮询的读接口，不该进统计`);
  }
  for (const feature of ['CREATE_SESSION', 'SWITCH', 'CREATE_SNAPSHOT', 'SAVE_PROXY',
    'BACKUP_EXPORT', 'LICENSE_ACTIVATE']) {
    assert.ok(tracked.has(feature), `${feature} 是核心功能，必须被统计到`);
  }
});

test('analytics：一条事件 = 一个 POST，地址与内容都对', async () => {
  const mod = await loadInjected(ANALYTICS_SRC, injected());
  const net = stubFetch();
  try {
    const a = mod.createAnalytics(fakeChrome(), { getPlan: async () => 'pro' });
    assert.equal(a.enabled, true);

    a.trackAction('CREATE_SNAPSHOT', { ok: true });
    await tick();
    await a.flush();

    assert.equal(net.calls.length, 1);
    const { url, init } = net.calls[0];
    assert.match(url, /^https:\/\/www\.google-analytics\.com\/mp\/collect\?/);
    assert.match(url, /measurement_id=G-TEST123/);
    assert.match(url, /api_secret=s3cret/);
    assert.equal(init.method, 'POST');
    // SW 可能在下一拍就被回收，普通 fetch 会被掐断
    assert.equal(init.keepalive, true);
    assert.equal(init.credentials, 'omit', '统计请求不该带任何凭据 / cookie');

    const body = JSON.parse(init.body);
    assert.ok(body.client_id, 'GA4 靠 client_id 串会话，缺了会挂在"未知会话"下');
    assert.equal(body.events.length, 1);
    const ev = body.events[0];
    assert.equal(ev.name, 'cg_create_snapshot');
    assert.equal(ev.params.outcome, 'ok');
    assert.equal(ev.params.plan, 'pro');
    assert.equal(ev.params.engagement_time_msec, 1, '没有它事件进不了实时报表');
  } finally {
    net.restore();
  }
});

test('analytics：请求体里没有 URL / 域名 / 标题（隐私红线）', async () => {
  const mod = await loadInjected(ANALYTICS_SRC, injected());
  const net = stubFetch();
  try {
    const a = mod.createAnalytics(fakeChrome());
    // 就算调用方手滑把域名塞进参数，也不该出现 —— 这里验的是"我们传了什么"
    a.trackAction('SWITCH', { ok: false, code: 'PRO' });
    await tick();
    await a.flush();

    const raw = net.calls[0].init.body;
    assert.ok(!raw.includes('://'), '请求体里出现了 URL');
    assert.ok(!/example\.com|mail\.acme|localhost/i.test(raw), '请求体里出现了域名');
    // 失败原因只保留 code 这种枚举值，不带错误文案（文案里可能含用户数据）
    const ev = JSON.parse(raw).events[0];
    assert.equal(ev.params.reason, 'PRO');
    assert.deepEqual(Object.keys(ev.params).sort(),
      ['engagement_time_msec', 'outcome', 'reason']);
  } finally {
    net.restore();
  }
});

test('analytics：白名单外的动作不进队列', async () => {
  const mod = await loadInjected(ANALYTICS_SRC, injected());
  const net = stubFetch();
  try {
    const a = mod.createAnalytics(fakeChrome());
    a.trackAction('STATUS', { ok: true });
    a.trackAction('PING', { ok: true });
    await tick();
    await a.flush();
    assert.equal(net.calls.length, 0, '读接口一条都不该发');
  } finally {
    net.restore();
  }
});

test('analytics：track 是同步的，网络挂掉也不抛', async () => {
  const mod = await loadInjected(ANALYTICS_SRC, injected());
  const original = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('offline'); };
  try {
    const a = mod.createAnalytics(fakeChrome());
    // 不 await、不 try/catch —— 它必须自己吞掉异常
    const ret = a.track('SWITCH', {});
    assert.equal(ret, undefined, 'track 不该返回 Promise（会诱使调用方 await）');
    a.trackAction('SWITCH', { ok: true });
    await tick();
    await a.flush();
  } finally {
    globalThis.fetch = original;
  }
});

test('analytics：client_id 落盘复用（同一个安装认得出是同一个）', async () => {
  const mod = await loadInjected(ANALYTICS_SRC, injected());
  const chrome = fakeChrome();
  const net = stubFetch();
  try {
    const a1 = mod.createAnalytics(chrome);
    a1.track('SWITCH');
    await tick();
    await a1.flush();
    const id1 = JSON.parse(net.calls[0].init.body).client_id;

    // 第二次「唤醒」：新实例、同一份存储
    const a2 = mod.createAnalytics(chrome);
    a2.track('SWITCH');
    await tick();
    await a2.flush();
    const id2 = JSON.parse(net.calls[1].init.body).client_id;

    assert.equal(id1, id2, 'client_id 必须落盘，否则每次唤醒都是新用户');
    assert.ok(id1.length >= 8);
  } finally {
    net.restore();
  }
});
