/**
 * 界面层两个"点了没反应"的坑，以及这一版新增的「临近 Tab」「浏览器 UA」。
 *
 * 为什么把 DOM 部件也拉进 Node 测：`icons.js` 的两步确认按钮出过一次
 * "删除快照点了没反应"—— 第二次点击调用 `onClick()` 时没把事件传下去，
 * 调用方写的是 `(e) => del(p, e.currentTarget)`，于是 `undefined.currentTarget`
 * 抛在事件回调里，界面静默失效。这类错误 `node --check` 和静态检查都抓不到，
 * 只有真的点两下才知道。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createMockChrome } from './mock-chrome.mjs';
import { createApp } from '../src/background/app.js';

/* ---------------------------------------------------------------- 极简 DOM */

/** icons.js 只用到 createElement / createElementNS + 几个属性方法，够用就行。 */
function installFakeDom() {
  const make = (tag) => ({
    tagName: tag,
    children: [],
    attributes: {},
    listeners: {},
    classList: {
      set: new Set(),
      add(c) {
        this.set.add(c);
      },
      remove(c) {
        this.set.delete(c);
      },
      contains(c) {
        return this.set.has(c);
      },
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    setAttribute(k, v) {
      this.attributes[k] = String(v);
    },
    addEventListener(type, fn) {
      (this.listeners[type] = this.listeners[type] || []).push(fn);
    },
    async fire(type, event) {
      for (const fn of this.listeners[type] || []) await fn(event);
    },
  });
  globalThis.document = {
    createElement: (tag) => make(tag),
    createElementNS: (_ns, tag) => make(tag),
  };
  return make;
}

const { actionButton } = await import('../src/shared/icons.js');
const { t } = await import('../src/shared/i18n.js');

test('两步确认按钮：第二次点击要把事件传给 onClick（删除快照静默失效的根因）', async () => {
  installFakeDom();
  const seen = [];
  const btn = actionButton({
    icon: 'trash',
    label: '删除',
    hint: '删除这条快照',
    danger: true,
    armed: true,
    onClick: (e) => seen.push(e && e.currentTarget),
  });

  // 待确认态必须"看得见"：图标按钮只换个颜色，用户会当成点了没反应。
  // 文案由 CSS 的 ::after 从 data-armed 里取，属性没了就等于没确认提示。
  // 问号本身也走词典（西语 ¿…?、日语 ？、法语前置空格），所以这里对着 t() 断言。
  const armed = t('action.armed', { label: '删除' });
  assert.equal(btn.attributes['data-armed'], armed, '待确认态要带可见的确认文案');

  await btn.fire('click', { currentTarget: btn }); // 第一次：只是上膛
  assert.equal(seen.length, 0, '第一次点击只该进入"再点一次确认"');
  assert.ok(btn.classList.contains('armed'));
  assert.equal(btn.attributes['data-armed'], armed, '上膛后文案还在');

  await btn.fire('click', { currentTarget: btn }); // 第二次：真的执行
  assert.equal(seen.length, 1, '第二次点击必须真的执行');
  assert.equal(seen[0], btn, 'onClick 必须收到事件，否则 e.currentTarget 是 undefined');
  assert.ok(!btn.classList.contains('armed'), '执行完要退膛，否则下次一点就删');
});

test('普通图标按钮：点击直接把事件传下去', async () => {
  installFakeDom();
  const seen = [];
  const btn = actionButton({
    icon: 'copy',
    label: '复制',
    onClick: (e) => seen.push(e && e.currentTarget),
  });
  await btn.fire('click', { currentTarget: btn });
  assert.equal(seen[0], btn);
});

/* ------------------------------------------------------- 后台：临近 Tab / UA */

async function boot(seed = {}) {
  const env = createMockChrome(seed);
  const app = createApp(env.chrome);
  app.start();
  await app.bootstrap();
  return { env, app };
}

const tabOrder = (env, windowId = 1) => {
  const win = env.windows.get(windowId);
  return win ? win.tabs.slice() : [];
};

/** 按地址找标签页（CREATE_SESSION 返回的是容器视图，不带 tabId）。 */
const tabByUrl = (env, needle) =>
  [...env.tabs.values()].find((t) => String(t.url || '').includes(needle)) || null;

test('临近 Tab：勾选后新标签页插在当前标签页右边，不跳到标签栏末尾', async () => {
  const { env, app } = await boot();
  env.addTab(1, 'https://one.test/');
  env.addTab(2, 'https://two.test/');
  env.addTab(3, 'https://three.test/');
  await app.flush();

  await app.handleMessage({ type: 'SET_SETTINGS', patch: { nearTab: true } });

  // 从第 1 个标签页（index 0）发起 → 新标签页应该落在 index 1
  await app.handleMessage({
    type: 'CREATE_SESSION',
    mode: 'isolated',
    url: 'https://one.test/x',
    tabId: 1,
  });

  const opened = tabByUrl(env, 'one.test/x');
  assert.ok(opened, '自定义容器的标签页应该开出来了');
  // env.tabs 里存的是原始记录（没有 index），index 由 chrome.tabs.get 算出来
  assert.equal((await env.chrome.tabs.get(opened.id)).index, 1, '新标签页要贴着锚点，不是排到末尾');
  assert.deepEqual(tabOrder(env).slice(0, 2), [1, opened.id], '窗口里的顺序也要对');
});

test('临近 Tab：关掉时仍然追加到标签栏末尾', async () => {
  const { env, app } = await boot();
  env.addTab(1, 'https://one.test/');
  env.addTab(2, 'https://two.test/');
  await app.flush();

  await app.handleMessage({
    type: 'CREATE_SESSION',
    mode: 'isolated',
    url: 'https://one.test/x',
    tabId: 1,
  });

  const opened = tabByUrl(env, 'one.test/x');
  assert.ok(opened);
  const order = tabOrder(env);
  assert.equal(order[order.length - 1], opened.id, '默认行为是追加到末尾');
});

test('临近 Tab：把当前页面「带入」另一个容器时同样贴着锚点开', async () => {
  const { env, app } = await boot();
  env.addTab(1, 'https://one.test/');
  env.addTab(2, 'https://two.test/');
  env.addTab(3, 'https://three.test/');
  await app.flush();
  await app.handleMessage({ type: 'SET_SETTINGS', patch: { nearTab: true } });

  const other = await app.createSession({ mode: 'normal', name: '另一个' });
  await app.flush();

  const r = await app.handleMessage({
    type: 'OPEN_IN_SESSION',
    id: other.id,
    url: 'https://two.test/deep',
    tabId: 2,
  });

  assert.equal((await env.chrome.tabs.get(r.tabId)).index, 2, '应该插在 2 号标签页（index 1）右边');
});

test('临近 Tab：从容器列表点进一个没打开的默认容器，标签页也要贴着锚点开', async () => {
  const { env, app } = await boot();
  env.addTab(1, 'https://one.test/');
  env.addTab(2, 'https://two.test/');
  env.addTab(3, 'https://three.test/');
  await app.flush();
  await app.handleMessage({ type: 'SET_SETTINGS', patch: { nearTab: true } });

  const normal = await app.createSession({ mode: 'normal', name: '普通' });
  await app.flush();
  const before = new Set(env.tabs.keys());

  // 点容器卡片 = ACTIVATE_SESSION，锚点是发起操作的那个标签页。
  // 这条路径以前没带 tabId，标签页被追加到末尾，看着像"跨过中间的自定义容器"。
  await app.handleMessage({ type: 'ACTIVATE_SESSION', id: normal.id, tabId: 1 });

  const opened = [...env.tabs.values()].find((t) => !before.has(t.id));
  assert.ok(opened, '默认容器应该开出一个标签页');
  assert.equal((await env.chrome.tabs.get(opened.id)).index, 1, '要贴着 1 号标签页，不能排到末尾');
});

test('临近 Tab：没有 tabId 时退回窗口里的活动标签页（右键菜单 / 快捷键发起）', async () => {
  const { env, app } = await boot();
  env.addTab(1, 'https://one.test/', { active: false });
  env.addTab(2, 'https://two.test/'); // 活动标签页，index 1
  env.addTab(3, 'https://three.test/', { active: false }); // 它后面还有一个，才能分辨"贴着"和"追加"
  await app.flush();
  await app.handleMessage({ type: 'SET_SETTINGS', patch: { nearTab: true } });

  // 这条路径没有 tabId（不是从 popup / 侧边栏发起的），锚点取"当前标签页"
  await app.handleMessage({
    type: 'CREATE_SESSION',
    mode: 'isolated',
    url: 'https://one.test/x',
  });

  const opened = tabByUrl(env, 'one.test/x');
  assert.ok(opened, '标签页应该开出来了');
  assert.equal(
    (await env.chrome.tabs.get(opened.id)).index,
    2,
    '要贴着活动标签页（index 1）右边，不是排到末尾'
  );
});

test('临近 Tab：关掉时，点容器卡片仍然追加到末尾', async () => {
  const { env, app } = await boot();
  env.addTab(1, 'https://one.test/');
  env.addTab(2, 'https://two.test/');
  await app.flush();

  const normal = await app.createSession({ mode: 'normal', name: '普通' });
  await app.flush();
  const before = new Set(env.tabs.keys());

  await app.handleMessage({ type: 'ACTIVATE_SESSION', id: normal.id, tabId: 1 });

  const opened = [...env.tabs.values()].find((t) => !before.has(t.id));
  assert.ok(opened);
  const order = tabOrder(env);
  assert.equal(order[order.length - 1], opened.id, '开关关掉时维持原来的追加行为');
});

/* ---- 浏览器自己开的标签页（Cmd+T / ⌘ 点链接）：扩展拦不到，只能生出来再搬 ---- */

test('临近 Tab：Cmd+T 开的标签页也要贴着当前标签页（Chrome 开的，事后搬回来）', async () => {
  const { env, app } = await boot();
  env.addTab(1, 'https://one.test/', { active: true });
  env.addTab(2, 'https://two.test/', { active: false });
  env.addTab(3, 'https://three.test/', { active: false });
  await app.flush();
  await app.handleMessage({ type: 'SET_SETTINGS', patch: { nearTab: true } });

  // Cmd+T：Chrome 先把新标签页追加到末尾，然后才轮到我们
  env.addTab(4, 'chrome://newtab/', { active: true });
  await app.flush();

  assert.deepEqual(tabOrder(env), [1, 4, 2, 3], '要挨着 1 号标签页（index 0）右边');
});

test('临近 Tab：⌘ 点链接开出来的页贴着「你点的那一页」，不是活动页', async () => {
  const { env, app } = await boot();
  env.addTab(1, 'https://one.test/', { active: true }); // 活动页，index 0
  env.addTab(2, 'https://two.test/', { active: false }); // 链接是从这一页点的，index 1
  env.addTab(3, 'https://three.test/', { active: false });
  await app.flush();
  await app.handleMessage({ type: 'SET_SETTINGS', patch: { nearTab: true } });

  env.addTab(4, 'https://two.test/deep', { active: false, openerTabId: 2 });
  await app.flush();

  assert.deepEqual(tabOrder(env), [1, 2, 4, 3], '锚点是 opener，不是活动标签页');
});

test('临近 Tab：关掉时，Cmd+T 开的标签页留在末尾', async () => {
  const { env, app } = await boot();
  env.addTab(1, 'https://one.test/', { active: true });
  env.addTab(2, 'https://two.test/', { active: false });
  await app.flush();

  env.addTab(3, 'chrome://newtab/', { active: true });
  await app.flush();

  assert.deepEqual(tabOrder(env), [1, 2, 3], '开关关掉就不该插手 Chrome 的行为');
  assert.equal(env.calls.filter((c) => c.type === 'tabs.move').length, 0, '一次都不该搬');
});

test('临近 Tab：启动时恢复的标签页不被搬动（URL 是真实网页、也没有 opener）', async () => {
  const { env, app } = await boot();
  env.addTab(1, 'https://one.test/', { active: true });
  await app.flush();
  await app.handleMessage({ type: 'SET_SETTINGS', patch: { nearTab: true } });

  // 恢复标签页：一个个追加到末尾，URL 是真实页面、没有 openerTabId
  env.addTab(2, 'https://two.test/', { active: false });
  env.addTab(3, 'https://three.test/', { active: false });
  await app.flush();

  assert.deepEqual(tabOrder(env), [1, 2, 3], '恢复的标签页要保持原样，不能重排标签栏');
  assert.equal(env.calls.filter((c) => c.type === 'tabs.move').length, 0);
});

test('临近 Tab：锚点钉在最左边时，新标签页插在钉住区之后，不钻进钉住区', async () => {
  const { env, app } = await boot();
  env.addTab(1, 'https://one.test/', { active: true, pinned: true });
  env.addTab(2, 'https://two.test/', { active: false, pinned: true });
  env.addTab(3, 'https://three.test/', { active: false });
  await app.flush();
  await app.handleMessage({ type: 'SET_SETTINGS', patch: { nearTab: true } });

  env.addTab(4, 'chrome://newtab/', { active: true });
  await app.flush();

  assert.deepEqual(tabOrder(env), [1, 2, 4, 3], 'index 1 还在钉住区里，得让到钉住区后面');
});

test('临近 Tab：新标签页本来就在目标位置时不搬（省一次无谓的移动）', async () => {
  const { env, app } = await boot();
  env.addTab(1, 'https://one.test/', { active: false });
  env.addTab(2, 'https://two.test/', { active: true }); // 活动页在末尾
  await app.flush();
  await app.handleMessage({ type: 'SET_SETTINGS', patch: { nearTab: true } });

  env.addTab(3, 'chrome://newtab/', { active: true });
  await app.flush();

  assert.deepEqual(tabOrder(env), [1, 2, 3]);
  assert.equal(env.calls.filter((c) => c.type === 'tabs.move').length, 0, '追加到末尾正好就是目标位置');
});

test('临近 Tab：目标位置落在别人的标签组里就不搬（不替用户加入别人的组）', async () => {
  const { env, app } = await boot();
  env.addTab(1, 'https://one.test/', { active: true });
  env.addTab(2, 'https://two.test/', { active: false, groupId: 7 }); // 紧挨着锚点的组
  env.addTab(3, 'https://three.test/', { active: false });
  await app.flush();
  await app.handleMessage({ type: 'SET_SETTINGS', patch: { nearTab: true } });

  env.addTab(4, 'chrome://newtab/', { active: true });
  await app.flush();

  assert.deepEqual(tabOrder(env), [1, 2, 3, 4], '插在 index 1 就等于进了那个组，宁可不动');
});

test('浏览器 UA：选中预设后，给这个容器的标签页下发 user-agent 规则', async () => {
  const { env, app } = await boot();
  env.addTab(1, 'https://one.test/');
  await app.flush();

  const view = await app.handleMessage({ type: 'SET_SESSION_UA', ua: 'chrome-win' });
  assert.equal(view.ua, 'chrome-win', '容器记录上要真的存下来');

  const uaRules = env.dnrRules.filter((r) =>
    (r.action.requestHeaders || []).some((h) => h.header === 'user-agent')
  );
  assert.equal(uaRules.length, 1, '同一个 UA 合成一条规则');
  assert.deepEqual(uaRules[0].condition.tabIds, [1], '规则要作用在这个容器的标签页上');
  assert.match(uaRules[0].action.requestHeaders[0].value, /Windows NT 10\.0/);

  // 选回"不修改"：规则必须撤掉，不能留着继续改请求头
  const cleared = await app.handleMessage({ type: 'SET_SESSION_UA', ua: '' });
  assert.equal(cleared.ua, '');
  const left = env.dnrRules.filter((r) =>
    (r.action.requestHeaders || []).some((h) => h.header === 'user-agent')
  );
  assert.equal(left.length, 0, '恢复默认后不该再有 UA 规则');
});

test('浏览器 UA：只对设置它的容器生效（别的容器不受影响）', async () => {
  const { env, app } = await boot();
  env.addTab(1, 'https://one.test/');
  await app.flush();

  const temp = await app.createSession({ mode: 'isolated', url: 'https://one.test/t' });
  await app.flush();
  const tempTab = [...env.tabs.values()].find((t) => String(t.url).includes('/t'));
  assert.ok(temp && tempTab);

  await app.handleMessage({ type: 'SET_SESSION_UA', ua: 'iphone', sessionId: temp.id });

  const uaRules = env.dnrRules.filter((r) =>
    (r.action.requestHeaders || []).some((h) => h.header === 'user-agent')
  );
  assert.equal(uaRules.length, 1);
  assert.deepEqual(uaRules[0].condition.tabIds, [tempTab.id], '只覆盖自定义容器自己的标签页');
  assert.ok(!uaRules[0].condition.tabIds.includes(1), '默认容器的标签页不能被顺带改掉');
});

test('浏览器 UA：Client Hints 跟着 UA 一起下发（只改 user-agent 等于自报家门）', async () => {
  const { env, app } = await boot();
  env.addTab(1, 'https://one.test/');
  await app.flush();
  await app.handleMessage({ type: 'SET_SESSION_UA', ua: 'chrome-win' });

  const rule = env.dnrRules.find((r) =>
    (r.action.requestHeaders || []).some((h) => h.header === 'user-agent')
  );
  const header = (name) => rule.action.requestHeaders.find((h) => h.header === name);

  assert.equal(header('sec-ch-ua-platform').value, '"Windows"', '和 UA 说的是同一个平台');
  assert.equal(header('sec-ch-ua-mobile').value, '?0');
  assert.match(header('sec-ch-ua').value, /"Google Chrome";v="141"/);

  // 换成 Safari 身份：三个头必须删掉，而不是留着真实值
  await app.handleMessage({ type: 'SET_SESSION_UA', ua: 'safari-mac' });
  const safari = env.dnrRules.find((r) =>
    (r.action.requestHeaders || []).some((h) => h.header === 'user-agent')
  );
  const ops = safari.action.requestHeaders.filter((h) => h.header.startsWith('sec-ch-ua'));
  assert.equal(ops.length, 3);
  assert.ok(ops.every((h) => h.operation === 'remove'), '真 Safari 根本不发 Client Hints');
});

test('浏览器 UA：打开标签页时把 UA 写进 URL 标记，页面 JS 同步就能看到', async () => {
  const { env, app } = await boot();
  env.addTab(1, 'https://one.test/');
  await app.flush();
  await app.handleMessage({ type: 'SET_SESSION_UA', ua: 'iphone' });

  await app.handleMessage({ type: 'OPEN_IN_SESSION', id: 'normal', url: 'https://two.test/page' });
  await app.flush();

  const opened = [...env.tabs.values()].find((t) => String(t.url).includes('two.test'));
  assert.ok(opened, '要真的开出一页');
  assert.match(opened.url, /#__crisplogin__;ua=/, '默认容器没有 token，UA 标记照样要有');
  assert.match(decodeURIComponent(opened.url), /iPhone; CPU iPhone OS/, '整串 UA 都在里面');
});

test('浏览器 UA：页面来领配置时，默认容器也拿得到 UA', async () => {
  const { env, app } = await boot();
  const tab = env.addTab(1, 'https://one.test/');
  await app.flush();
  await app.handleMessage({ type: 'SET_SESSION_UA', ua: 'chrome-win' });

  const cfg = await app.handleMessage(
    { type: 'ISOLATION_CONFIG', url: 'https://one.test/' },
    { tab: { id: tab.id, url: tab.url } }
  );
  assert.equal(cfg.active, false, '默认容器不做隔离');
  assert.match(cfg.ua, /Windows NT 10\.0/, '但 UA 照样要下发，否则页面 JS 还是真实身份');
});
