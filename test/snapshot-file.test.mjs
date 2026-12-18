/**
 * 单个账号的快照文件（导出 / 导入 / 同名判定）。
 *
 * 设置页的胶囊右键里有「导出这个号」「导入一个快照」，走的是同一套加密信封，
 * 只是里面只装一条快照。这一组守四件事：
 *
 *  1. **一个号也能单独搬走**，落到新机器上照样能在设置页里看见
 *     （看不见就等于导入失败 —— 列表是按 domains 索引遍历的）。
 *  2. **判重在写之前**：`plan` 一个字都不写，用户取消时库里零改动。
 *  3. **同名三档**：跳过保库里那条、覆盖保 id 换载荷、不同容器同名不算重名。
 *  4. **口令仍然是硬门槛**：单条文件里是完整登录态，导出必须给口令。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createMockChrome } from './mock-chrome.mjs';
import { createApp } from '../src/background/app.js';

const PASS = 'correct horse battery';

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
  const env = createMockChrome({ language: 'zh-CN', ...seed });
  const app = createApp(env.chrome);
  app.start();
  await app.bootstrap();
  return { env, app };
}

/** 开一个页、存一条快照 —— 快照的 startUrl 取自这个页。 */
async function seedSnapshot(app, env, { tabId = 1, url = 'https://site.test/a', label = '工作号' } = {}) {
  env.addTab(tabId, url);
  await app.flush();
  return app.snapshotDomain('site.test', label);
}

/** 全量快照列表里这个域的那一组（设置页读的就是它）。 */
async function group(app, domain = 'site.test') {
  const all = await app.handleMessage({ type: 'PROFILES' });
  return all.find((g) => g.domain === domain) || null;
}

/* -------------------------------------------------------------- 导出 */

test('导出：文件是加密的，里面只有这一条快照', async () => {
  const { env, app } = await boot({ cookies: [cookie({ value: 'from-a' })] });
  const p = await seedSnapshot(app, env);

  const out = await app.handleMessage({
    type: 'SNAPSHOT_EXPORT',
    domain: 'site.test',
    id: p.id,
    sessionId: 'normal',
    password: PASS,
  });

  assert.ok(out.file && out.file.ct, '回的是信封，不是明文');
  assert.equal(out.name, '工作号', '文件名用得上账号名');
  assert.equal(JSON.stringify(out.file).includes('工作号'), false, '密文里不能出现明文账号名');
  assert.deepEqual(out.file.counts, { containers: 0, snapshots: 1, proxies: 0 });
});

test('导出：口令太短 → 一句人话，不是 passShort', async () => {
  const { env, app } = await boot({ cookies: [cookie()] });
  const p = await seedSnapshot(app, env);

  const err = await app
    .handleMessage({
      type: 'SNAPSHOT_EXPORT',
      domain: 'site.test',
      id: p.id,
      sessionId: 'normal',
      password: 'short',
    })
    .then(() => null, (e) => e);

  assert.ok(err);
  assert.equal(err.code, 'passShort');
  assert.match(err.message, /8 位/);
  assert.equal(err.message.includes('passShort'), false);
});

test('导出：别的容器的号导不出来（没有"借来用一下"）', async () => {
  const { env, app } = await boot({ cookies: [cookie()] });
  const p = await seedSnapshot(app, env);
  const other = await app.createSession({ mode: 'isolated', name: '工作' });

  const err = await app
    .handleMessage({
      type: 'SNAPSHOT_EXPORT',
      domain: 'site.test',
      id: p.id,
      sessionId: other.id,
      password: PASS,
    })
    .then(() => null, (e) => e);

  assert.ok(err, '归属不对必须抛，不能悄悄导出别人的登录态');
  assert.match(err.message, /不存在|删除/);
});

/* -------------------------------------------------------------- 导入 */

test('导入：换台机器也能落在设置页里看得见的位置', async () => {
  const a = await boot({ cookies: [cookie({ value: 'from-a' })] });
  const p = await seedSnapshot(a.app, a.env);
  const out = await a.app.handleMessage({
    type: 'SNAPSHOT_EXPORT',
    domain: 'site.test',
    id: p.id,
    sessionId: 'normal',
    password: PASS,
  });

  /* 新机器：空库，没有这个域的任何策略 / 索引 */
  const b = await boot();
  const r = await b.app.handleMessage({ type: 'SNAPSHOT_IMPORT', file: out.file, password: PASS });
  assert.equal(r.imported, 1);
  assert.equal(r.overwritten, 0);
  assert.equal(r.skipped, 0);

  /*
   * 关键：导入的域必须登记进 domains 索引。`allProfiles()` 是**按索引遍历**的，
   * 少了这一步数据在库里、界面上一条都没有 —— 用户看到的就是"导入没成功"。
   */
  const g = await group(b.app);
  assert.ok(g, '导入的域要出现在设置页的列表里');
  assert.equal(g.profiles.length, 1);
  assert.equal(g.profiles[0].label, '工作号');
  assert.equal(g.profiles[0].startUrl, 'https://site.test/a', '「从哪一页存的」也跟着搬');
  assert.equal(g.managed, false, '只登记不建策略：导入不等于开启托管');
});

test('导入：单条文件也能被「导入数据」吃下（同一套信封）', async () => {
  const a = await boot({ cookies: [cookie()] });
  const p = await seedSnapshot(a.app, a.env);
  const out = await a.app.handleMessage({
    type: 'SNAPSHOT_EXPORT',
    domain: 'site.test',
    id: p.id,
    sessionId: 'normal',
    password: PASS,
  });

  const b = await boot();
  const r = await b.app.handleMessage({ type: 'BACKUP_IMPORT', file: out.file, password: PASS });
  assert.equal(r.snapshots, 1);
  assert.ok(await group(b.app));
});

test('导入：文件里没有快照 → 说"不是本扩展做的"，不是静默成功', async () => {
  const { app } = await boot();
  const empty = await app.handleMessage({ type: 'BACKUP_EXPORT', password: PASS });

  const err = await app
    .handleMessage({ type: 'SNAPSHOT_IMPORT', file: empty.file, password: PASS })
    .then(() => null, (e) => e);

  assert.ok(err);
  assert.equal(err.code, 'foreign');
});

/* ---------------------------------------------------------- 同名判定 */

/** A、B 两台机器各存一条「工作号」，B 那条是从另一页存的（startUrl 不同）。 */
async function twoMachines() {
  const a = await boot({ cookies: [cookie({ value: 'from-a' })] });
  const pa = await seedSnapshot(a.app, a.env, { url: 'https://site.test/a' });

  const b = await boot({ cookies: [cookie({ value: 'from-b' })] });
  await seedSnapshot(b.app, b.env, { url: 'https://site.test/b' });
  const out = await b.app.handleMessage({
    type: 'BACKUP_EXPORT',
    password: PASS,
  });
  return { a, pa, file: out.file };
}

test('判重：plan 只算清单，一条都不写', async () => {
  const { a, pa, file } = await twoMachines();
  const before = await group(a.app);

  const plan = await a.app.handleMessage({
    type: 'SNAPSHOT_IMPORT',
    file,
    password: PASS,
    plan: true,
    sessionId: 'normal',
  });

  assert.equal(plan.conflicts.length, 1, '同域名同账号名要认出来');
  assert.equal(plan.conflicts[0].domain, 'site.test');
  assert.equal(plan.conflicts[0].label, '工作号');
  assert.equal(plan.conflicts[0].existing, pa.id, '带上撞的是哪一条，界面才能解释');

  const after = await group(a.app);
  assert.deepEqual(after, before, '用户还没决定时，库里不许有任何改动');
});

test('判重：整份备份的 plan 同样只算清单，一条都不写', async () => {
  /*
   * 「导入数据」走的是 BACKUP_IMPORT，不是 SNAPSHOT_IMPORT —— 两条入口各有一处
   * `if (msg.plan)`。只测一条的话，另一条把判重短路去掉也照样绿。
   */
  const { a, pa, file } = await twoMachines();
  const before = await group(a.app);

  const plan = await a.app.handleMessage({
    type: 'BACKUP_IMPORT',
    file,
    password: PASS,
    plan: true,
  });

  assert.equal(plan.conflicts.length, 1);
  assert.equal(plan.conflicts[0].existing, pa.id);
  assert.deepEqual(await group(a.app), before, '判重阶段不许写库');

  /* 决定带回来才写：覆盖 → 载荷换成文件里那份，id 不变 */
  const r = await a.app.handleMessage({
    type: 'BACKUP_IMPORT',
    file,
    password: PASS,
    conflict: 'overwrite',
  });
  assert.equal(r.overwritten, 1);
  const g = await group(a.app);
  assert.equal(g.profiles.length, 1);
  assert.equal(g.profiles[0].id, pa.id);
  assert.equal(g.profiles[0].startUrl, 'https://site.test/b');
});

test('判重：跳过 → 保库里那条，载荷不动', async () => {
  const { a, pa, file } = await twoMachines();

  const r = await a.app.handleMessage({
    type: 'SNAPSHOT_IMPORT',
    file,
    password: PASS,
    sessionId: 'normal',
  });

  assert.equal(r.skipped, 1);
  assert.equal(r.imported, 0);
  assert.equal(r.overwritten, 0);

  const g = await group(a.app);
  assert.equal(g.profiles.length, 1, '跳过不能变成"多出来一条"');
  assert.equal(g.profiles[0].id, pa.id);
  assert.equal(g.profiles[0].startUrl, 'https://site.test/a', '库里那条原样不动');
});

test('判重：覆盖 → 载荷换成文件里的，id 不变', async () => {
  const { a, pa, file } = await twoMachines();

  const r = await a.app.handleMessage({
    type: 'SNAPSHOT_IMPORT',
    file,
    password: PASS,
    sessionId: 'normal',
    overwrite: true,
  });

  assert.equal(r.overwritten, 1);
  assert.equal(r.imported, 0);
  assert.equal(r.skipped, 0);

  const g = await group(a.app);
  assert.equal(g.profiles.length, 1, '覆盖不是"删了再存一条"');
  /*
   * id 必须原地保留：容器的 active / lastProfile 指针指着它，
   * 换 id 会让"刚导进来的号"在界面上显示成没在用。
   */
  assert.equal(g.profiles[0].id, pa.id);
  assert.equal(g.profiles[0].startUrl, 'https://site.test/b', '载荷确实换成了文件里那份');
});

test('判重：不同容器里的同名快照不算重名', async () => {
  /*
   * 文件是从另一台机器上的**自定义容器**里导出来的：那条快照的 owner id
   * 在本机不存在，容器名也不存在，于是它按右键那颗胶囊落位 ——
   * 而本机的「工作号」在默认容器里。两个容器各有一个「工作号」是两回事。
   *
   * 用单条文件而不是整份备份：整份备份会把文件里的容器一起并进来，
   * owner id 当场就存在了，测不到"认不出容器"这条回落。
   */
  const a = await boot({ cookies: [cookie()] });
  await seedSnapshot(a.app, a.env, { url: 'https://site.test/a' });

  const b = await boot({ cookies: [cookie({ value: 'from-b' })] });
  const box = await b.app.createSession({ mode: 'isolated', name: '工作B', url: 'https://site.test/b' });
  await b.app.flush();
  const pb = await b.app.snapshotDomain('site.test', '工作号', { sessionId: box.id });
  const out = await b.app.handleMessage({
    type: 'SNAPSHOT_EXPORT',
    domain: 'site.test',
    id: pb.id,
    sessionId: box.id,
    password: PASS,
  });

  const other = await a.app.createSession({ mode: 'isolated', name: '另一个' });

  const plan = await a.app.handleMessage({
    type: 'SNAPSHOT_IMPORT',
    file: out.file,
    password: PASS,
    plan: true,
    sessionId: other.id,
  });
  assert.deepEqual(plan.conflicts, [], '两个容器各有一个「工作号」是两回事');

  const r = await a.app.handleMessage({
    type: 'SNAPSHOT_IMPORT',
    file: out.file,
    password: PASS,
    sessionId: other.id,
  });
  assert.equal(r.imported, 1, '认不出容器时落到右键那颗胶囊上');

  const g = await group(a.app);
  assert.equal(g.profiles.length, 2);
  assert.equal(
    g.profiles.filter((p) => p.owner === other.id).length,
    1,
    '落到右键的那个容器，不是默认容器'
  );
});

/* ------------------------------------------------------------ 设置项 */

test('「不再提示」存的是两档枚举，别的值一律回到"每次问"', async () => {
  const { app } = await boot();

  assert.equal((await app.getSettings()).importConflict, '');
  assert.equal((await app.setSettings({ importConflict: 'overwrite' })).importConflict, 'overwrite');
  assert.equal((await app.setSettings({ importConflict: 'skip' })).importConflict, 'skip');
  /* 老版本没有这个字段、或者被改成了别的值 —— 都要回到"问一遍" */
  assert.equal((await app.setSettings({ importConflict: 'yes please' })).importConflict, '');
  assert.equal((await app.setSettings({ importConflict: undefined })).importConflict, '');
});
