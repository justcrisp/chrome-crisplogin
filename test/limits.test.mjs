/**
 * 免费档的数量上限 + PRO 闸门。
 *
 * 这一组守的是「付费墙到底拦在哪一层」：
 *
 *   1. **后台必须自己拦。** 界面那道闸门只负责"点了先说明为什么不行"；
 *      如果后台不拦，一条手发的消息就能绕过全部限制 —— 那它就不是限制，
 *      只是一个提示。
 *   2. **只拦新增，不删存量。** 退款 / 到期之后，用户已经建好的 5 个容器、
 *      20 条快照必须原样留着。把数据扣下当欠费抵押品，等于用他的账号威胁他。
 *   3. **关掉永远允许。** 降级用户必须能把自己身上还亮着的 PRO 开关关掉，
 *      否则他被锁在一个自己关不掉的状态里（这是上一版真被报过的问题）。
 *
 * 免费档的额度是 1 个自定义容器 / 每个容器 3 条快照 / 1 条出口代理。
 * 用例里都显式传 `plan: 'free'`，不依赖 mock 的默认值 —— 默认是 PRO，
 * 因为绝大多数用例测的是功能本身，不是额度。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createMockChrome } from './mock-chrome.mjs';
import { createApp } from '../src/background/app.js';
import { LIMITS, licensePro, licenseView } from '../src/background/license.js';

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
  /* 存快照要读页面存储，而页面存储只能从"这个域的一个标签页"里读 */
  env.addTab(1, 'https://site.test/');
  await app.flush();
  return { env, app };
}

const free = () => boot({ plan: 'free' });
const saveProxy = (app, input) =>
  app.handleMessage({ type: 'SAVE_PROXY', proxy: { scheme: 'socks5', port: 1080, ...input } });
/** 代理库当前有几条（`PROXIES` 是界面读的那份，和库里一致）。 */
const proxyCount = async (app) => (await app.handleMessage({ type: 'PROXIES' })).list.length;

/** 把授权记录换成"已过期"，模拟退款 / 到期。 */
async function expire(env) {
  await env.chrome.storage.local.set({
    license: { plan: 'pro', state: 'expired', expiresAt: 1, code: 'CLG-TEST' },
  });
}

/* ------------------------------------------------------------ 档位本身 */

test('免费档额度：1 个自定义容器 / 每容器 3 条快照 / 1 条出口代理', () => {
  assert.deepEqual({ ...LIMITS.free }, { containers: 1, snapshots: 3, proxies: 1 });
  assert.deepEqual({ ...LIMITS.pro }, { containers: 0, snapshots: 0, proxies: 0 }, 'PRO 用 0 表示不限');
});

test('licensePro：revoked / unbound / expired 一律不算 PRO，grace 算', () => {
  const base = { plan: 'pro', expiresAt: 0 };
  assert.equal(licensePro({ ...base, state: 'active' }), true);
  assert.equal(licensePro({ ...base, state: 'grace' }), true, '宽限期仍然可用');
  assert.equal(licensePro({ ...base, state: 'revoked' }), false);
  assert.equal(licensePro({ ...base, state: 'unbound' }), false);
  assert.equal(licensePro({ ...base, state: 'expired' }), false);
  assert.equal(licensePro(null), false);
  assert.equal(licensePro({ plan: 'free' }), false);
  /* 老记录没有 state：按到期时间判（0 = 永久） */
  assert.equal(licensePro({ plan: 'pro', expiresAt: 0 }), true);
  assert.equal(licensePro({ plan: 'pro', expiresAt: 1 }), false);
});

test('licenseView：界面拿到的限额跟着档位走，且不泄露令牌', () => {
  const v = licenseView({ plan: 'pro', state: 'active', code: 'CLG-ABC' });
  assert.equal(v.plan, 'pro');
  assert.deepEqual({ ...v.limits }, { ...LIMITS.pro });
  assert.equal(v.code, 'CLG-ABC', '授权码要给用户回显（那是他自己的东西）');
  assert.equal('jwt' in v, false);
  assert.deepEqual({ ...licenseView(null).limits }, { ...LIMITS.free });
});

/* ------------------------------------------------------------ 容器额度 */

test('免费档：除默认容器外只能有 1 个自定义容器', async () => {
  const { app } = await free();
  const first = await app.createSession({ mode: 'isolated' });
  assert.ok(first.id);

  await assert.rejects(
    () => app.createSession({ mode: 'isolated' }),
    /免费版最多 1 个自定义容器/,
    '第 2 个自定义容器要被拦下'
  );
  assert.equal((await app.sessions.list()).filter((s) => s.id !== 'normal').length, 1);

  /* 默认容器不占额度：它本来就在，删不掉也建不出来 */
  const def = await app.sessions.getDefault();
  assert.equal(def.id, 'normal');
});

test('PRO：容器数量不设上限', async () => {
  const { app } = await boot();
  for (let i = 0; i < 4; i++) await app.createSession({ mode: 'isolated' });
  assert.equal((await app.sessions.list()).length, 5, '默认容器 + 4 个自定义容器');
});

test('降级之后存量容器原样留着，只是不能再新建', async () => {
  const { env, app } = await boot();
  for (let i = 0; i < 3; i++) await app.createSession({ mode: 'isolated' });
  const before = (await app.sessions.list()).length;

  await expire(env);

  assert.equal((await app.sessions.list()).length, before, '已经建好的容器一个都不能少');
  await assert.rejects(() => app.createSession({ mode: 'isolated' }), /免费版最多 1 个自定义容器/);
});

/* ------------------------------------------------------------ 快照额度 */

test('免费档：每个容器最多 3 条快照，第 4 条被拦', async () => {
  const { app } = await free();
  const def = await app.sessions.getDefault();

  for (let i = 1; i <= 3; i++) {
    const p = await app.snapshotDomain('site.test', `号${i}`, { sessionId: def.id });
    assert.ok(p && p.id, `第 ${i} 条应该存得下来`);
  }
  await assert.rejects(
    () => app.snapshotDomain('site.test', '号4', { sessionId: def.id }),
    /每个容器最多 3 条快照/
  );
});

test('免费档：快照额度按容器分别算，别的容器不占这个容器的名额', async () => {
  const { app } = await free();
  const def = await app.sessions.getDefault();
  /* 这个容器自己也要有一个该域的标签页，否则读不到页面存储（不是额度的问题） */
  await app.createSession({ mode: 'isolated', url: 'https://site.test/b' });
  await app.flush();
  const temp = (await app.sessions.list()).find((s) => s.id !== def.id);

  for (let i = 1; i <= 3; i++) {
    await app.snapshotDomain('site.test', `默认${i}`, { sessionId: def.id });
  }
  /* 默认容器已经满了，但自定义容器一条都还没有 —— 它自己的 3 条照存 */
  const p = await app.snapshotDomain('site.test', '临时1', { sessionId: temp.id });
  assert.ok(p && p.id);
  assert.equal((await app.profilesFor('site.test', temp.id)).length, 1);
  assert.equal((await app.profilesFor('site.test', def.id)).length, 3);
});

test('免费档：复制快照也占额度（点两下「复制」不能绕过上限）', async () => {
  const { app } = await free();
  const def = await app.sessions.getDefault();
  const first = await app.snapshotDomain('site.test', '号1', { sessionId: def.id });
  await app.snapshotDomain('site.test', '号2', { sessionId: def.id });
  await app.snapshotDomain('site.test', '号3', { sessionId: def.id });

  await assert.rejects(
    () => app.copyProfile('site.test', first.id, { sessionId: def.id }),
    /每个容器最多 3 条快照/,
    '复制是新增的另一个入口，额度得一起管'
  );
});

/* ------------------------------------------------------------ 代理额度 */

test('免费档：出口代理最多 1 条；改已有的那条不算新增', async () => {
  const { app } = await free();
  const saved = await saveProxy(app, { host: '127.0.0.1', port: 7890, name: '本机' });
  assert.ok(saved.proxy && saved.proxy.id);

  await assert.rejects(
    () => saveProxy(app, { host: '10.0.0.2', port: 1080, name: '第二条' }),
    /免费版最多 1 条出口代理/
  );

  /* 改同一条（带 id）是编辑，不是新增 */
  const again = await saveProxy(app, {
    id: saved.proxy.id,
    host: '127.0.0.1',
    port: 7891,
    name: '本机（改端口）',
  });
  assert.equal(again.proxy.id, saved.proxy.id);
  assert.equal(await proxyCount(app), 1);
});

test('免费档：批量导入（Clash）存到上限为止，剩下的如实报失败', async () => {
  const { app } = await free();
  const r = await app.handleMessage({
    type: 'SAVE_PROXIES',
    proxies: [
      { scheme: 'socks5', host: '127.0.0.1', port: 7890, name: 'a' },
      { scheme: 'socks5', host: '127.0.0.1', port: 7891, name: 'b' },
      { scheme: 'socks5', host: '127.0.0.1', port: 7892, name: 'c' },
    ],
  });
  assert.equal(r.saved, 1, '整批拒掉的话，用户明明有资格留 1 条却一条都没进来');
  assert.equal(r.failed.length, 2);
  assert.match(r.failed[0], /免费版最多 1 条出口代理/);
  assert.equal(await proxyCount(app), 1);
});

/* ------------------------------------------------------------ PRO 闸门 */

test('PRO 闸门：临近 Tab / 新窗口 打开要 PRO，关掉永远允许', async () => {
  const { app } = await free();
  for (const key of ['nearTab', 'tempNewWindow']) {
    const err = await app
      .handleMessage({ type: 'SET_SETTINGS', patch: { [key]: true } })
      .then(() => null, (e) => e);
    assert.ok(err, `${key} 打开时应该被拦`);
    assert.equal(err.code, 'PRO', '界面靠这个 code 决定"弹升级引导"还是"当普通报错"');

    /* 关掉是撤销，不拦 —— 否则降级用户关不掉自己身上亮着的开关 */
    const next = await app.handleMessage({ type: 'SET_SETTINGS', patch: { [key]: false } });
    assert.equal(!!next[key], false);
  }
});

test('PRO 闸门：换 UA 要 PRO，改回「不修改」不要', async () => {
  const { app } = await free();
  const def = await app.sessions.getDefault();

  const err = await app
    .handleMessage({ type: 'SET_SESSION_UA', id: def.id, ua: 'safari-mac' })
    .then(() => null, (e) => e);
  assert.ok(err, '换成假身份应该被拦');
  assert.equal(err.code, 'PRO');
  assert.equal((await app.sessions.get(def.id)).ua, '', '被拦下之后不能落盘');

  /* 空串 = 下拉框的「不修改」，是一次撤销，必须放行 */
  const view = await app.handleMessage({ type: 'SET_SESSION_UA', id: def.id, ua: '' });
  assert.equal(view.ua, '');
});

test('PRO 闸门：「带上当前状态」要 PRO，「仅打开网址」不要', async () => {
  const { app } = await free();
  const def = await app.sessions.getDefault();
  const temp = await app.createSession({ mode: 'isolated' });

  const err = await app
    .handleMessage({
      type: 'OPEN_IN_SESSION',
      id: temp.id,
      url: 'https://site.test/a',
      carryState: true,
      sessionId: def.id,
    })
    .then(() => null, (e) => e);
  assert.ok(err, '搬登录态是付费能力');
  assert.equal(err.code, 'PRO');

  /* 只开一页是免费的 —— 不能因为另一档要钱就把整个动作藏起来 */
  const r = await app.handleMessage({
    type: 'OPEN_IN_SESSION',
    id: temp.id,
    url: 'https://site.test/a',
    sessionId: def.id,
  });
  assert.ok(r.tabId, '「仅打开网址」照常打开');
});

test('PRO 闸门：「选择快照站点」点进去要 PRO（菜单项本身照常显示）', async () => {
  const { app } = await free();
  const temp = await app.createSession({ mode: 'isolated' });

  /* 清单本身不拦：菜单里要能看见这个容器有哪些站，点进去才拦 */
  const list = await app.handleMessage({ type: 'SESSION_SITES', id: temp.id });
  assert.ok(Array.isArray(list.sites));

  const err = await app
    .handleMessage({ type: 'OPEN_SITE_IN_SESSION', id: temp.id, domain: 'site.test' })
    .then(() => null, (e) => e);
  assert.ok(err);
  assert.equal(err.code, 'PRO');
});

test('「我去激活」直接落到设置页的授权那一栏', async () => {
  const { env, app } = await free();

  /*
   * 提示里那句「这是 PRO 功能。」后面必须有一个能点的出口，而且点完要
   * **停在授权那一栏** —— `openOptionsPage()` 不接受 hash，打开是页首，
   * 用户还得自己在九个分组里找。
   */
  const r = await app.handleMessage({ type: 'OPEN_OPTIONS', section: 'license' });
  assert.equal(r.section, 'license');
  const hit = env.calls.filter((c) => c.type === 'tab.create').pop();
  assert.ok(hit, '要真的开一个标签页');
  assert.match(hit.url, /src\/options\/options\.html#license$/);

  /* 没给 section 时退回原来的入口（设置页首页），不能拼出一个 "#undefined" */
  await app.handleMessage({ type: 'OPEN_OPTIONS' });
  assert.equal(env.calls.filter((c) => c.type === 'tab.create').length, 1, '不该再开一个标签页');
});
