/**
 * 「自动快照」：打开该域时，自动接上**这个容器**上次用过的快照。
 *
 * 只对**自定义容器**生效 —— 默认容器是浏览器的主容器，登录态该由用户自己掌控，
 * 不该因为"上次用过"就被自动换掉（换号会抹掉它当前的登录态）。
 *
 * 快照从属于容器之后，"上次用过的那条"必须按容器记。以前它存在域级策略里，
 * 谁最后用就指向谁 —— 那等于把别的容器的登录态接到这个容器里来。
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
    cookies: [cookie()],
    siteStorage: { 'https://site.test': { localStorage: { token: 't1' } } },
    ...seed,
  });
  const app = createApp(env.chrome);
  app.start();
  await app.bootstrap();
  return { env, app };
}

const navigations = (env) => env.calls.filter((c) => c.type === 'tab.update').length;
const tabByUrl = (env, needle) =>
  [...env.tabs.values()].find((t) => String(t.url || '').includes(needle)) || null;

/**
 * 建一个自定义容器，并在它名下存一条快照。
 *
 * 快照只能由它的容器创建，所以"上次用过哪条"这件事必须在同一个容器里发生 ——
 * 这也是这版的关键：别的容器存的号，这个容器连看都看不到。
 */
async function seedTempWithSnapshot({ autoSnapshot = true } = {}) {
  const { env, app } = await boot();
  env.addTab(1, 'https://site.test/');
  await app.flush();

  const temp = await app.createSession({ mode: 'isolated', url: 'https://site.test/a' });
  await app.flush();
  const tab = tabByUrl(env, 'site.test/a');
  const p = await app.snapshotDomain('site.test', '工作号', { sessionId: temp.id });

  if (autoSnapshot) {
    await app.handleMessage(
      { type: 'SET_POLICY', domain: 'site.test', patch: { autoSnapshot: true } },
      { tab: { id: tab.id } }
    );
  }
  return { env, app, temp, tab, p };
}

test('自动快照：默认容器不能打开（只对自定义容器生效）', async () => {
  const { env, app } = await boot();
  env.addTab(1, 'https://site.test/');
  await app.flush();

  await assert.rejects(
    () =>
      app.handleMessage(
        { type: 'SET_POLICY', domain: 'site.test', patch: { autoSnapshot: true } },
        { tab: { id: 1 } }
      ),
    /只对自定义容器/,
    '默认容器里这个开关是禁用的，后台也要拒绝'
  );

  const pol = await app.readPolicy('site.test');
  assert.equal(pol ? pol.autoSnapshot : false, false, '拒绝之后策略不能被改掉');
});

test('自动快照：自定义容器可以打开（默认容器不行）', async () => {
  const { env, app } = await boot();
  env.addTab(1, 'https://site.test/');
  await app.flush();

  const temp = await app.createSession({ mode: 'isolated', url: 'https://site.test/a' });
  await app.flush();
  const tab = tabByUrl(env, 'site.test/a');

  await app.handleMessage(
    { type: 'SET_POLICY', domain: 'site.test', patch: { autoSnapshot: true } },
    { tab: { id: tab.id } }
  );
  assert.equal((await app.readPolicy('site.test')).autoSnapshot, true);
  assert.ok(temp.id);
});

test('自动快照：容器重新打开该域，自动接上自己上次用过的快照', async () => {
  const { env, app, temp, p } = await seedTempWithSnapshot();
  assert.equal(
    (await app.sessions.get(temp.id)).active['site.test'],
    p.id,
    '存完快照，这个容器就在用它'
  );
  assert.equal(
    app.sessions.lastProfileFor(await app.sessions.get(temp.id), 'site.test'),
    p.id,
    '「上次用过」的指针也按容器记下了'
  );

  // 关掉标签页（不是登出）：active 被清掉，但 lastProfile 留着 ——
  // 这正是自动快照要接回来的东西。手动登出是另一回事，见下一条。
  await app.sessions.setActive(temp.id, 'site.test', '');
  const afterClose = await app.sessions.get(temp.id);
  assert.equal(afterClose.active['site.test'], undefined, '关页后不再持有快照');
  assert.equal(
    app.sessions.lastProfileFor(afterClose, 'site.test'),
    p.id,
    '关页不清「上次用过」'
  );

  await env.chrome.storage.session.set({ switchGuard: {} });
  const tab = tabByUrl(env, 'site.test/a');
  await app.maybeAutoRestore(await env.chrome.tabs.get(tab.id));
  await app.flush();

  assert.equal(
    (await app.sessions.get(temp.id)).active['site.test'],
    p.id,
    '重新打开该域时，自动接回自己上次那条'
  );
});

/**
 * 手动登出之后不许再自动加载。
 *
 * 登出会清掉 active，而自动快照的条件恰好是"还没用快照" —— 两条凑在一起，
 * 用户点了登出、页面一跳，登录态又被灌回来了。这不是"功能没生效"，
 * 是功能跟用户对着干。
 */
test('自动快照：手动登出后，本次容器不再自动加载快照', async () => {
  const { env, app, temp, p } = await seedTempWithSnapshot();

  await app.logoutDomain('site.test', { sessionId: temp.id, capture: false });
  assert.equal(
    app.sessions.noAutoLoadFor(await app.sessions.get(temp.id), 'site.test'),
    true,
    '登出要留下"这个域别再自动加载"的标记'
  );

  await env.chrome.storage.session.set({ switchGuard: {} });
  const tab = tabByUrl(env, 'site.test/a');
  const before = navigations(env);
  await app.maybeAutoRestore(await env.chrome.tabs.get(tab.id));
  await app.flush();

  assert.equal(
    (await app.sessions.get(temp.id)).active['site.test'],
    undefined,
    '登出就是登出，下一跳不能又把号灌回来'
  );
  assert.equal(navigations(env), before, '也不该冻结页面重载一次');
  assert.ok(p.id);
});

test('自动快照：用户自己再用上快照，登出禁令就解除', async () => {
  const { env, app, temp, p, tab } = await seedTempWithSnapshot();

  await app.logoutDomain('site.test', { sessionId: temp.id, capture: false });
  await app.handleMessage(
    { type: 'RESTORE', domain: 'site.test', id: p.id },
    { tab: { id: tab.id } }
  );
  assert.equal(
    app.sessions.noAutoLoadFor(await app.sessions.get(temp.id), 'site.test'),
    false,
    '用户自己选了快照，就不该继续拦着'
  );

  // 之后标签页被关掉：active 清空，自动快照应该照常工作
  await app.sessions.setActive(temp.id, 'site.test', '');
  await env.chrome.storage.session.set({ switchGuard: {} });
  await app.maybeAutoRestore(await env.chrome.tabs.get(tab.id));
  await app.flush();

  assert.equal(
    (await app.sessions.get(temp.id)).active['site.test'],
    p.id,
    '禁令解除后，自动快照恢复正常'
  );
});

test('自动快照：默认容器不会被自动换号（只对自定义容器生效）', async () => {
  const { env, app } = await boot();
  env.addTab(1, 'https://site.test/');
  await app.flush();
  const p = await app.snapshotDomain('site.test', '工作号');
  await app.setPolicy('site.test', { autoSnapshot: true });
  // 摆成"默认容器当前没有快照"的样子
  await app.sessions.setActive('normal', 'site.test', '');

  const tab = await env.chrome.tabs.get(1);
  const before = navigations(env);
  await app.maybeAutoRestore(tab);
  await app.flush();

  assert.equal(navigations(env), before, '默认容器不该被冻结重载');
  assert.equal(
    (await app.sessions.get('normal')).active['site.test'],
    undefined,
    '也不该被灌上快照'
  );
  assert.ok(p.id);
});

test('自动快照：开关关着就不动（不能偷偷切号）', async () => {
  const { env, app, temp } = await seedTempWithSnapshot({ autoSnapshot: false });

  // 用"关页"而不是"登出"清掉 active：登出会留下禁令，那样就测不到开关本身了
  await app.sessions.setActive(temp.id, 'site.test', '');
  await env.chrome.storage.session.set({ switchGuard: {} });
  const tab = tabByUrl(env, 'site.test/a');
  const before = navigations(env);
  await app.maybeAutoRestore(await env.chrome.tabs.get(tab.id));
  await app.flush();

  assert.equal(
    (await app.sessions.get(temp.id)).active['site.test'],
    undefined,
    '开关关着，不该自己灌快照'
  );
  assert.ok(navigations(env) >= before);
});

test('自动快照：已经是这条就不再重复灌（翻页不该冻结重载）', async () => {
  const { env, app, temp, tab, p } = await seedTempWithSnapshot();
  assert.equal((await app.sessions.get(temp.id)).active['site.test'], p.id);

  // 清掉 8 秒防抖，只留下"当前用的就是它"这一条拦截
  await env.chrome.storage.session.set({ switchGuard: {} });
  const before = navigations(env);
  await app.maybeAutoRestore(await env.chrome.tabs.get(tab.id));
  await app.flush();

  assert.equal(navigations(env), before, '已经用的是它，不该再冻结页面重载一遍');
});

test('自动快照：当前容器手动切到了别的号，不能被自动快照抢回去', async () => {
  const { env, app, temp, tab } = await seedTempWithSnapshot();

  // 先存 A，再存 B：active 与 lastProfile 都指向 B
  const a = await app.snapshotDomain('site.test', 'A', { sessionId: temp.id });
  const b = await app.snapshotDomain('site.test', 'B', { sessionId: temp.id, forceNew: true });

  // 手动切回 A：这时 lastProfile 还是 B，但不该把它抢回来
  await app.handleMessage(
    { type: 'RESTORE', domain: 'site.test', id: a.id },
    { tab: { id: tab.id } }
  );
  await app.sessions.setLastProfile(temp.id, 'site.test', b.id);
  await env.chrome.storage.session.set({ switchGuard: {} });

  const before = navigations(env);
  await app.maybeAutoRestore(await env.chrome.tabs.get(tab.id));
  await app.flush();

  assert.equal(navigations(env), before, '当前容器已经有自己的选择，不该被覆盖');
  assert.equal((await app.sessions.get(temp.id)).active['site.test'], a.id);
});

test('自动快照：上次那条快照被删了就清掉指针，不空转', async () => {
  const { env, app } = await boot();
  env.addTab(1, 'https://site.test/');
  await app.flush();

  const p = await app.snapshotDomain('site.test', '工作号');
  await app.deleteProfile('site.test', p.id, { sessionId: 'normal' });

  assert.equal(
    app.sessions.lastProfileFor(await app.sessions.get('normal'), 'site.test'),
    '',
    '快照没了，记住的指针也要清掉'
  );

  await app.sessions.setActive('normal', 'site.test', '');
  const tab = await env.chrome.tabs.get(1);
  const before = navigations(env);
  await app.maybeAutoRestore(tab);
  await app.flush();

  assert.equal(navigations(env), before, '目标不存在时什么都不该发生');
});

test('自动快照：别的容器存过的快照，不会被接过来', async () => {
  const { env, app } = await boot();
  env.addTab(1, 'https://site.test/');
  await app.flush();

  // 默认容器存一条，并把自动快照打开
  await app.snapshotDomain('site.test', '工作号');
  await app.setPolicy('site.test', { autoSnapshot: true });

  // 新开的自定义容器：它名下没有任何快照，也就没有"上次那条"可接
  const temp = await app.createSession({ mode: 'isolated', url: 'https://site.test/a' });
  await app.flush();

  assert.equal(
    (await app.sessions.get(temp.id)).active['site.test'],
    undefined,
    '不属于自己的快照不能被自动接上'
  );
  assert.equal(
    (await app.profilesFor('site.test', temp.id)).length,
    0,
    '自定义容器看不到默认容器的快照'
  );
});

/* ------------------------------------------------------------------ 补齐
 *
 * 「界面说使用中，页面其实是登出」—— 这是被用户报过的那条：
 * 在自定义容器里登录、切走、过一阵子切回来，号掉了；手动新建一条快照再切回旧的
 * 又好了。原因是**指针落盘、登录态不落盘**：
 *
 *   sessions.active       → chrome.storage.local   → 重启后还在
 *   虚拟 jar + 灌入收据   → chrome.storage.session → 重启后没了
 *
 * 于是指针一直指着那条快照，界面照旧显示「使用中」，而容器里空空如也。
 * 修法是：加载时拿"收据"对一次账，对不上就照指针再灌一遍。
 */

test('补齐：指针说使用中、收据没了（浏览器重启 / 老版本升级）→ 自动再灌一次', async () => {
  const { env, app, temp, tab, p } = await seedTempWithSnapshot({ autoSnapshot: false });
  assert.equal((await app.sessions.get(temp.id)).active['site.test'], p.id);

  // 收据在 session storage 里：浏览器一关就没了，指针（local）却还在。
  // 这里只清收据 —— 和"重启后回来"是同一个现场，且不用重建整个 app。
  await env.chrome.storage.session.set({ appliedSnapshots: {} });
  await env.chrome.storage.session.set({ switchGuard: {} });

  const before = navigations(env);
  await app.maybeAutoRestore(await env.chrome.tabs.get(tab.id));
  await app.flush();

  assert.ok(
    navigations(env) > before,
    '登录态不在容器里，就得真的重灌一次（冻结 + 重载），不能只是界面写着使用中'
  );
  assert.equal(
    (await app.sessions.get(temp.id)).active['site.test'],
    p.id,
    '灌完指针不变：用户选的就是这条'
  );
});

test('补齐：不看「自动快照」开关（指针是用户自己选的，得让它成立）', async () => {
  const { env, app, temp, tab, p } = await seedTempWithSnapshot({ autoSnapshot: false });
  assert.equal((await app.readPolicy('site.test')).autoSnapshot, false);

  await env.chrome.storage.session.set({ appliedSnapshots: {}, switchGuard: {} });
  const before = navigations(env);
  await app.maybeAutoRestore(await env.chrome.tabs.get(tab.id));
  await app.flush();

  assert.ok(navigations(env) > before, '开关只管"要不要接上次那条"，不管"在用的那条要不要补"');
  assert.equal((await app.sessions.get(temp.id)).active['site.test'], p.id);
});

test('补齐：灌过就不再重复（每次加载都重载一遍是灾难）', async () => {
  const { env, app, temp, tab, p } = await seedTempWithSnapshot();
  assert.equal((await app.sessions.get(temp.id)).active['site.test'], p.id);

  const before = navigations(env);
  for (let i = 0; i < 3; i++) {
    await env.chrome.storage.session.set({ switchGuard: {} });
    await app.maybeAutoRestore(await env.chrome.tabs.get(tab.id));
    await app.flush();
  }

  assert.equal(navigations(env), before, '收据对得上就什么都不做');
});

test('补齐：快照已经被删了 → 指针清掉，界面不再说谎', async () => {
  const { env, app, temp, tab, p } = await seedTempWithSnapshot();

  // 绕过 deleteProfile 直接把指针留下（模拟"快照没了、指针还在"的残留状态）
  await app.deleteProfile('site.test', p.id, { sessionId: temp.id });
  await app.sessions.setActive(temp.id, 'site.test', p.id);
  await env.chrome.storage.session.set({ appliedSnapshots: {}, switchGuard: {} });

  const before = navigations(env);
  await app.maybeAutoRestore(await env.chrome.tabs.get(tab.id));
  await app.flush();

  assert.equal(
    (await app.sessions.get(temp.id)).active['site.test'],
    undefined,
    '快照不在了，指针必须清掉 —— 否则界面永远挂着一条不存在的号'
  );
  assert.equal(navigations(env), before, '没东西可灌，就不该重载页面');
});

test('补齐：手动登出之后不许自动补回来', async () => {
  const { env, app, temp, tab, p } = await seedTempWithSnapshot();

  await app.logoutDomain('site.test', { sessionId: temp.id, capture: false });
  // 登出会清指针；这里再把它按回去，模拟"指针残留 + 没有收据"的最坏情况
  await app.sessions.setActive(temp.id, 'site.test', p.id);
  await env.chrome.storage.session.set({ appliedSnapshots: {}, switchGuard: {} });

  const before = navigations(env);
  await app.maybeAutoRestore(await env.chrome.tabs.get(tab.id));
  await app.flush();

  assert.equal(navigations(env), before, '登出就是登出，补齐不能变成"自动登录回来"');
});

test('补齐：默认容器不走这条路（它的登录态在真实 store 里，不会丢）', async () => {
  const { env, app } = await boot();
  env.addTab(1, 'https://site.test/');
  await app.flush();
  const p = await app.snapshotDomain('site.test', '工作号');
  await env.chrome.storage.session.set({ appliedSnapshots: {}, switchGuard: {} });

  const before = navigations(env);
  await app.maybeAutoRestore(await env.chrome.tabs.get(1));
  await app.flush();

  assert.equal(navigations(env), before, '默认容器不该被冻结重载');
  assert.equal((await app.sessions.get('normal')).active['site.test'], p.id);
});
