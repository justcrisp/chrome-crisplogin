/**
 * 「这个容器里有哪些站点」—— 卡片上「站点」那个入口。
 *
 * 两件事必须真的测到，否则界面上只是"点了一下，看起来没反应"：
 *   1. 列表只列**这个容器自己**的快照。别的容器的号在这台机器上确实存在，
 *      但不该出现在这个容器的菜单里 —— 点下去 vault 也会拒。
 *   2. 点一行之后：该灌的快照灌进去（行里带的是哪条就灌哪条），
 *      已经在生效的**不再重灌**（重灌 = 抹掉现状 + 页面重载，代价很实在）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createMockChrome } from './mock-chrome.mjs';
import { createApp } from '../src/background/app.js';

function cookie(over = {}) {
  return {
    name: 'sid',
    value: 'A',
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
  const env = createMockChrome({ cookies: [cookie()], ...seed });
  const app = createApp(env.chrome);
  app.start();
  await app.bootstrap();
  return { env, app };
}

const tabByUrl = (env, needle) =>
  [...env.tabs.values()].find((t) => String(t.url || '').includes(needle)) || null;
const navigations = (env) => env.calls.filter((c) => c.type === 'tab.update').length;

/** 建一个自定义容器，并在它名下给 site.test 存一条快照。 */
async function seedTempWithSnapshot({ autoSnapshot = false } = {}) {
  const { env, app } = await boot();
  env.addTab(1, 'https://site.test/');
  await app.flush();

  const temp = await app.createSession({ mode: 'isolated', url: 'https://site.test/a' });
  await app.flush();
  const tab = tabByUrl(env, 'site.test/a');

  // 先让虚拟 jar 里真的有一条 cookie。
  // 不这么做的话，存出来的快照是空的 —— "灌回去了没有"根本测不出来
  // （空快照灌进去也是空的，两种情况在断言上长得一模一样）。
  env.ev.webRequestHeaders._emit({
    tabId: tab.id,
    url: 'https://site.test/a',
    responseHeaders: [
      { name: 'set-cookie', value: 'sid=tempA; Path=/; Secure; HttpOnly; SameSite=Lax' },
    ],
  });
  await app.flush();

  const p = await app.snapshotDomain('site.test', '工作号', { sessionId: temp.id });
  if (autoSnapshot) await app.setPolicy('site.test', { autoSnapshot: true });
  return { env, app, temp, tab, p };
}

test('站点列表：只列这个容器自己的快照，带上站点与地址', async () => {
  const { env, app, temp, p } = await seedTempWithSnapshot();
  // 默认容器在同一个站上也有一条 —— 它不该出现在自定义容器的列表里
  await app.snapshotDomain('site.test', '主号');

  const mine = await app.sitesForSession(await app.sessions.get(temp.id));
  assert.equal(mine.length, 1, '别的容器的号不能混进来');
  assert.equal(mine[0].snapshotId, p.id);
  assert.equal(mine[0].domain, 'site.test');
  assert.equal(mine[0].name, '工作号');
  assert.match(mine[0].url, /^https:\/\/site\.test\//, '要给出可点的地址');
  assert.equal(mine[0].active, true, '正在用的那条要标出来（列表里排最前）');
  assert.ok(env.tabs.size > 0);
});

test('站点列表：地址里不能带扩展自己的同步标记', async () => {
  const { app, temp } = await seedTempWithSnapshot();
  const mine = await app.sitesForSession(await app.sessions.get(temp.id));
  assert.equal(
    mine[0].url.includes('__crisplogin__'),
    false,
    'token 属于某一次身份，不能跟着网址到处跑'
  );
});

test('站点列表：空容器返回空数组（不是"全部站点"）', async () => {
  const { app } = await boot();
  const temp = await app.createSession({ mode: 'isolated' });
  await app.flush();
  assert.deepEqual(await app.sitesForSession(await app.sessions.get(temp.id)), []);
});

test('点站点：此前选过的快照没生效 → 先灌进去，再把这一页开出来', async () => {
  const { env, app, temp, p } = await seedTempWithSnapshot();

  // 摆成"浏览器重启过"的样子：jar 与收据都没了，指针还在
  await env.chrome.storage.session.set({ appliedSnapshots: {}, switchGuard: {} });
  await app.flush();

  const r = await app.openSiteInSession(await app.sessions.get(temp.id), {
    domain: 'site.test',
    url: 'https://site.test/inbox',
    snapshotId: p.id,
  });
  await app.flush();

  assert.equal(r.appliedSnapshot, p.id, '行里带的是哪条就灌哪条');
  const status = await app.statusFor('site.test', { sessionId: temp.id });
  assert.ok(status.counts.cookies > 0, 'cookie 必须真的进了这个容器的虚拟 jar');
  assert.ok(tabByUrl(env, 'site.test/inbox'), '要真的把这一页开出来');
});

test('点站点：快照已经在生效 → 只开页，不再抹一遍重灌', async () => {
  const { env, app, temp, p } = await seedTempWithSnapshot();
  assert.equal(
    (await app.sessions.get(temp.id)).active['site.test'],
    p.id,
    '前提：存完快照之后它就在用'
  );

  const before = navigations(env);
  const r = await app.openSiteInSession(await app.sessions.get(temp.id), {
    domain: 'site.test',
    url: 'https://site.test/inbox',
    snapshotId: p.id,
  });
  await app.flush();

  assert.equal(r.appliedSnapshot, p.id);
  assert.ok(tabByUrl(env, 'site.test/inbox'), '新的一页还是要开出来');
  // 重灌会冻结并重载已有标签页；这里只该多出一次"打开新页"的导航
  const after = navigations(env);
  assert.ok(
    after - before <= 1,
    `已经在用这条快照时不该重灌（多出了 ${after - before} 次导航）`
  );
});

test('点站点：拿别人的快照 id 也不给灌（当成没指定）', async () => {
  const { env, app, temp, p } = await seedTempWithSnapshot();
  const normal = await app.snapshotDomain('site.test', '主号');

  const before = navigations(env);
  const r = await app.openSiteInSession(await app.sessions.get(temp.id), {
    domain: 'site.test',
    url: 'https://site.test/x',
    snapshotId: normal.id,
  });
  await app.flush();

  assert.equal(r.appliedSnapshot, '', '不属于这个容器的快照不能灌');
  assert.equal(
    (await app.sessions.get(temp.id)).active['site.test'],
    p.id,
    '指针也不能被改成别人的快照（原来是自己的那条）'
  );
  assert.ok(tabByUrl(env, 'site.test/x'), '页还是照开');
  assert.ok(navigations(env) > before);
});

test('点站点：没有快照也能开（容器里就是空的）', async () => {
  const { env, app } = await boot();
  const temp = await app.createSession({ mode: 'isolated' });
  await app.flush();

  const r = await app.openSiteInSession(await app.sessions.get(temp.id), {
    domain: 'example.com',
    url: 'https://example.com/',
  });
  await app.flush();

  assert.equal(r.appliedSnapshot, '');
  assert.ok(tabByUrl(env, 'example.com'), '没有快照也该开得出来');
});

test('点站点：缺站点直接报错，别开一个空白页', async () => {
  const { app } = await boot();
  const temp = await app.createSession({ mode: 'isolated' });
  await app.flush();
  const session = await app.sessions.get(temp.id);
  await assert.rejects(() => app.openSiteInSession(session, { domain: '' }), /缺少站点/);
});
