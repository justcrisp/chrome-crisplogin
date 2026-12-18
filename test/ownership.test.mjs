/**
 * 快照的归属：一条快照只从属于一个容器。
 *
 * 这是取代「锁住快照」的那条约束，也是它的上位替代 —— 以前是"大家都能看见，
 * 靠一把锁声明这条归我"，现在是"别的容器根本看不见它"。三条硬约束：
 *
 *   1. 列表按容器过滤：`profilesFor(domain, sessionId)` 只返回该容器自己的。
 *   2. 读、改、删都在数据层校验归属：不属于当前容器直接抛错，没有"借来用一下"。
 *   3. 容器没了，它名下的快照跟着没 —— 否则这些快照没有任何入口能再看到。
 *
 * 「锁」已经整个取消：没有共享，就不需要协调谁能用。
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

const tabByUrl = (env, needle) =>
  [...env.tabs.values()].find((t) => String(t.url || '').includes(needle)) || null;

/** 默认容器存一条快照，再开一个自定义容器 —— 两者的快照应该互不可见。 */
async function setup() {
  const { env, app } = await boot();
  env.addTab(1, 'https://site.test/');
  await app.flush();

  const p = await app.snapshotDomain('site.test', '工作号');
  const temp = await app.createSession({ mode: 'isolated', url: 'https://site.test/a' });
  await app.flush();
  return { env, app, p, temp, tab: tabByUrl(env, 'site.test/a') };
}

test('归属：快照只出现在创建它的容器里', async () => {
  const { app, p, temp } = await setup();

  const mine = await app.profilesFor('site.test', 'normal');
  assert.deepEqual(mine.map((x) => x.id), [p.id]);
  assert.equal(mine[0].owner, 'normal');

  const theirs = await app.profilesFor('site.test', temp.id);
  assert.deepEqual(theirs, [], '自定义容器看不到默认容器的快照');

  const status = await app.statusFor('site.test', { sessionId: temp.id });
  assert.deepEqual(status.profiles, [], '面板数据也必须是空的');
  assert.equal(status.activeProfile, null);
});

test('归属：别的容器不能切过去（RESTORE 直接拒）', async () => {
  const { app, p, tab } = await setup();

  await assert.rejects(
    () =>
      app.handleMessage(
        { type: 'RESTORE', domain: 'site.test', id: p.id },
        { tab: { id: tab.id } }
      ),
    /不属于当前容器/,
    '连 id 都猜到了也不能用'
  );
});

test('归属：别的容器不能改名、复制、删除', async () => {
  const { app, p, tab } = await setup();
  const ctx = { tab: { id: tab.id } };

  await assert.rejects(
    () =>
      app.handleMessage(
        { type: 'RENAME_SNAPSHOT', domain: 'site.test', id: p.id, label: '偷改' },
        ctx
      ),
    /不属于当前容器/
  );
  await assert.rejects(
    () => app.handleMessage({ type: 'COPY_SNAPSHOT', domain: 'site.test', id: p.id }, ctx),
    /不属于当前容器/
  );
  await assert.rejects(
    () => app.handleMessage({ type: 'DELETE_SNAPSHOT', domain: 'site.test', id: p.id }, ctx),
    /不属于当前容器/
  );

  // 原快照毫发无损
  const mine = await app.profilesFor('site.test', 'normal');
  assert.equal(mine.length, 1);
  assert.equal(mine[0].label, '工作号');
});

test('归属：两个容器在同一个域各存一条，互不影响', async () => {
  const { env, app, p, temp, tab } = await setup();

  const q = await app.snapshotDomain('site.test', '临时号', { sessionId: temp.id });
  assert.notEqual(q.id, p.id);
  assert.equal(q.owner, temp.id);

  const mine = await app.profilesFor('site.test', 'normal');
  const theirs = await app.profilesFor('site.test', temp.id);
  assert.deepEqual(mine.map((x) => x.id), [p.id]);
  assert.deepEqual(theirs.map((x) => x.id), [q.id]);

  // 各自记住各自的"使用中"，不会互相串
  assert.equal((await app.sessions.get('normal')).active['site.test'], p.id);
  assert.equal((await app.sessions.get(temp.id)).active['site.test'], q.id);

  // 自定义容器切自己的快照：正常
  const r = await app.handleMessage(
    { type: 'RESTORE', domain: 'site.test', id: q.id },
    { tab: { id: tab.id } }
  );
  assert.equal(r.session, temp.id);
  assert.ok(tabByUrl(env, 'site.test/a'));
});

test('归属：复制出来的快照仍属于同一个容器', async () => {
  const { app, p } = await setup();

  const copy = await app.copyProfile('site.test', p.id, { sessionId: 'normal' });
  assert.equal(copy.owner, 'normal');
  assert.equal((await app.profilesFor('site.test', 'normal')).length, 2);
  assert.deepEqual(await app.profilesFor('site.test', 'other-session'), []);
});

test('归属：删除容器会连带删掉它名下的快照', async () => {
  const { env, app, p, temp } = await setup();
  const q = await app.snapshotDomain('site.test', '临时号', { sessionId: temp.id });
  assert.ok(q.id);

  const r = await app.handleMessage({ type: 'DELETE_SESSION', id: temp.id });
  assert.equal(r.removed, true);
  assert.equal(r.snapshots, 1, '删掉了一条属于它的快照');

  // 默认容器的那条还在，而且仍然只有它自己的
  const groups = await app.allProfiles();
  const group = groups.find((g) => g.domain === 'site.test');
  assert.deepEqual(group.profiles.map((x) => x.id), [p.id]);
  assert.equal(env.tabs.size >= 0, true);
});

test('归属：删掉快照后，各容器里指向它的指针都清掉', async () => {
  const { app, p } = await setup();

  await app.deleteProfile('site.test', p.id, { sessionId: 'normal' });
  const normal = await app.sessions.get('normal');
  assert.equal(normal.active['site.test'], undefined);
  assert.equal(app.sessions.lastProfileFor(normal, 'site.test'), '');
});

test('归属：老数据（没有 owner 的快照）归给默认容器', async () => {
  const { env, app } = await boot();
  env.addTab(1, 'https://site.test/');
  await app.flush();

  // 造一份"上一版"的存储：快照没有 owner，指针在策略里
  await env.chrome.storage.local.set({
    'vault:site.test': [
      {
        id: 'legacy-1',
        label: '老快照',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        size: 10,
        payload: { v: 2, domain: 'site.test', cookies: [], origins: {} },
      },
    ],
    domains: ['site.test'],
    'policy:site.test': {
      domain: 'site.test',
      autoWipe: true,
      autoSwitch: false,
      autoProfile: '',
      activeProfile: 'legacy-1',
      lastProfile: 'legacy-1',
      autoSnapshot: true,
    },
  });

  await app.bootstrap();

  const list = await app.profilesFor('site.test', 'normal');
  assert.deepEqual(list.map((x) => x.id), ['legacy-1'], '无主快照归到默认容器');
  assert.equal(list[0].owner, 'normal');

  const normal = await app.sessions.get('normal');
  assert.equal(normal.active['site.test'], 'legacy-1', '域级 activeProfile 搬进容器');
  assert.equal(
    app.sessions.lastProfileFor(normal, 'site.test'),
    'legacy-1',
    '域级 lastProfile 也搬进容器'
  );

  const pol = await app.readPolicy('site.test');
  assert.equal('activeProfile' in pol, false, '废弃字段从策略里删掉');
  assert.equal('lastProfile' in pol, false);
  assert.equal(pol.autoSnapshot, true, '其它策略字段原样保留');
});

test('归属：锁指令已经取消', async () => {
  const { app, p, tab } = await setup();

  await assert.rejects(
    () =>
      app.handleMessage(
        { type: 'SET_SNAPSHOT_LOCK', domain: 'site.test', id: p.id, on: true },
        { tab: { id: tab.id } }
      ),
    /未知指令/,
    '共享没了，锁就没有存在的理由'
  );
});

/**
 * 真实反馈过的一个 bug：自定义容器里点「保存快照」，弹「这条快照不属于当前容器」。
 *
 * 成因不是权限，是**陈旧指针**。共享时代，自定义容器会把自己正在用的那条共享快照
 * 记进 active；归属落地之后那条快照归了默认容器，指针就指向了别人的东西。
 * 保存快照走的是"有当前快照就原地刷新"，于是拿着别人的 id 去 update，被 vault 拒了。
 *
 * 两道防线：启动时清指针（这里的第一条），以及写之前确认归属（第二条）。
 */
test('归属：升级时清掉自定义容器里指向别人快照的指针', async () => {
  const { env, app, p, temp } = await setup();

  // 造出"旧版本留下的指针"：自定义容器的 active / lastProfile 指向默认容器的快照
  await app.sessions.setActive(temp.id, 'site.test', p.id);
  await app.sessions.setLastProfile(temp.id, 'site.test', p.id);

  await app.bootstrap();

  const after = await app.sessions.get(temp.id);
  assert.equal(after.active['site.test'], undefined, '指向别人快照的 active 被清掉');
  assert.equal(app.sessions.lastProfileFor(after, 'site.test'), '');

  // 默认容器自己的指针不该被误伤
  const normal = await app.sessions.get('normal');
  assert.equal(normal.active['site.test'], p.id);
  assert.equal(app.sessions.lastProfileFor(normal, 'site.test'), p.id);
  assert.equal((await app.profilesFor('site.test', 'normal')).length, 1);
  assert.ok(env.tabs.size > 0);
});

test('归属：指针陈旧时，保存快照按"新建"处理而不是报错', async () => {
  const { app, p, temp, tab } = await setup();

  // 不跑迁移，直接让指针指向别人的快照 —— 模拟运行期出现的陈旧状态
  await app.sessions.setActive(temp.id, 'site.test', p.id);

  const r = await app.handleMessage(
    { type: 'CAPTURE', domain: 'site.test', label: '临时号' },
    { tab: { id: tab.id } }
  );
  assert.notEqual(r.id, p.id, '不能覆盖别人的快照');
  assert.equal(r.owner, temp.id, '新建的归当前容器');

  const after = await app.sessions.get(temp.id);
  assert.equal(after.active['site.test'], r.id, '指针改指向刚存的这条');
  assert.deepEqual(
    (await app.profilesFor('site.test', temp.id)).map((x) => x.id),
    [r.id]
  );
  assert.deepEqual(
    (await app.profilesFor('site.test', 'normal')).map((x) => x.id),
    [p.id],
    '默认容器那条毫发无损'
  );
});
