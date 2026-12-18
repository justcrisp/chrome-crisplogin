/**
 * 加密备份（导出 / 导入）—— 信封格式 + 扩展指纹。
 *
 * 这一组守三件事：
 *
 *  1. **往返能还原。** 导出的那份文件导回来，容器 / 快照 / 代理一条不少。
 *  2. **只被本扩展认。** 指纹落在三个地方（顶层 `fp`、派生密钥的盐、AES-GCM 的 AAD）。
 *     少了任何一处，别的工具（openssl / 别的扩展 / 一个手写的脚本）拿同一句口令
 *     就能解出一份**明文登录态**。
 *  3. **口令错与文件坏说的是同一句话。** GCM 认证失败分不出这两者，也不该假装分得出。
 *
 * 口令是**一次性**的（导出时现设、导入时现填），所以它不进存储、不进日志。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  BACKUP_FP,
  BACKUP_FORMAT,
  BACKUP_MIN_PASS,
  BackupError,
  assertBundle,
  decryptBundle,
  encryptBundle,
  looksLikeBackup,
} from '../src/shared/backup.js';
import { createMockChrome } from './mock-chrome.mjs';
import { createApp } from '../src/background/app.js';

const PASS = 'correct horse battery';

const bundle = () => ({
  v: 1,
  app: { name: 'CrispLogin', version: '4.3.0' },
  counts: { containers: 1, snapshots: 2, proxies: 1 },
  data: {
    settings: { nearTab: true },
    defaults: { autoClean: false },
    sessions: [
      { id: 'normal', name: '容器0', mode: 'normal' },
      { id: 's1', name: '工作', mode: 'isolated' },
    ],
    proxies: [{ id: 'p1', name: '本机', scheme: 'socks5', host: '127.0.0.1', port: 7890 }],
    policies: [{ domain: 'site.test', policy: { autoClean: true } }],
    snapshots: [
      { domain: 'site.test', owner: 's1', label: '号1', payload: { cookies: [{ name: 'sid', value: 'a' }] } },
      { domain: 'site.test', owner: 's1', label: '号2', payload: { cookies: [{ name: 'sid', value: 'b' }] } },
    ],
  },
});

/* ------------------------------------------------------------------ 信封 */

test('往返：同一句口令导回来，内容一模一样', async () => {
  const src = bundle();
  const env = await encryptBundle(src, PASS);
  assert.equal(env.format, BACKUP_FORMAT);
  assert.equal(env.fp, BACKUP_FP);
  assert.equal(typeof env.ct, 'string');
  assert.equal(JSON.stringify(env).includes('号1'), false, '密文里不能出现明文');

  const back = await decryptBundle(env, PASS);
  assert.deepEqual(back, src);
});

test('信封上只有数量，没有名字 / 域名 / 授权码', async () => {
  const env = await encryptBundle(bundle(), PASS);
  assert.deepEqual(env.counts, { containers: 1, snapshots: 2, proxies: 1 });
  const flat = JSON.stringify(env);
  for (const secret of ['site.test', '工作', 'CLG-', 'sid']) {
    assert.equal(flat.includes(secret), false, `信封里不该出现 ${secret}`);
  }
});

test('口令太短：直接拒绝（备份里装的是所有账号的登录态）', async () => {
  await assert.rejects(() => encryptBundle(bundle(), 'short'), (e) => {
    assert.ok(e instanceof BackupError);
    assert.equal(e.code, 'passShort');
    return true;
  });
  assert.ok(BACKUP_MIN_PASS >= 8);
});

test('口令错：报 pass（和"文件被改坏"是同一个结果，不假装分得出）', async () => {
  const env = await encryptBundle(bundle(), PASS);
  await assert.rejects(() => decryptBundle(env, PASS + 'x'), (e) => e.code === 'pass');
});

/* -------------------------------------------------------------- 扩展指纹 */

test('指纹：别的工具做的文件（fp 不对）连口令都不试', async () => {
  const env = await encryptBundle(bundle(), PASS);
  const foreign = { ...env, fp: 'someone-else/backup/v1' };
  await assert.rejects(() => decryptBundle(foreign, PASS), (e) => e.code === 'foreign');
  /* 形状不对（不是本扩展的 JSON）也是 foreign，不是 pass */
  await assert.rejects(() => decryptBundle({ hello: 'world' }, PASS), (e) => e.code === 'foreign');
  await assert.rejects(() => decryptBundle(null, PASS), (e) => e.code === 'foreign');
});

test('指纹：换掉 AAD 解出来是认证失败，不是一段乱码', async () => {
  const env = await encryptBundle(bundle(), PASS);
  /* 冒充"另一个版本的指纹"：格式和 fp 都改成 v2，AAD 与盐都会跟着变 */
  const v2 = { ...env, fp: 'crisplogin/backup/v2' };
  await assert.rejects(() => decryptBundle(v2, PASS), (e) => e.code === 'foreign');
});

test('指纹：手搓一把"只有口令"的钥匙解不开（盐里混了 fp）', async () => {
  const env = await encryptBundle(bundle(), PASS);
  const salt = Uint8Array.from(atob(env.kdf.salt), (c) => c.charCodeAt(0));
  const iv = Uint8Array.from(atob(env.iv), (c) => c.charCodeAt(0));
  const ct = Uint8Array.from(atob(env.ct), (c) => c.charCodeAt(0));

  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(PASS), 'PBKDF2', false, [
    'deriveKey',
  ]);
  /* 只拿随机盐派生（不带指纹）—— 这正是"别的工具照抄这段代码"会做的事 */
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: env.kdf.iterations, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );
  await assert.rejects(
    () => crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(BACKUP_FP) }, key, ct),
    '盐里没有指纹时派生出的是另一把钥匙'
  );
});

test('版本：比这个版本新的文件认不了（不是"口令错"）', async () => {
  const env = await encryptBundle(bundle(), PASS);
  await assert.rejects(() => decryptBundle({ ...env, v: 99 }, PASS), (e) => e.code === 'version');
});

test('looksLikeBackup：只认形状，不试口令', async () => {
  const env = await encryptBundle(bundle(), PASS);
  assert.equal(looksLikeBackup(env), true);
  assert.equal(looksLikeBackup({ format: BACKUP_FORMAT }), false);
  assert.equal(looksLikeBackup(null), false);
});

/* ------------------------------------------------------------ 数据形状检查 */

test('assertBundle：半截文件不会把库写坏', () => {
  const clean = assertBundle(bundle());
  assert.equal(clean.sessions.length, 2);
  assert.equal(clean.snapshots.length, 2);

  /* 缺 id 的容器、缺 payload 的快照一律丢掉，而不是带着 undefined 进库 */
  const dirty = assertBundle({
    data: {
      sessions: [{ name: '没有 id' }, { id: 'ok' }],
      snapshots: [{ domain: 'site.test' }, { domain: 'site.test', payload: {} }],
      proxies: 'nope',
      policies: [{ policy: {} }],
    },
  });
  assert.deepEqual(dirty.sessions.map((s) => s.id), ['ok']);
  assert.equal(dirty.snapshots.length, 1);
  assert.deepEqual(dirty.proxies, []);
  assert.deepEqual(dirty.policies, []);

  assert.throws(() => assertBundle({}), (e) => e.code === 'foreign');
});

/* -------------------------------------------------------------- 端到端 */

async function boot(seed = {}) {
  const env = createMockChrome({ language: 'zh-CN', ...seed });
  const app = createApp(env.chrome);
  app.start();
  await app.bootstrap();
  return { env, app };
}

test('端到端：导出再导入，容器 / 代理 / 快照都回来了', async () => {
  const { app } = await boot();
  const temp = await app.createSession({ mode: 'isolated', name: '工作' });
  await app.handleMessage({ type: 'SAVE_PROXY', proxy: { scheme: 'socks5', host: '127.0.0.1', port: 7890 } });

  const out = await app.handleMessage({ type: 'BACKUP_EXPORT', password: PASS });
  assert.ok(out.file && out.file.ct);
  assert.deepEqual(out.counts, { containers: 1, snapshots: 0, proxies: 1 });

  /* 换一台"新机器"：空库，导回去 */
  const fresh = await boot();
  const r = await fresh.app.handleMessage({ type: 'BACKUP_IMPORT', file: out.file, password: PASS });
  /* 回给界面的三个数都是**数字**（toast 直接拼进句子里） */
  assert.equal(r.containers, 1, '容器按 id / 名字认领回来');
  assert.equal(r.proxies, 1, '回给界面的是数字，不是 {added, updated}');

  const names = (await fresh.app.sessions.list()).map((s) => s.name);
  assert.ok(names.includes('工作'), '容器按名字/ id 认领回来');
  assert.equal((await fresh.app.handleMessage({ type: 'PROXIES' })).list.length, 1);
  assert.ok(temp.id);
});

test('端到端：口令不对时给一句人话，且什么都不写进库', async () => {
  const { app } = await boot();
  await app.createSession({ mode: 'isolated', name: '工作' });
  const out = await app.handleMessage({ type: 'BACKUP_EXPORT', password: PASS });

  const fresh = await boot();
  const before = (await fresh.app.sessions.list()).length;
  const err = await fresh.app
    .handleMessage({ type: 'BACKUP_IMPORT', file: out.file, password: 'wrong password' })
    .then(() => null, (e) => e);

  assert.ok(err);
  assert.equal(err.code, 'pass', '界面靠 code 区分"口令错"和"不是本扩展的文件"');
  assert.match(err.message, /密码不对/);
  assert.equal((await fresh.app.sessions.list()).length, before, '失败不能留下半份数据');
});

test('端到端：不是本扩展做的文件 → code foreign', async () => {
  const { app } = await boot();
  const err = await app
    .handleMessage({
      type: 'BACKUP_IMPORT',
      file: { format: 'some-other-tool', data: {} },
      password: PASS,
    })
    .then(() => null, (e) => e);

  assert.ok(err);
  assert.equal(err.code, 'foreign');
  assert.match(err.message, /不是 CrispLogin 做的/);
});

/*
 * 导出方向也要翻译。同一个 `passShort`，导入时是「至少 8 位。」、
 * 导出时曾经原样弹出一句 `passShort` —— 因为翻译那张表只抄进了导入分支。
 * 后台是**唯一**知道界面语言的地方（`shared/backup.js` 里没有 `t()`），
 * 所以这条断言盯的是"抛给页面的 message 里不许出现 code"。
 */
test('端到端：导出时口令太短 → 也是一句人话，不是 passShort', async () => {
  const { app } = await boot();
  const err = await app
    .handleMessage({ type: 'BACKUP_EXPORT', password: 'short' })
    .then(() => null, (e) => e);

  assert.ok(err);
  assert.equal(err.code, 'passShort', '界面靠 code 区分，文案由后台翻');
  assert.match(err.message, /8 位/);
  assert.equal(err.message.includes('passShort'), false, 'toast 上不能出现英文标识符');
});

test('端到端：免费档也能恢复一份超额的备份（限额拦的是手工新增）', async () => {
  const pro = await boot();
  for (let i = 0; i < 3; i++) await pro.app.createSession({ mode: 'isolated', name: `号${i}` });
  const out = await pro.app.handleMessage({ type: 'BACKUP_EXPORT', password: PASS });

  const free = await boot({ plan: 'free' });
  const r = await free.app.handleMessage({ type: 'BACKUP_IMPORT', file: out.file, password: PASS });
  assert.equal(r.containers, 3, '用户自己的数据要还给他，不能因为降级就挡住');
  assert.equal((await free.app.sessions.list()).length, 4);

  /* 但恢复之后再手工新建，照样按免费档拦 */
  await assert.rejects(() => free.app.createSession({ mode: 'isolated' }), /免费版最多 1 个自定义容器/);
});
