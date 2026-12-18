/**
 * 容器级代理。
 *
 * 这一组测试守的是三件容易"看起来对、其实没生效"的事：
 *
 *  1. **出口跟着活动标签页走。** Chrome 只有一份代理设置，所以"每个容器一个代理"
 *     必须由切标签页 / 切容器触发重写。漏掉一个触发点，表现就是"切过去了，
 *     但请求还是从上一个容器的出口出去"——界面上完全看不出来。
 *  2. **代理没了要回落。** 删代理 / 删容器之后不重算，Chrome 里会留着一条
 *     指向已经不存在的东西的配置，用户以为自己在直连。
 *  3. **认证只答代理挑战。** 顺手接掉页面自己的 401，网站的登录框就再也不弹了，
 *     而且请求直接失败 —— 这类 bug 只能靠断言守。
 */
import { test } from 'node:test';
import { t } from '../src/shared/i18n.js';
import assert from 'node:assert/strict';

import { createMockChrome } from './mock-chrome.mjs';
import { createApp } from '../src/background/app.js';
import {
  DEFAULT_BYPASS,
  normalizeProxy,
  parseProxyText,
  proxyAddress,
  proxyConfigFor,
  proxyKey,
} from '../src/shared/proxy.js';

async function boot(seed = {}) {
  const env = createMockChrome({ language: 'zh-CN', ...seed });
  const app = createApp(env.chrome);
  app.start();
  await app.bootstrap();
  return { env, app };
}

const saveProxy = (app, input) =>
  app.handleMessage({ type: 'SAVE_PROXY', proxy: { scheme: 'socks5', port: 1080, ...input } });

/* ------------------------------------------------------------------ 纯函数 */

test('粘贴解析：socks5://user:pass@host:port / host:port / IPv6', () => {
  assert.deepEqual(parseProxyText('socks5://bob:s3cret@10.0.0.2:1080'), {
    scheme: 'socks5',
    host: '10.0.0.2',
    port: 1080,
    username: 'bob',
    password: 's3cret',
  });

  // 没有协议时按 http：绝大多数人粘的是 "127.0.0.1:7890"
  assert.deepEqual(parseProxyText('127.0.0.1:7890'), {
    scheme: 'http',
    host: '127.0.0.1',
    port: 7890,
    username: '',
    password: '',
  });

  assert.equal(parseProxyText('[::1]:1080').host, '::1');
  assert.equal(parseProxyText('http://proxy.local:8080/some/path').port, 8080);

  // 解析不出来就返回 null，不猜一个"大概对"的值
  assert.equal(parseProxyText('not-a-proxy'), null);
  assert.equal(parseProxyText('host:99999'), null);
  assert.equal(parseProxyText(''), null);
});

test('规范化：端口必须是 1–65535 的整数，地址剥掉协议与路径', () => {
  assert.throws(() => normalizeProxy({ host: '', port: 1080 }), (e) => e.message === t('err.proxyHostEmpty'));
  assert.throws(() => normalizeProxy({ host: 'a.test', port: 0 }), (e) => e.message === t('err.proxyPortRange'));
  assert.throws(() => normalizeProxy({ host: 'a.test', port: 70000 }), (e) => e.message === t('err.proxyPortRange'));
  assert.throws(() => normalizeProxy({ host: 'a.test', port: '80x' }), (e) => e.message === t('err.proxyPortRange'));

  const p = normalizeProxy({ host: 'socks5://User@Host.TEST/path', port: '1080', scheme: 'socks5' });
  assert.equal(p.host, 'host.test');
  assert.equal(p.port, 1080);
  assert.deepEqual(p.bypass, DEFAULT_BYPASS, '默认绕过 <local>：本地回调不该被塞进代理');
});

test('配置换算：fixed_servers + singleProxy + bypassList', () => {
  const cfg = proxyConfigFor({
    scheme: 'socks5',
    host: '127.0.0.1',
    port: 1080,
    bypass: 'localhost, 127.0.0.1',
  });
  assert.equal(cfg.mode, 'fixed_servers');
  assert.deepEqual(cfg.rules.singleProxy, { scheme: 'socks5', host: '127.0.0.1', port: 1080 });
  assert.deepEqual(cfg.rules.bypassList, ['localhost', '127.0.0.1']);
});

test('代理指纹不含凭据：只改密码不该重写代理设置', () => {
  const base = { scheme: 'http', host: 'p.test', port: 3128, bypass: DEFAULT_BYPASS };
  assert.equal(proxyKey(base), proxyKey({ ...base, username: 'a', password: 'b' }));
  assert.notEqual(proxyKey(base), proxyKey({ ...base, port: 3129 }));
});

test('地址显示：IPv6 加回方括号', () => {
  assert.equal(proxyAddress({ host: '127.0.0.1', port: 1080 }), '127.0.0.1:1080');
  assert.equal(proxyAddress({ host: '::1', port: 1080 }), '[::1]:1080');
});

/* ---------------------------------------------------------------- 代理库 */

test('代理库：保存 / 列表 / 改 / 删，名字留空时按地址兜底', async () => {
  const { app } = await boot();

  const a = await saveProxy(app, { host: '10.0.0.1' });
  assert.equal(a.proxy.name, 'SOCKS5 10.0.0.1:1080', '没起名时用协议 + 地址');

  const b = await saveProxy(app, { host: '10.0.0.2', port: 7890, scheme: 'http', name: '公司' });
  assert.equal(b.proxy.name, '公司');

  let list = await app.handleMessage({ type: 'PROXIES' });
  assert.equal(list.list.length, 2);

  const renamed = await saveProxy(app, { id: a.proxy.id, host: '10.0.0.1', name: '家' });
  assert.equal(renamed.proxy.name, '家');
  list = await app.handleMessage({ type: 'PROXIES' });
  assert.equal(list.list.length, 2, '带 id 保存是改，不是新增');

  await app.handleMessage({ type: 'DELETE_PROXY', id: b.proxy.id });
  list = await app.handleMessage({ type: 'PROXIES' });
  assert.equal(list.list.length, 1);
});

test('列表里带着编辑表单要的字段（少一个，点编辑就等于清空）', async () => {
  const { app } = await boot();
  const { proxy } = await saveProxy(app, {
    host: '10.0.0.7',
    port: 1080,
    username: 'bob',
    password: 's3cret',
    bypass: 'localhost, *.internal',
  });

  const row = (await app.handleMessage({ type: 'PROXIES' })).list.find((p) => p.id === proxy.id);
  assert.equal(row.host, '10.0.0.7', '编辑表单靠它回填地址');
  assert.equal(row.port, 1080);
  assert.equal(row.username, 'bob');
  assert.deepEqual(row.bypass, ['localhost', '*.internal']);
  assert.equal(row.hasPassword, true);
  assert.equal(row.password, undefined, '密码不下发到界面');
});

/* ------------------------------------------------------- 活动标签页跟随出口 */

test('切到有代理的容器：Chrome 里立刻换成它的出口', async () => {
  const { env, app } = await boot();
  const { proxy } = await saveProxy(app, { host: '127.0.0.1', port: 1080 });

  const temp = await app.createSession({ mode: 'isolated', url: 'https://a.test/' });
  await app.flush();

  await app.handleMessage({
    type: 'SET_SESSION_PROXY',
    sessionId: temp.id,
    proxyId: proxy.id,
  });

  assert.ok(env.proxyValue, '设了代理就该写进 Chrome');
  assert.equal(env.proxyValue.mode, 'fixed_servers');
  assert.deepEqual(env.proxyValue.rules.singleProxy, {
    scheme: 'socks5',
    host: '127.0.0.1',
    port: 1080,
  });

  const state = (await app.handleMessage({ type: 'PROXIES' })).state;
  assert.equal(state.appliedProxyId, proxy.id, '界面据此标「生效中」');
  assert.equal(state.levelOfControl, 'controlled_by_this_extension');
});

test('切回直连容器：代理撤掉（不是留着上一条）', async () => {
  const { env, app } = await boot();
  const { proxy } = await saveProxy(app, { host: '127.0.0.1', port: 1080 });

  const temp = await app.createSession({ mode: 'isolated', url: 'https://a.test/' });
  await app.flush();
  await app.handleMessage({ type: 'SET_SESSION_PROXY', sessionId: temp.id, proxyId: proxy.id });
  assert.ok(env.proxyValue);

  // 默认容器是直连的：切过去就该撤掉代理设置
  await app.handleMessage({ type: 'ACTIVATE_SESSION', id: 'normal' });
  await app.flush();
  assert.equal(env.proxyValue, null, '默认容器没配代理 → 回到不接管');
  assert.equal((await app.handleMessage({ type: 'PROXIES' })).state.appliedProxyId, '');
});

test('切标签页：出口跟着活动标签页换（不是跟着上次设置的那个容器）', async () => {
  const { env, app } = await boot();
  const { proxy } = await saveProxy(app, { host: '127.0.0.1', port: 1080 });

  const temp = await app.createSession({ mode: 'isolated', url: 'https://a.test/' });
  await app.flush();
  await app.handleMessage({ type: 'SET_SESSION_PROXY', sessionId: temp.id, proxyId: proxy.id });

  const tempTab = [...env.tabs.values()].find((t) => String(t.url).includes('a.test'));
  const normalTab = env.addTab(9001, 'https://b.test/', { active: false });
  assert.ok(tempTab && normalTab);
  await app.flush();

  // 用户点了默认容器的那个标签页。用 activateTab（只发 onActivated）而不是
  // tabs.update —— 真机上切前台就只发这一个事件，混着 onUpdated 测等于没测。
  env.activateTab(normalTab.id);
  await app.flush();
  assert.equal(env.proxyValue, null, '活动页是默认容器 → 直连');

  // 再切回自定义容器的标签页
  env.activateTab(tempTab.id);
  await app.flush();
  assert.ok(env.proxyValue, '活动页回到自定义容器 → 它的出口重新生效');
  assert.equal(env.proxyValue.rules.singleProxy.port, 1080);
});

test('同一个出口重复激活不会反复重写代理设置（会打断连接）', async () => {
  const { env, app } = await boot();
  const { proxy } = await saveProxy(app, { host: '127.0.0.1', port: 1080 });
  const temp = await app.createSession({ mode: 'isolated', url: 'https://a.test/' });
  await app.flush();
  await app.handleMessage({ type: 'SET_SESSION_PROXY', sessionId: temp.id, proxyId: proxy.id });

  const before = env.proxyCalls.length;
  await app.handleMessage({ type: 'SET_SESSION_PROXY', sessionId: temp.id, proxyId: proxy.id });
  await app.handleMessage({ type: 'ACTIVATE_SESSION', id: temp.id });
  await app.flush();
  assert.equal(env.proxyCalls.length, before, '配置没变就不该再写一次');
});

test('只改密码不重写代理设置（凭据走认证回调，不在这份配置里）', async () => {
  const { env, app } = await boot();
  const { proxy } = await saveProxy(app, { host: '127.0.0.1', port: 1080, username: 'u' });
  const temp = await app.createSession({ mode: 'isolated', url: 'https://a.test/' });
  await app.flush();
  await app.handleMessage({ type: 'SET_SESSION_PROXY', sessionId: temp.id, proxyId: proxy.id });

  const before = env.proxyCalls.length;
  await saveProxy(app, { id: proxy.id, host: '127.0.0.1', port: 1080, username: 'u', password: '新' });
  assert.equal(env.proxyCalls.length, before);
});

test('编辑时密码框留空 = 不改（密码本来就不下发到界面）', async () => {
  const { env, app } = await boot();
  const { proxy } = await saveProxy(app, {
    host: '127.0.0.1',
    port: 1080,
    username: 'bob',
    password: 's3cret',
  });

  const listener = env.ev.webRequestAuth._listeners()[0];
  const ask = () =>
    new Promise((resolve) => {
      listener({ isProxy: true, challenger: { host: '127.0.0.1', port: 1080 } }, resolve);
      setTimeout(() => resolve('timeout'), 500);
    });

  // 设置页读不到已保存的密码，改名字 / 端口时那个框是空的。
  // 空值只能理解成"不改"，否则每改一次名字就把密码洗掉，代理立刻 407。
  //
  // 注意这里必须传 `password: ''` —— 界面送的是**输入框的值**（空字符串），
  // 不是"不带这个字段"。少了这个引号，`{...base, ...input}` 本来就会留住密码，
  // 断言恒绿，等于没测（这条是被变异自检抓出来的）。
  await saveProxy(app, {
    id: proxy.id,
    host: '127.0.0.1',
    port: 1080,
    username: 'bob',
    name: '家里',
    password: '',
  });
  assert.deepEqual(await ask(), { authCredentials: { username: 'bob', password: 's3cret' } });

  // 真要彻底去掉认证：把用户名也清空 —— 没有用户名就不存在认证这回事。
  await saveProxy(app, { id: proxy.id, host: '127.0.0.1', port: 1080, username: '', password: '' });
  assert.deepEqual(await ask(), {}, '用户名清空后不该再交出凭据');
});

test('service worker 重启后不重写代理设置（set 会打断正在走的连接）', async () => {
  const { env, app } = await boot();
  const { proxy } = await saveProxy(app, { host: '127.0.0.1', port: 1080 });
  const temp = await app.createSession({ mode: 'isolated', url: 'https://a.test/' });
  await app.flush();
  await app.handleMessage({ type: 'SET_SESSION_PROXY', sessionId: temp.id, proxyId: proxy.id });
  const before = env.proxyCalls.length;

  // MV3 的 service worker 几十秒就被回收：同一个浏览器、同一份存储，新的 app 实例
  const app2 = createApp(env.chrome);
  app2.start();
  await app2.bootstrap();

  assert.equal(env.proxyCalls.length, before, '醒来后不该再写一遍同一份配置');
  const state = (await app2.handleMessage({ type: 'PROXIES' })).state;
  assert.equal(state.appliedProxyId, proxy.id, '「生效中」不能在重启后变成"等切过去"');
  assert.equal(state.levelOfControl, 'controlled_by_this_extension');

  // 之后在扩展之外被抢走（别的代理扩展 / 系统设置 / 企业策略）：界面不能接着
  // 拿旧缓存说"生效中"，每次取状态都该重新问一次 Chrome。
  env.takeProxyOver();
  const after = (await app2.handleMessage({ type: 'PROXIES' })).state;
  assert.equal(after.levelOfControl, 'controlled_by_other_extensions');
});

/* --------------------------------------------------------- 冻结（断网） */

/** 被 DNR 断网的标签页 id（所有 block 规则的 tabIds 合起来） */
const blockRuleIds = (env) =>
  env.dnrRules
    .filter((r) => r.action && r.action.type === 'block')
    .flatMap((r) => (r.condition && r.condition.tabIds) || [])
    .sort((a, b) => a - b);

const tabOf = (env, needle) => {
  const hit = [...env.tabs.values()].find((t) => String(t.url).includes(needle));
  return hit ? hit.id : 0;
};

/** 这一次 DNR 写入里，有没有把某个标签页断掉的 block 规则 */
const blocksTab = (call, tabId) =>
  (call.addRules || []).some(
    (r) =>
      r.action &&
      r.action.type === 'block' &&
      ((r.condition && r.condition.tabIds) || []).includes(tabId)
  );

test('冻结：离开配了代理的容器，它的标签页就断网（下一个请求不再串出口）', async () => {
  const { env, app } = await boot();
  const { proxy: A } = await saveProxy(app, { host: '127.0.0.1', port: 1080 });
  const { proxy: B } = await saveProxy(app, { host: '127.0.0.1', port: 1081 });

  const s1 = await app.createSession({ mode: 'isolated', url: 'https://a.test/' });
  await app.flush();
  const s2 = await app.createSession({ mode: 'isolated', url: 'https://b.test/' });
  await app.flush();
  const tab1 = tabOf(env, 'a.test');
  const tab2 = tabOf(env, 'b.test');
  assert.ok(tab1 && tab2, '两个容器的标签页都要在');

  // 都还没配代理：谁都没有"出口隔离"可言，一个都不该断
  assert.deepEqual(blockRuleIds(env), [], '没配代理时不该断任何人的网');

  // 给**不是当前活动**的容器配出口 → 它立刻就该断（不然下一个请求就从别人的出口出去）
  await app.handleMessage({ type: 'SET_SESSION_PROXY', sessionId: s1.id, proxyId: A.id });
  assert.deepEqual(blockRuleIds(env), [tab1], '给非活动容器配了出口，立刻断它');

  // 活动容器自己也配了出口：断的仍然只有另一个
  await app.handleMessage({ type: 'SET_SESSION_PROXY', sessionId: s2.id, proxyId: B.id });
  assert.deepEqual(blockRuleIds(env), [tab1], '当前容器正在用这个出口，不能断它');

  // 切回容器 1：断网对象必须跟着换，否则切回来自己上不了网
  await app.handleMessage({ type: 'ACTIVATE_SESSION', id: s1.id });
  await app.flush();
  assert.deepEqual(blockRuleIds(env), [tab2], '切回来就放开自己、断掉另一个');

  // 容器没了，规则也要撤干净（否则 tabId 被复用时别人莫名其妙上不了网）
  await app.handleMessage({ type: 'DELETE_SESSION', id: s2.id });
  await app.flush();
  assert.deepEqual(blockRuleIds(env), [], '容器删掉后不留断网规则');
});

test('冻结：没配代理的容器不受影响；关掉开关就当场全撤', async () => {
  const { env, app } = await boot();
  const { proxy: A } = await saveProxy(app, { host: '127.0.0.1', port: 1080 });

  const s1 = await app.createSession({ mode: 'isolated', url: 'https://a.test/' });
  await app.flush();
  await app.handleMessage({ type: 'SET_SESSION_PROXY', sessionId: s1.id, proxyId: A.id });

  // 容器 2 不配代理：它没有"出口隔离"可言，断它的网纯属打扰
  await app.createSession({ mode: 'isolated', url: 'https://b.test/' });
  await app.flush();
  const tab1 = tabOf(env, 'a.test');
  assert.deepEqual(blockRuleIds(env), [tab1], '只断配了代理的容器');

  await app.handleMessage({ type: 'SET_SETTINGS', patch: { proxyFreeze: false } });
  await app.flush();
  assert.deepEqual(blockRuleIds(env), [], '关掉开关要当场撤规则，不能留着继续断');

  await app.handleMessage({ type: 'SET_SETTINGS', patch: { proxyFreeze: true } });
  await app.flush();
  assert.deepEqual(blockRuleIds(env), [tab1], '再打开就恢复');
});

test('冻结：共用同一条出口的容器之间不断（出口一样，串不了）', async () => {
  const { env, app } = await boot();
  const { proxy: A } = await saveProxy(app, { host: '127.0.0.1', port: 1080 });

  const s1 = await app.createSession({ mode: 'isolated', url: 'https://a.test/' });
  await app.flush();
  const s2 = await app.createSession({ mode: 'isolated', url: 'https://b.test/' });
  await app.flush();

  // 两条容器共用一条代理是很常见的配置：切来切去出口都一样，断它们纯属打扰
  await app.handleMessage({ type: 'SET_SESSION_PROXY', sessionId: s1.id, proxyId: A.id });
  await app.handleMessage({ type: 'SET_SESSION_PROXY', sessionId: s2.id, proxyId: A.id });
  await app.flush();
  assert.deepEqual(blockRuleIds(env), [], '出口相同就不该断任何一边');
});

test('冻结：活动容器走代理时，直连的后台容器默认不断；打开「全冻结」档才断', async () => {
  const { env, app } = await boot();
  const { proxy: A } = await saveProxy(app, { host: '127.0.0.1', port: 1080 });

  // 默认容器（不配代理）先开着，再切到一个配了代理的容器
  await app.createSession({ mode: 'isolated', url: 'https://a.test/' });
  await app.flush();
  const s2 = await app.createSession({ mode: 'isolated', url: 'https://b.test/' });
  await app.flush();
  await app.handleMessage({ type: 'SET_SESSION_PROXY', sessionId: s2.id, proxyId: A.id });
  await app.flush();

  const tab1 = tabOf(env, 'a.test');
  // 默认档只冻结"配了代理"的容器：直连容器不动（代价太大，交给用户选）
  assert.deepEqual(blockRuleIds(env), [], '默认不碰没配代理的容器');

  // 打开下沉一档：直连容器也得断，否则它的请求会从代理的 IP 出去
  await app.handleMessage({ type: 'SET_SETTINGS', patch: { freezeInactive: true } });
  await app.flush();
  assert.deepEqual(blockRuleIds(env), [tab1], '全冻结档：直连的后台容器也断');

  await app.handleMessage({ type: 'SET_SETTINGS', patch: { freezeInactive: false } });
  await app.flush();
  assert.deepEqual(blockRuleIds(env), [], '关掉就当场放开，不能留着继续断');
});

test('冻结：换出口先断后换 —— 过渡期两边都断着，不留串的窗口', async () => {
  const { env, app } = await boot();
  const { proxy: A } = await saveProxy(app, { host: '127.0.0.1', port: 1080 });
  const { proxy: B } = await saveProxy(app, { host: '127.0.0.1', port: 1081 });

  const s1 = await app.createSession({ mode: 'isolated', url: 'https://a.test/' });
  await app.flush();
  await app.handleMessage({ type: 'SET_SESSION_PROXY', sessionId: s1.id, proxyId: A.id });
  const s2 = await app.createSession({ mode: 'isolated', url: 'https://b.test/' });
  await app.flush();
  await app.handleMessage({ type: 'SET_SESSION_PROXY', sessionId: s2.id, proxyId: B.id });
  await app.flush();

  // 回到容器 1，让"切到容器 2"成为一次真正的换出口
  await app.handleMessage({ type: 'ACTIVATE_SESSION', id: s1.id });
  await app.flush();
  const tab1 = tabOf(env, 'a.test');
  const tab2 = tabOf(env, 'b.test');
  assert.deepEqual(blockRuleIds(env), [tab2], '容器 1 在用 A，容器 2 该断着');

  env.calls.length = 0;
  await app.handleMessage({ type: 'ACTIVATE_SESSION', id: s2.id });
  await app.flush();

  const calls = env.calls;
  const proxyIdx = calls.map((c, i) => (c.type === 'proxy.set' ? i : -1)).filter((i) => i >= 0).pop();
  assert.ok(proxyIdx >= 0, '换容器应该真的写了一次代理');

  // 关键：写代理之前，必须已经有一条"两边都断"的规则。
  // 只断新的那一半等于把进来的容器提前放开 —— 它的请求会从旧出口出去。
  const union = calls
    .slice(0, proxyIdx)
    .filter((c) => c.type === 'dnr.updateSessionRules')
    .find((c) => blocksTab(c, tab1) && blocksTab(c, tab2));
  assert.ok(union, '换出口之前要先把两边都断上（fail-closed 的过渡态）');
  assert.deepEqual(blockRuleIds(env), [tab1], '收敛之后只剩离开的那一边');
});

/* ------------------------------------------------------------------ 回落 */
test('删代理：绑着它的容器一起解绑，出口回落成直连', async () => {
  const { env, app } = await boot();
  const { proxy } = await saveProxy(app, { host: '127.0.0.1', port: 1080 });
  const temp = await app.createSession({ mode: 'isolated', url: 'https://a.test/' });
  await app.flush();
  await app.handleMessage({ type: 'SET_SESSION_PROXY', sessionId: temp.id, proxyId: proxy.id });
  assert.ok(env.proxyValue);

  const res = await app.handleMessage({ type: 'DELETE_PROXY', id: proxy.id });
  assert.equal(res.released, 1, '容器的指针要一起清掉，否则界面挂着一个不存在的代理');
  assert.equal((await app.sessions.get(temp.id)).proxyId, '');
  assert.equal(env.proxyValue, null, '代理没了就该回到不接管');
});

test('删容器：它独占的出口随之失效', async () => {
  const { env, app } = await boot();
  const { proxy } = await saveProxy(app, { host: '127.0.0.1', port: 1080 });
  const temp = await app.createSession({ mode: 'isolated', url: 'https://a.test/' });
  await app.flush();
  await app.handleMessage({ type: 'SET_SESSION_PROXY', sessionId: temp.id, proxyId: proxy.id });
  assert.ok(env.proxyValue);

  await app.handleMessage({ type: 'DELETE_SESSION', id: temp.id });
  await app.flush();
  assert.equal(env.proxyValue, null, '容器没了，它的出口不能留在 Chrome 里');
});

test('指针指向已删除的代理：按直连处理，并把指针清掉', async () => {
  const { env, app } = await boot();
  const { proxy } = await saveProxy(app, { host: '127.0.0.1', port: 1080 });
  const temp = await app.createSession({ mode: 'isolated', url: 'https://a.test/' });
  await app.flush();
  await app.handleMessage({ type: 'SET_SESSION_PROXY', sessionId: temp.id, proxyId: proxy.id });

  // 绕过 DELETE_PROXY 直接删库，模拟"数据被外部改坏"
  await app.sessions.update(temp.id, { proxyId: 'p-不存在' });
  await app.handleMessage({ type: 'ACTIVATE_SESSION', id: temp.id });
  await app.flush();

  assert.equal(env.proxyValue, null);
  assert.equal((await app.sessions.get(temp.id)).proxyId, '', '陈旧指针要就地清掉');
});

/* ------------------------------------------------------------------ 认证 */

test('代理认证：只答代理挑战，页面自己的 401 不接', async () => {
  const { env, app } = await boot();
  await saveProxy(app, { host: '127.0.0.1', port: 1080, username: 'bob', password: 's3cret' });

  const listener = env.ev.webRequestAuth._listeners()[0];
  assert.equal(typeof listener, 'function', '认证监听必须挂上，否则带密码的代理一律 407');

  const ask = (details) =>
    new Promise((resolve) => {
      listener(details, resolve);
      setTimeout(() => resolve('timeout'), 500);
    });

  assert.deepEqual(
    await ask({ isProxy: true, challenger: { host: '127.0.0.1', port: 1080 } }),
    { authCredentials: { username: 'bob', password: 's3cret' } }
  );

  // 站点自己的 401：交空对象 = 不插手，让 Chrome 正常弹登录框。
  // 这里故意用**和代理条目同 host:port** 的挑战 —— 比如打开本地代理的管理页，
  // 那个页面自己也会 401。只看 host:port 不看 isProxy 的话，就会把代理密码
  // 交给一个网站，同时把网站的登录框吃掉。
  assert.deepEqual(
    await ask({ isProxy: false, challenger: { host: '127.0.0.1', port: 1080 } }),
    {}
  );

  // 代理库之外的代理：也不给凭据
  assert.deepEqual(
    await ask({ isProxy: true, challenger: { host: '10.9.9.9', port: 1080 } }),
    {}
  );
});

/* ------------------------------------------------------- 被别的扩展占住 */

test('代理设置被别的扩展占住时如实回报，不假装成功', async () => {
  const { env, app } = await boot({ proxyTakenByOther: true });
  const { proxy } = await saveProxy(app, { host: '127.0.0.1', port: 1080 });
  const temp = await app.createSession({ mode: 'isolated', url: 'https://a.test/' });
  await app.flush();

  await app.handleMessage({ type: 'SET_SESSION_PROXY', sessionId: temp.id, proxyId: proxy.id });
  const state = (await app.handleMessage({ type: 'PROXIES' })).state;
  assert.ok(state.error, '写不进去要说出来');
  assert.equal(state.levelOfControl, 'controlled_by_other_extensions');
  assert.equal(env.proxyValue, null, '别人的设置不该被我们当成"已生效"');
});

/* ------------------------------------------------------------------ PAC */

const PAC_SRC = 'function FindProxyForURL(url, host) { return "SOCKS5 127.0.0.1:1080"; }';

const savePac = (app, input) =>
  app.handleMessage({ type: 'SAVE_PROXY', proxy: { kind: 'pac', ...input } });

test('PAC：配置换算是 pac_script，不是 fixed_servers', () => {
  const byUrl = proxyConfigFor({
    kind: 'pac',
    pacMode: 'url',
    pacUrl: 'https://p.example.com/proxy.pac',
  });
  assert.equal(byUrl.mode, 'pac_script');
  assert.deepEqual(byUrl.pacScript, { url: 'https://p.example.com/proxy.pac' });

  // 本地脚本走 data：`pacScript.url` 只认 http / https，file:// 扩展给不了
  const local = proxyConfigFor({ kind: 'pac', pacMode: 'local', pacData: PAC_SRC });
  assert.equal(local.mode, 'pac_script');
  assert.deepEqual(local.pacScript, { data: PAC_SRC });
});

test('PAC：没有 FindProxyForURL 的脚本要拦住（Chrome 会静默回落成直连）', async () => {
  const { app } = await boot();
  await assert.rejects(
    () => savePac(app, { pacMode: 'local', pacData: '<html>404 Not Found</html>' }),
    /FindProxyForURL/
  );
  await assert.rejects(() => savePac(app, { pacMode: 'url', pacUrl: 'ftp://p.test/a.pac' }), /http/);
  assert.equal((await app.handleMessage({ type: 'PROXIES' })).list.length, 0, '不该留下半条');
});

test('PAC：挂到容器上，写进 Chrome 的是 pac_script', async () => {
  const { env, app } = await boot();
  const { proxy } = await savePac(app, { name: '公司 PAC', pacMode: 'url', pacUrl: 'https://p.test/a.pac' });

  const temp = await app.createSession({ mode: 'isolated', url: 'https://a.test/' });
  await app.flush();
  await app.handleMessage({ type: 'SET_SESSION_PROXY', sessionId: temp.id, proxyId: proxy.id });

  assert.equal(env.proxyValue.mode, 'pac_script');
  assert.deepEqual(env.proxyValue.pacScript, { url: 'https://p.test/a.pac' });
  assert.equal((await app.handleMessage({ type: 'PROXIES' })).state.appliedProxyId, proxy.id);
});

test('PAC：编辑时脚本框为空 = 不换脚本（改个名字不该把脚本洗掉）', async () => {
  const { env, app } = await boot();
  const { proxy } = await savePac(app, { pacMode: 'local', pacData: PAC_SRC });
  const temp = await app.createSession({ mode: 'isolated', url: 'https://a.test/' });
  await app.flush();
  await app.handleMessage({ type: 'SET_SESSION_PROXY', sessionId: temp.id, proxyId: proxy.id });

  // 界面拿不到脚本文本，改名时送的是空串 —— 和密码框一个道理
  const before = env.proxyCalls.length;
  await savePac(app, { id: proxy.id, name: '改个名', pacMode: 'local', pacData: '' });

  const row = (await app.handleMessage({ type: 'PROXIES' })).list.find((p) => p.id === proxy.id);
  assert.equal(row.name, '改个名');
  assert.ok(row.pacBytes > 0, '脚本还在');
  assert.equal(env.proxyCalls.length, before, '脚本没变，不该重写代理设置（会打断连接）');

  // 换一份脚本：指纹变了，必须重写，否则"改了等于没改"
  const other = 'function FindProxyForURL(url, host) { return "PROXY 10.0.0.9:8080"; }';
  await savePac(app, { id: proxy.id, pacMode: 'local', pacData: other });
  assert.deepEqual(env.proxyValue.pacScript, { data: other });
  assert.ok(env.proxyCalls.length > before);
});

test('PAC：代理列表里带着编辑表单要的字段', async () => {
  const { app } = await boot();
  const { proxy } = await savePac(app, { pacMode: 'local', pacData: PAC_SRC });
  const row = (await app.handleMessage({ type: 'PROXIES' })).list.find((p) => p.id === proxy.id);
  assert.equal(row.kind, 'pac');
  assert.equal(row.pacMode, 'local');
  assert.equal(row.pacUrl, '');
  assert.equal(row.pacBytes, PAC_SRC.length);
  assert.equal(row.pacData, undefined, '脚本文本不下发到界面');
});
