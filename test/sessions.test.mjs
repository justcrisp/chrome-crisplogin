import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createMockChrome } from './mock-chrome.mjs';
import { createApp } from '../src/background/app.js';
import { setLang, t } from '../src/shared/i18n.js';
import { GROUP_COLORS, GROUP_HEX } from '../src/shared/colors.js';

function cookie(domain = '.example.com', over = {}) {
  return {
    name: 'sid',
    value: 'abc',
    domain,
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

function tabByUrl(env, needle) {
  return [...env.tabs.values()].find((t) => String(t.url || '').includes(needle)) || null;
}

test('容器：默认命名、自定义容器默认在当前窗口、badge 取首字母 + 容器颜色', async () => {
  const { env, app } = await boot();

  const def = await app.sessions.getDefault();
  assert.equal(def.name, '容器0');
  const normal = await app.createSession({ mode: 'normal' });
  assert.equal(normal.name, '容器 1');
  assert.equal(normal.mode, 'normal');

  const temp = await app.createSession({
    mode: 'isolated',
    name: 'alpha',
    url: 'https://example.com/a',
  });
  assert.equal(temp.mode, 'isolated');
  assert.equal(temp.windowId, 0, '自定义容器默认没有独立窗口');
  assert.equal(temp.open, true, '当前窗口里有标签页就算已打开');

  const tempTab = tabByUrl(env, 'example.com/a');
  assert.ok(tempTab);
  assert.equal(tempTab.windowId, 1, '默认应该开在当前窗口');
  assert.equal((await env.chrome.windows.getAll()).length, 1, '默认不创建新窗口');
  assert.equal((await app.sessionForTab(tempTab)).id, temp.id);

  /*
   * 徽标只取**首字母**：取前 3 个字符时 `Container 0 / 1 / 2` 全是 `CON`，
   * 切了容器看不出任何变化。
   */
  assert.equal(env.badge, 'A');
  /*
   * 徽标底色 = 容器颜色。这里对着 `temp.color` 断言而不是写死色值：
   * 写死的话，以后调色板顺序（哪个色先分配）一变，这条就会红得莫名其妙，
   * 而真正要守的是"徽标和容器是同一个色"。
   */
  assert.equal(env.chrome.action.badgeBackground, GROUP_HEX[temp.color]);
  /* 新容器挑的是"用得最少"的颜色，不是按 id 哈希 —— 撞色就等于没有颜色 */
  assert.notEqual(temp.color, normal.color, '两个容器不该拿到同一个颜色');

  const temp2 = await app.createSession({ mode: 'isolated' });
  assert.equal(temp2.name, '容器 2', '默认容器名继续按已有编号递增');
  assert.equal(temp2.windowId, 0);
  assert.equal(temp2.open, false, '没有标签页也没有窗口时显示未打开');
});

test('容器：旧库里的默认名一路改到「容器0」（改过名的不动）', async () => {
  const legacy = (name) => ({
    id: 'normal',
    name,
    mode: 'normal',
    default: true,
    color: 'green',
    createdAt: 1,
    updatedAt: 1,
    groups: {},
  });

  // 两次改名都要认：「普通会话」是第一版，「会话0」是上一版。
  // 漏掉任何一个，老用户库里那条默认容器的名字就永远停在旧名上。
  for (const oldName of ['普通会话', '会话0']) {
    const old = await boot({ local: { sessions: [legacy(oldName)] } });
    assert.equal(
      (await old.app.sessions.getDefault()).name,
      '容器0',
      `旧默认名「${oldName}」要跟着版本改过来`
    );
  }

  const custom = await boot({ local: { sessions: [legacy('我的主号')] } });
  assert.equal(
    (await custom.app.sessions.getDefault()).name,
    '我的主号',
    '用户自己起过名字的默认容器，不能顺手改掉'
  );
});

test('容器：换界面语言后默认容器的自动名跟着走（改过名的不动）', async () => {
  const { app } = await boot();
  assert.equal((await app.sessions.getDefault()).name, '容器0');

  /*
   * 名字是落盘的，语言是能换的 —— 所以"系统起的名"必须能被认出来。
   * 认不出来的后果不是报错，是界面看着像坏了：周围全是英文，
   * 标题栏中间孤零零一句「容器0」。
   */
  setLang('en');
  assert.equal(
    (await app.sessions.getDefault()).name,
    'Container 0',
    '自动生成的默认名要跟着界面语言走'
  );

  setLang('zh-CN');
  assert.equal((await app.sessions.getDefault()).name, '容器0', '换回来也要跟着走');

  /* 用户自己改过之后，这个名字就只是名字了，换语言不能再动它 */
  const def = await app.sessions.getDefault();
  await app.sessions.update(def.id, { name: '我的主号' });
  setLang('en');
  assert.equal(
    (await app.sessions.getDefault()).name,
    '我的主号',
    '用户起过的名字不能因为换语言被改掉'
  );

  /* 模块级的语言状态是进程共享的，别的用例默认按中文断言，这里要还回去 */
  setLang('zh-CN');
});

test('容器颜色：改色同时改标签组和徽标，非法色名被拦在数据层', async () => {
  const { env, app } = await boot();
  /* 要有标签组，得先开自动归组（默认关） */
  await app.setSettings({ autoGroup: true });
  const s = await app.createSession({
    mode: 'isolated',
    name: 'alpha',
    url: 'https://example.com/a',
  });
  await app.flush();

  /*
   * 颜色不是"卡片上的一个装饰"：标签组和扩展徽标都从它推出来。
   * 只改数据不刷这两处，界面上就是"卡片绿了、标签组还是蓝的"，
   * 而且这种不一致会一直挂到下次重新分组为止。
   */
  const before = s.color;
  const next = before === 'red' ? 'cyan' : 'red';
  const view = await app.handleMessage({ type: 'SET_SESSION_COLOR', id: s.id, color: next });
  assert.equal(view.color, next);

  const groups = env.calls.filter((c) => c.type === 'tabGroups.update');
  assert.ok(groups.length, '改色要重刷已经开着的标签组');
  assert.ok(
    groups.some((c) => c.color === next),
    '标签组拿到的是新颜色'
  );

  const active = await app.sessions.get(s.id);
  assert.equal(active.color, next);
  /* 徽标：当前活动标签页就在这个容器里，底色应该跟着变 */
  assert.equal(env.chrome.action.badgeBackground, GROUP_HEX[next]);

  /*
   * 只认 Chrome 那 8 个色名。放进去一个别的值不会立刻报错 ——
   * 它会在 `chrome.tabGroups.update` 那里抛，而那是另一处、另一个时机，
   * 排查时根本联想不到是这里塞进来的。
   */
  await assert.rejects(
    () => app.handleMessage({ type: 'SET_SESSION_COLOR', id: s.id, color: 'chartreuse' }),
    (e) => e.message === t('err.badColor')
  );
  assert.equal((await app.sessions.get(s.id)).color, next, '非法值不能把原来的颜色改掉');

  /* 空值 = 不改（和密码框同一条规矩） */
  await app.handleMessage({ type: 'SET_SESSION_COLOR', id: s.id, color: '' });
  assert.equal((await app.sessions.get(s.id)).color, next);
});

test('容器颜色：连续新建的容器颜色互不重复（不是按 id 哈希）', async () => {
  const { app } = await boot();
  const def = await app.sessions.getDefault();

  /*
   * 默认容器先占了一个色，剩下的色每个都该被用上一次。
   *
   * 为什么要把 7 个容器全建出来：只建 2 个的话，哈希分色也有 7/8 的概率不撞 ——
   * 那样这条断言大部分时候是绿的，等于没测（变异自检会报"改坏了仍然通过"）。
   * 建满之后哈希必然重复，而"用得最少"必然不重复，两种实现才分得开。
   */
  const made = [];
  for (let i = 0; i < GROUP_COLORS.length - 1; i++) {
    made.push(await app.createSession({ mode: 'isolated', name: `c${i}` }));
  }
  const colors = made.map((s) => s.color);

  assert.equal(new Set(colors).size, colors.length, '每个容器一个不同的色');
  assert.deepEqual(
    colors,
    GROUP_COLORS.filter((c) => c !== def.color),
    '按 GROUP_COLORS 的顺序挑"用得最少"的，不是按 id 哈希'
  );
});

test('自定义容器：勾选新窗口后使用普通独立窗口', async () => {
  const { env, app } = await boot();
  await app.setSettings({ tempNewWindow: true });

  const temp = await app.createSession({
    mode: 'isolated',
    url: 'https://example.com/a',
  });
  await app.flush();

  assert.ok(temp.windowId > 0, '勾选后应创建独立窗口');
  const win = await env.chrome.windows.get(temp.windowId);
  assert.equal(win.incognito, false, '自定义容器必须是普通窗口，不是无痕窗口');

  const tab = tabByUrl(env, 'example.com/a');
  assert.ok(tab);
  assert.equal(tab.windowId, temp.windowId);
  assert.equal((await app.sessionForTab(tab)).id, temp.id);
});

test('容器：复制、改名、删除；默认容器不可删除', async () => {
  const { app } = await boot();
  const src = await app.createSession({
    mode: 'normal',
    name: 'alpha',
    url: 'https://example.com/src',
  });
  await app.flush();

  const copied = await app.copySession(src.id);
  assert.notEqual(copied.id, src.id);
  assert.equal(copied.name, '容器 1');
  assert.equal(copied.mode, 'normal');

  const renamed = await app.renameSession(copied.id, 'work');
  assert.equal(renamed.name, 'work');

  await app.deleteSession(src.id);
  assert.equal(await app.sessions.get(src.id), null);

  await assert.rejects(() => app.deleteSession('normal'), /默认容器/);
});

test('复制容器：快照跟着复制到新容器名下，源容器不因此多出一条', async () => {
  const { app } = await boot({
    cookies: [cookie()],
    siteStorage: {
      'https://example.com': { localStorage: { token: '1' }, sessionStorage: {} },
    },
  });
  const src = await app.createSession({
    mode: 'normal',
    name: 'alpha',
    url: 'https://example.com/a',
  });
  await app.flush();
  const snap = await app.snapshotDomain('example.com', '工作号', { sessionId: src.id });
  assert.ok(snap && snap.id, '前提：源容器里有一条快照');

  const copied = await app.copySession(src.id);
  await app.flush();

  // 副本里那条快照得在，而且是**另存的一份**（新 id）——
  // 快照的 owner 是容器 id，共享同一条等于删掉一个容器就连坐另一个。
  const mine = await app.profilesFor('example.com', copied.id);
  assert.equal(mine.length, 1, '副本里必须有那条快照');
  assert.equal(mine[0].label, '工作号');
  assert.notEqual(mine[0].id, snap.id, '是复制一份，不是共享同一条');
  assert.equal(copied.snapshots, 1, '返回结果要说清带过去几条（提示语用它拼句子）');

  const from = await app.profilesFor('example.com', src.id);
  assert.equal(from.length, 1, '源容器不该凭空多出一条同名快照');
});

test('自动分组：只圈自定义容器的标签页，后续新标签页跟随', async () => {
  const { env, app } = await boot();
  await app.setSettings({ autoGroup: true });

  // 默认容器不参与分组：标签组对共享 cookie 的默认容器没有隔离意义
  const normal = await app.createSession({
    mode: 'normal',
    url: 'https://example.com/a',
  });
  await app.flush();

  const first = tabByUrl(env, 'example.com/a');
  assert.ok(first, '默认容器应该打开标签页');
  assert.equal(first.groupId, -1, '默认容器的标签页不该被归组');

  const temp = await app.createSession({
    mode: 'isolated',
    url: 'https://other.com/t',
  });
  await app.flush();
  const tempTab = tabByUrl(env, 'other.com/t');
  assert.ok(tempTab.groupId >= 0, '自定义容器标签页应进入标签组');
  const tempGroup = await env.chrome.tabGroups.get(tempTab.groupId);
  assert.equal(tempGroup.title, temp.name);

  const child = env.addTab(7001, 'https://other.com/b', {
    windowId: tempTab.windowId,
    openerTabId: tempTab.id,
  });
  await app.flush();
  assert.equal(env.tabs.get(child.id).groupId, tempTab.groupId, '后续新标签页应自动归组');
  assert.equal(
    tabByUrl(env, 'example.com/a').groupId,
    -1,
    '默认容器的新标签页同样不该被归组'
  );
  assert.equal(normal.mode, 'normal');
});

test('自定义容器独立窗口内的新标签页优先归窗口，不被 opener 拉回默认容器', async () => {
  const { env, app } = await boot();
  await app.setSettings({ tempNewWindow: true });
  const normal = await app.createSession({
    mode: 'normal',
    url: 'https://example.com/n',
  });
  const temp = await app.createSession({
    mode: 'isolated',
    url: 'https://other.com/t',
  });
  await app.flush();

  const normalTab = tabByUrl(env, 'example.com/n');
  const tempTab = tabByUrl(env, 'other.com/t');
  const child = env.addTab(8001, 'https://other.com/child', {
    windowId: tempTab.windowId,
    openerTabId: normalTab.id,
  });
  await app.flush();

  const owner = await app.sessionForTab(env.tabs.get(child.id));
  assert.equal(owner.id, temp.id);
  assert.equal(owner.mode, 'isolated');
  assert.ok(normal.id);
});

test('自定义容器：DNR 按标签页隔离 cookie；关窗只清虚拟 jar，不碰默认容器', async () => {
  const { env, app } = await boot({
    cookies: [cookie('.example.com'), cookie('.other.com')],
    history: [
      { url: 'https://example.com/secret', title: 'secret', lastVisitTime: 1 },
      { url: 'https://other.com/keep', title: 'keep', lastVisitTime: 2 },
    ],
  });

  await app.setSettings({ tempNewWindow: true });
  const normalTab = env.addTab(7001, 'https://example.com/normal');
  await app.flush();

  const temp = await app.createSession({
    mode: 'isolated',
    url: 'https://example.com/secret',
  });
  await app.flush();
  assert.ok(temp.windowId > 0);

  const tempTab = tabByUrl(env, 'example.com/secret');
  env.ev.webRequestHeaders._emit({
    tabId: tempTab.id,
    url: 'https://example.com/secret',
    responseHeaders: [
      { name: 'set-cookie', value: 'sid=temp-only; Path=/; Secure; HttpOnly; SameSite=Lax' },
    ],
  });
  await app.flush();

  const status = await app.statusFor('example.com', { sessionId: temp.id });
  assert.equal(status.counts.cookies, 1, 'Set-Cookie 应进自定义容器的虚拟 jar');
  assert.equal(env.cookiesFor('example.com').length, 1, '默认容器真实 cookie 不能被写脏');

  const rules = env.dnrRules;
  assert.ok(
    rules.some(
      (r) =>
        r.condition.tabIds && r.condition.tabIds.includes(tempTab.id) &&
        (r.action.requestHeaders || []).some((h) => h.header === 'cookie' && h.operation === 'remove')
    ),
    '临时 tab 必须有一条移除真实 Cookie 头的规则'
  );
  assert.ok(
    rules.some(
      (r) =>
        r.condition.tabIds && r.condition.tabIds.includes(tempTab.id) &&
        (r.action.responseHeaders || []).some(
          (h) => h.header === 'set-cookie' && h.operation === 'remove'
        )
    ),
    '临时 tab 必须阻止真实 jar 接收 Set-Cookie'
  );
  assert.equal(
    rules.some((r) => r.condition.tabIds && r.condition.tabIds.includes(normalTab.id)),
    false,
    '普通 tab 不能装自定义容器规则'
  );

  await env.closeWindow(temp.windowId);
  await app.flush();

  assert.equal(
    (await app.statusFor('example.com', { sessionId: temp.id })).counts.cookies,
    0,
    '自定义容器关闭后虚拟 jar 应清空'
  );
  assert.equal(env.cookiesFor('example.com').length, 1, '默认容器真实 cookie 必须保留');
  assert.equal(env.cookiesFor('other.com').length, 1, '没碰过的域不受影响');
  assert.equal(
    env.history.some((h) => h.url.includes('example.com')),
    false,
    '自定义容器不应留下该域历史'
  );
  assert.equal(env.history.some((h) => h.url.includes('other.com')), true);
  assert.equal(await app.readPolicy('example.com'), null, '未托管域不应被写进策略索引');

  const stored = await app.sessions.get(temp.id);
  assert.equal(stored.windowId, 0);
});

/**
 * 标签页记录表是 session storage，浏览器一关就空；而 Chrome 自己也会把
 * 长时间不用的标签页回收掉，重开时换一个新的 tabId。两种情况下"这一行记录"
 * 都会消失，可标签页还在、还属于那个自定义容器。
 *
 * 如果 DNR 规则只认记录表，这些标签页会当场"不属于任何自定义容器" ——
 * cookie 注入规则跟着消失，页面重载时带着真实 jar 出去。用户看到的就是
 * "过一阵子回来，登录态掉了"，而且真实 jar 里的号会串进去。
 */
test('自定义容器：标签页记录丢了也仍然认得出它属于谁（回收重开换了 tabId）', async () => {
  const { env, app } = await boot({ cookies: [cookie('.example.com')] });
  await app.setSettings({ tempNewWindow: true });

  const temp = await app.createSession({ mode: 'isolated', url: 'https://example.com/a' });
  await app.flush();
  const tab = tabByUrl(env, 'example.com/a');
  assert.ok(tab);
  assert.ok(temp.windowId > 0);

  // 记录表整块清掉（等价于浏览器重启 / 标签页被回收后重开）
  await env.chrome.storage.session.set({ tabmap: {} });

  // 再建一个自定义容器，逼 DNR 规则按"当前还开着的标签页"重建一次
  await app.createSession({ mode: 'isolated' });
  await app.flush();

  const owned = env.dnrRules.some(
    (r) =>
      r.condition.tabIds &&
      r.condition.tabIds.includes(tab.id) &&
      (r.action.requestHeaders || []).some(
        (h) => h.header === 'cookie' && h.operation === 'remove'
      )
  );
  assert.ok(owned, '记录丢了，规则也得跟着窗口归属把这个标签页认回来');
});

test('自定义容器：关掉该域最后一个标签页就清虚拟 jar，窗口里其他域不受影响', async () => {
  const { env, app } = await boot({
    cookies: [cookie('.example.com'), cookie('.other.com')],
    history: [
      { url: 'https://example.com/a', title: 'a', lastVisitTime: 1 },
      { url: 'https://other.com/b', title: 'b', lastVisitTime: 2 },
    ],
  });

  const temp = await app.createSession({
    mode: 'isolated',
    urls: ['https://example.com/a', 'https://other.com/b'],
  });
  await app.flush();
  assert.equal(env.tabs.size, 2);

  const exampleTab = tabByUrl(env, 'example.com/a');
  const otherTab = tabByUrl(env, 'other.com/b');
  env.ev.webRequestHeaders._emit({
    tabId: exampleTab.id,
    url: 'https://example.com/a',
    responseHeaders: [{ name: 'set-cookie', value: 'a=1; Path=/; Secure; HttpOnly' }],
  });
  env.ev.webRequestHeaders._emit({
    tabId: otherTab.id,
    url: 'https://other.com/b',
    responseHeaders: [{ name: 'set-cookie', value: 'b=2; Path=/; Secure; HttpOnly' }],
  });
  await app.flush();
  assert.equal((await app.statusFor('example.com', { sessionId: temp.id })).counts.cookies, 1);
  assert.equal((await app.statusFor('other.com', { sessionId: temp.id })).counts.cookies, 1);

  env.closeTab(exampleTab.id);
  await app.flush();

  assert.equal((await app.statusFor('example.com', { sessionId: temp.id })).counts.cookies, 0);
  assert.equal((await app.statusFor('other.com', { sessionId: temp.id })).counts.cookies, 1);
  assert.equal(env.cookiesFor('example.com').length, 1, '真实 cookie 不被自定义容器清理');
  assert.equal(env.cookiesFor('other.com').length, 1);
  assert.equal(env.history.some((h) => h.url.includes('example.com')), false);
  assert.equal(env.history.some((h) => h.url.includes('other.com')), true);

  const stored = await app.sessions.get(temp.id);
  assert.equal(stored.windowId, 0, '默认模式没有独立窗口');
  assert.equal(env.tabs.size, 1, '自定义容器记录仍保留，另一个域的标签页还在');
  assert.ok(stored, '自定义容器应继续存在');
});

test('自定义容器：关闭默认所在的窗口也按关窗结算虚拟 jar', async () => {
  const { env, app } = await boot({
    cookies: [cookie()],
    history: [{ url: 'https://example.com/secret', title: 'secret', lastVisitTime: 1 }],
  });

  const temp = await app.createSession({
    mode: 'isolated',
    url: 'https://example.com/a',
  });
  await app.flush();
  assert.equal(temp.windowId, 0, '默认没有独立窗口');
  assert.equal((await env.chrome.windows.getAll()).length, 1);

  const tab = tabByUrl(env, 'example.com/a');
  env.ev.webRequestHeaders._emit({
    tabId: tab.id,
    url: 'https://example.com/a',
    responseHeaders: [{ name: 'set-cookie', value: 'sid=tmp; Path=/; Secure; HttpOnly' }],
  });
  await app.flush();
  assert.equal((await app.statusFor('example.com', { sessionId: temp.id })).counts.cookies, 1);

  await env.closeWindow(1);
  await app.flush();

  assert.equal((await app.statusFor('example.com', { sessionId: temp.id })).counts.cookies, 0);
  assert.equal(env.cookiesFor('example.com').length, 1, '真实 cookie 不属于自定义容器，不能误删');
  assert.equal(env.history.some((h) => h.url.includes('example.com')), false);

  const stored = await app.sessions.get(temp.id);
  assert.ok(stored, '容器记录可以保留，方便重新打开');
  assert.equal(stored.windowId, 0);
});

test('自定义容器跨窗口：关掉一个窗口时不提前清虚拟数据', async () => {
  const { env, app } = await boot({
    cookies: [cookie()],
    history: [{ url: 'https://example.com/a', title: 'a', lastVisitTime: 1 }],
  });

  const temp = await app.createSession({
    mode: 'isolated',
    url: 'https://example.com/a',
  });
  await app.flush();
  const first = tabByUrl(env, 'example.com/a');
  env.ev.webRequestHeaders._emit({
    tabId: first.id,
    url: 'https://example.com/a',
    responseHeaders: [{ name: 'set-cookie', value: 'sid=tmp; Path=/; Secure; HttpOnly' }],
  });
  await app.flush();

  env.addTab(9001, 'https://example.com/b', {
    windowId: 2,
    openerTabId: first.id,
  });
  await app.flush();
  const second = tabByUrl(env, 'example.com/b');
  assert.ok(second);
  assert.equal((await app.sessionForTab(second)).id, temp.id);

  await env.closeWindow(1);
  await app.flush();
  assert.equal(
    (await app.statusFor('example.com', { sessionId: temp.id })).counts.cookies,
    1,
    '同一个自定义容器在另一个窗口还有标签页，虚拟 jar 不能提前清'
  );
  assert.equal(
    env.history.some((h) => h.url.includes('example.com')),
    true,
    '容器还没结束，历史也不能提前清'
  );

  await env.closeWindow(2);
  await app.flush();
  assert.equal((await app.statusFor('example.com', { sessionId: temp.id })).counts.cookies, 0);
  assert.equal(env.cookiesFor('example.com').length, 1, '真实 cookie 始终不被自定义容器触碰');
  assert.equal(env.history.some((h) => h.url.includes('example.com')), false);
});

test('默认容器：最后一个标签页关闭才清；共享 cookie store 不误伤其他容器', async () => {
  const { env, app } = await boot({ cookies: [cookie()] });
  await app.setPolicy('example.com', { autoWipe: true, wipeHistory: true });

  const a = await app.createSession({
    mode: 'normal',
    url: 'https://example.com/a',
  });
  const b = await app.createSession({
    mode: 'normal',
    url: 'https://example.com/b',
  });
  await app.flush();

  env.closeTab(tabByUrl(env, 'example.com/a').id);
  await app.flush();
  assert.equal(env.cookiesFor('example.com').length, 1, '另一个容器还开着同一个域，不能清');

  env.closeTab(tabByUrl(env, 'example.com/b').id);
  await app.flush();
  assert.equal(env.cookiesFor('example.com').length, 0, '最后一个标签页关闭后清干净');

  assert.ok(a.id);
  assert.ok(b.id);
});

test('自定义容器窗口创建失败时退回默认容器', async () => {
  const { env, app } = await boot();
  await app.setSettings({ tempNewWindow: true });
  env.chrome.windows.create = async () => {
    throw new Error('window create failed');
  };

  const warn = console.warn;
  console.warn = () => {};
  try {
    const result = await app.createSession({ mode: 'isolated' });
    assert.equal(result.fallback, true);
    assert.equal(result.mode, 'normal');
    assert.equal(result.open, true);
  } finally {
    console.warn = warn;
  }
});

test('自定义容器也支持快照；关窗后快照保留，但容器不再持有账号', async () => {
  const { env, app } = await boot({
    cookies: [cookie()],
    siteStorage: {
      'https://example.com': { localStorage: { token: '1' }, sessionStorage: {} },
    },
  });

  await app.setSettings({ tempNewWindow: true });
  const temp = await app.createSession({
    mode: 'isolated',
    url: 'https://example.com/a',
  });
  await app.flush();

  const snap = await app.snapshotDomain('example.com', 'work', {
    sessionId: temp.id,
  });
  assert.equal(snap.label, 'work');

  const before = await app.profilesFor('example.com', temp.id);
  assert.equal(before.length, 1);
  assert.equal(before[0].active, true);

  await env.closeWindow(temp.windowId);
  await app.flush();

  const after = await app.profilesFor('example.com', temp.id);
  assert.equal(after.length, 1, '自定义容器关闭不应删除快照');
  assert.equal(after[0].active, false);
  assert.equal(env.cookiesFor('example.com').length, 1, '自定义容器关闭不能动默认容器的真实 cookie');
});

test('自定义容器：已经打开时点击只切换聚焦，不新建标签页', async () => {
  const { env, app } = await boot();
  const temp = await app.createSession({
    mode: 'isolated',
    url: 'https://example.com/a',
  });
  await app.flush();

  const tempTab = tabByUrl(env, 'example.com/a');
  const other = env.addTab(7701, 'https://other.com/');
  await app.flush();
  await env.chrome.tabs.update(other.id, { active: true });
  await app.flush();
  assert.equal((await env.chrome.tabs.get(tempTab.id)).active, false);

  const before = env.tabs.size;
  await app.activateSession(await app.sessions.get(temp.id));
  await app.flush();

  assert.equal(env.tabs.size, before, '已打开的自定义容器不应再开新标签页');
  assert.equal((await env.chrome.tabs.get(tempTab.id)).active, true, '应切回原标签页');
  assert.equal(tabByUrl(env, 'example.com/a').id, tempTab.id);
});

test('自定义容器点击未打开时重新打开全部起始页', async () => {
  const { env, app } = await boot();
  const temp = await app.createSession({
    mode: 'isolated',
    urls: ['https://empty-a.test/x', 'https://empty-b.test/y'],
  });
  await app.flush();

  for (const tab of [...env.tabs.values()]) env.closeTab(tab.id);
  await app.flush();

  await app.activateSession(await app.sessions.get(temp.id));
  await app.flush();

  assert.ok(tabByUrl(env, 'empty-a.test/x'));
  assert.ok(tabByUrl(env, 'empty-b.test/y'));
});

test('有网址的标签页也能拿到可点击、可删除的容器列表', async () => {
  const { env, app } = await boot();
  const normalTab = env.addTab(7701, 'https://example.com/page');
  await app.flush();

  const status = await app.handleMessage(
    { type: 'STATUS', domain: 'example.com', tabId: normalTab.id, windowId: 1 },
    { tab: { id: normalTab.id } }
  );
  assert.ok(status.sessions.length >= 1);
  for (const item of status.sessions) {
    assert.equal(typeof item.id, 'string', '同一响应里的容器必须是已解析对象，不能是 Promise');
    assert.equal(typeof item.name, 'string');
  }
  const temp = await app.createSession({ mode: 'isolated', url: 'https://example.com/a' });
  await app.flush();

  const next = await app.handleMessage(
    { type: 'STATUS', domain: 'example.com', tabId: normalTab.id, windowId: 1 },
    { tab: { id: normalTab.id } }
  );
  const listed = next.sessions.find((s) => s.id === temp.id);
  assert.ok(listed, '有网址的标签页返回的容器列表里应包含自定义容器');
  assert.equal(typeof listed.id, 'string');

  const removed = await app.handleMessage({ type: 'DELETE_SESSION', id: temp.id }, {});
  assert.equal(removed.removed, true);
  assert.equal(await app.sessions.get(temp.id), null);
});

test('启动时清理旧版本留下的隐藏自动状态，不混进快照列表', async () => {
  const legacy = {
    id: 'legacy-live',
    label: '自动状态',
    kind: 'live',
    owner: 'old-session',
    createdAt: 1,
    size: 1,
    payload: { cookies: [] },
  };
  const { env, app } = await boot({
    local: {
      domains: ['example.com'],
      'vault:example.com': [legacy],
    },
  });

  assert.deepEqual(env.local.get('vault:example.com'), []);
  assert.deepEqual(await app.profilesFor('example.com'), []);
});

test('自定义容器恢复快照后会打 intentional 标记，启动清扫不误杀', async () => {
  const { env, app } = await boot({
    cookies: [cookie()],
    siteStorage: {
      'https://example.com': { localStorage: { token: '1' }, sessionStorage: {} },
    },
  });

  const temp = await app.createSession({
    mode: 'isolated',
    url: 'https://example.com/a',
  });
  await app.flush();
  const tab = tabByUrl(env, 'example.com/a');
  const snap = await app.snapshotDomain('example.com', 'work', { sessionId: temp.id });

  await app.restoreDomain('example.com', snap.id, {
    sessionId: temp.id,
    tabId: tab.id,
  });

  const pol = await app.readPolicy('example.com');
  assert.equal(pol.intentional, true, '恢复后要防止启动清扫当成崩溃残留');

  await app.startupSweep();
  assert.equal(env.cookiesFor('example.com').length, 1, 'intentional 的恢复不应被启动清扫');
});

test('关窗结算只跑一次（同一个窗口只结算一遍）', async () => {
  const { env, app } = await boot({
    cookies: [cookie()],
    siteStorage: {
      'https://example.com': { localStorage: { token: '1' }, sessionStorage: {} },
    },
  });

  await app.setSettings({ tempNewWindow: true });
  const temp = await app.createSession({
    mode: 'isolated',
    url: 'https://example.com/a',
  });
  await app.flush();
  const tab = tabByUrl(env, 'example.com/a');
  env.ev.webRequestHeaders._emit({
    tabId: tab.id,
    url: 'https://example.com/a',
    responseHeaders: [{ name: 'set-cookie', value: 'sid=tmp; Path=/; Secure; HttpOnly' }],
  });
  await app.flush();
  await app.snapshotDomain('example.com', 'work', { sessionId: temp.id });

  const removing = env.closeWindow(temp.windowId);
  const first = app.handleWindowRemoved(temp.windowId);
  const second = app.handleWindowRemoved(temp.windowId);
  assert.equal(first, second, '同一个窗口的结算必须复用同一个 Promise');
  await removing;
  await Promise.all([first, second]);
  await app.flush();

  // 关窗只清理，不再顺手存一条（自动捕获已移除）
  const profiles = await app.profilesFor('example.com', temp.id);
  assert.equal(profiles.length, 1, '关窗不该凭空多出快照');
  assert.deepEqual(
    await app.profilesFor('example.com', 'normal'),
    [],
    '默认容器不该看到自定义容器的快照'
  );
  assert.equal(env.cookiesFor('example.com').length, 1, '默认容器真实 cookie 必须保留');
});

test('右键菜单：可从任意页面把链接打开到默认或自定义容器', async () => {
  const { env, app } = await boot();
  const normal = await app.createSession({ mode: 'normal', name: 'work' });
  const temp = await app.createSession({ mode: 'isolated', name: 'temp' });
  await app.rebuildMenus();

  const tempMenu = env.menus.get(`dc:open:${temp.id}`);
  const normalMenu = env.menus.get(`dc:open:${normal.id}`);
  assert.ok(tempMenu);
  assert.ok(normalMenu);
  assert.match(tempMenu.title, /自定义/);
  // 默认那条的副标题写「默认」，不写「普通」：
  // 「普通」读起来像档次差别，而它真正的身份是"没有单独隔离、就是浏览器本来那个"。
  assert.match(normalMenu.title, /默认/);
  assert.doesNotMatch(normalMenu.title, /普通/);

  await app.handleMenuClick({
    menuItemId: `dc:open:${temp.id}`,
    linkUrl: 'https://example.com/from-menu',
  });
  await app.flush();

  const tab = tabByUrl(env, 'example.com/from-menu');
  assert.ok(tab);
  const owner = await app.sessionForTab(tab);
  assert.equal(owner.id, temp.id);
});

test('删除自定义容器时先结算再移除记录，不留下 cookie 与历史', async () => {
  const { env, app } = await boot({
    cookies: [cookie()],
    history: [{ url: 'https://example.com/secret', title: 'secret', lastVisitTime: 1 }],
  });

  const temp = await app.createSession({
    mode: 'isolated',
    url: 'https://example.com/secret',
  });
  await app.flush();
  const tab = tabByUrl(env, 'example.com/secret');
  env.ev.webRequestHeaders._emit({
    tabId: tab.id,
    url: 'https://example.com/secret',
    responseHeaders: [{ name: 'set-cookie', value: 'sid=tmp; Path=/; Secure; HttpOnly' }],
  });
  await app.flush();

  await app.deleteSession(temp.id);
  await app.flush();

  assert.equal(await app.sessions.get(temp.id), null);
  assert.equal(env.cookiesFor('example.com').length, 1, '删除自定义容器不能清默认容器真实 cookie');
  const jars = env.session.get('jars') || {};
  assert.equal((jars[temp.id] || []).length, 0, '自定义容器虚拟 jar 必须清空');
  assert.equal(env.history.some((h) => h.url.includes('example.com')), false);
});

test('自定义容器窗口关闭后登记 pending storage cleanup，普通页下次访问时取走', async () => {
  const { env, app } = await boot();
  const temp = await app.createSession({
    mode: 'isolated',
    url: 'https://example.com/a',
  });
  await app.flush();

  const tempTab = tabByUrl(env, 'example.com/a');
  env.ev.webRequestHeaders._emit({
    tabId: tempTab.id,
    url: 'https://example.com/a',
    responseHeaders: [{ name: 'set-cookie', value: 'sid=tmp; Path=/; Secure; HttpOnly' }],
  });
  await app.flush();

  env.closeTab(tempTab.id);
  await app.flush();

  const pending = env.session.get('storageCleanup') || {};
  const entries = pending['https://example.com'] || [];
  assert.equal(entries.length, 1, '窗口关闭时页面已经没了，必须留下待清理记录');
  assert.match(entries[0].prefix, /^__crisplogin_/);
  assert.match(entries[0].shadow, /^__crisplogin_shadow_/);

  // 普通标签页下次访问同一个 origin：后台把待办交给它的 shim。
  const normal = env.addTab(7601, 'https://example.com/check');
  await app.flush();
  const cfg = await app.handleMessage(
    { type: 'ISOLATION_CONFIG', url: 'https://example.com/check' },
    { tab: { id: normal.id, url: normal.url } }
  );
  assert.equal(cfg.active, false);
  assert.equal(cfg.cleanup.length, 1);
  assert.equal(cfg.cleanup[0].prefix, entries[0].prefix);
  assert.equal((env.session.get('storageCleanup') || {})['https://example.com'], undefined);
});

test('自定义容器 wipe 不会清掉默认容器的状态', async () => {
  const { env, app } = await boot();
  // 快照指针按容器记：默认容器用自己的那条
  await app.sessions.setActive('normal', 'example.com', 'normal-snap');
  await app.setPolicy('example.com', { intentional: true });

  const temp = await app.createSession({
    mode: 'isolated',
    url: 'https://example.com/a',
  });
  await app.flush();
  await app.wipeDomain('example.com', { sessionId: temp.id, reason: 'manual' });
  await app.flush();

  const normal = await app.sessions.get('normal');
  assert.equal(normal.active['example.com'], 'normal-snap', '自定义容器抹除不该动主容器的指针');
  assert.equal((await app.readPolicy('example.com')).intentional, true);
});

/* ------------------------------------------------ 自动标签分组：开/关立即生效 */

test('自动分组：关掉开关就当场拆组，再打开重新归组', async () => {
  const { env, app } = await boot();
  await app.setSettings({ autoGroup: true });

  const temp = await app.createSession({
    mode: 'isolated',
    url: 'https://example.com/a',
  });
  await app.flush();
  const tab = tabByUrl(env, 'example.com/a');
  assert.ok(tab.groupId >= 0, '开关开着，自定义容器的标签页应该进组');
  const groupId = tab.groupId;

  // 走和 popup/侧边栏完全一样的消息路径
  await app.handleMessage({ type: 'SET_SETTINGS', patch: { autoGroup: false } });
  await app.flush();

  assert.equal(env.tabs.get(tab.id).groupId, -1, '关掉开关，已经分好的组必须拆开');
  assert.ok(
    env.calls.some((c) => c.type === 'tabs.ungroup' && c.tabIds.includes(tab.id)),
    '要真的调用 ungroup，而不是只改自己的记录'
  );
  assert.deepEqual(
    (await app.sessions.get(temp.id)).groups,
    {},
    '组记录也要清掉，否则下次打开会往一个已经不存在的组里塞'
  );

  await app.handleMessage({ type: 'SET_SETTINGS', patch: { autoGroup: true } });
  await app.flush();

  const regrouped = env.tabs.get(tab.id).groupId;
  assert.ok(regrouped >= 0, '再打开开关，同一个自定义容器的标签页要重新归组');
  assert.notEqual(regrouped, groupId, '重新归组会建一个新组，旧组已经拆空了');
});
