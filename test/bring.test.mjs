/**
 * 「带入」= 把当前页挪到另一个容器里打开。点它先问一句：仅打开网址 / 带上当前状态。
 *
 * 「带状态」搬的是**当前容器此刻**的 cookie + 页面存储 —— 不是某条快照。
 * 三件事必须真的测到，光看代码看不出来：
 *  1. 菜单确实只有两项（没有第二层，不用先存过快照，也没有一行「取消」）；
 *  2. 状态真的搬过去了：普通 → 临时（真实 store → 虚拟 jar）、临时 → 普通（反向），
 *     两条方向都过一遍，否则"只在一个方向上碰巧对"看不出来；
 *  3. 目标容器本来就开着这个域时，用户点的那一页也要开出来。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createMockChrome } from './mock-chrome.mjs';
import { createApp } from '../src/background/app.js';
import { t } from '../src/shared/i18n.js';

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
  const env = createMockChrome(seed);
  const app = createApp(env.chrome);
  app.start();
  await app.bootstrap();
  return { env, app };
}

const normalSessionId = async (app) => {
  const list = await app.sessions.list();
  const normal = list.find((s) => s.default) || list[0];
  assert.ok(normal, '前提：容器 0 存在');
  return normal.id;
};

/**
 * 自定义容器的虚拟 jar（session storage 里的 `jars`）。
 * 假 chrome 的 storage 是 Map，取值要过 Map.get —— 不是普通对象。
 */
function jarOf(env, sessionId) {
  const jars = env.session.get('jars') || {};
  return jars[sessionId] || [];
}

/** 自定义容器的 URL 带着 `#__crisplogin__<token>`（页面 shim 认命名空间用），比对地址前先摘掉。 */
const bareUrl = (url) => String(url || '').split('#')[0];

/* ---------------------------------------------------------------- 后台 */

test('带入 + 带状态：把当前容器的真实 cookie 搬进自定义容器的虚拟 jar', async () => {
  const { env, app } = await boot({ cookies: [cookie({ value: 'A' })] });
  env.addTab(1, 'https://site.test/app');
  await app.flush();
  const from = await normalSessionId(app);

  const iso = await app.createSession({ mode: 'isolated' });
  await app.flush();

  const res = await app.handleMessage({
    type: 'OPEN_IN_SESSION',
    id: iso.id,
    url: 'https://site.test/deep',
    carryState: true,
    sessionId: from,
    tabId: 1,
  });

  assert.equal(res.carried, true, '走的是"带状态"那条路');
  const tab = await env.chrome.tabs.get(res.tabId);
  assert.equal(bareUrl(tab.url), 'https://site.test/deep', '开出来的是被带入的那一页');

  const jar = jarOf(env, iso.id);
  assert.deepEqual(
    jar.map((c) => `${c.name}=${c.value}`),
    ['sid=A'],
    '状态要真的落进这个自定义容器的虚拟 jar'
  );
  // 自定义容器不碰真实 store
  assert.equal(env.cookiesFor('site.test')[0].value, 'A', '真实 store 原样不动');
});

test('带入 + 带状态：自定义容器的虚拟 jar 也能反向搬进默认容器', async () => {
  const { env, app } = await boot({ cookies: [cookie({ value: 'A' })] });
  env.addTab(1, 'https://site.test/app');
  await app.flush();
  const from = await normalSessionId(app);

  const iso = await app.createSession({ mode: 'isolated', url: 'https://site.test/app' });
  await app.flush();

  // 先把 A 搬进自定义容器（这一步同时验证了"真实 store → 虚拟 jar"）
  const carried = await app.handleMessage({
    type: 'OPEN_IN_SESSION',
    id: iso.id,
    url: 'https://site.test/app',
    carryState: true,
    sessionId: from,
    tabId: 1,
  });
  assert.deepEqual(jarOf(env, iso.id).map((c) => c.value), ['A']);

  // 真实 store 换成 B —— 待会儿搬回去的必须是虚拟 jar 里的 A，不是这个 B
  env.cookiesFor('site.test')[0].value = 'B';

  const target = await app.createSession({ mode: 'normal', name: '另一个' });
  await app.flush();

  await app.handleMessage({
    type: 'OPEN_IN_SESSION',
    id: target.id,
    url: 'https://site.test/deep',
    carryState: true,
    sessionId: iso.id,
    tabId: carried.tabId,
  });

  const left = env.cookiesFor('site.test');
  assert.equal(left.length, 1);
  assert.equal(left[0].value, 'A', '灌回来的是自定义容器那份状态，不是浏览器里现成的 B');
});

test('带入 + 带状态：不产生快照，也不给目标容器标「使用中」', async () => {
  const { env, app } = await boot({ cookies: [cookie({ value: 'A' })] });
  env.addTab(1, 'https://site.test/app');
  await app.flush();
  const from = await normalSessionId(app);

  const iso = await app.createSession({ mode: 'isolated', url: 'https://site.test/app' });
  await app.flush();
  await app.handleMessage({
    type: 'OPEN_IN_SESSION',
    id: iso.id,
    url: 'https://site.test/deep',
    carryState: true,
    sessionId: from,
    tabId: 1,
  });

  assert.deepEqual(await app.profilesFor('site.test', iso.id), [], '搬状态不等于存快照');
  assert.deepEqual(await app.profilesFor('site.test', from), [], '源容器也不该多出一条');
});

test('带入 + 带状态：目标容器已经开着这个域时，仍然要把这一页开出来', async () => {
  const { env, app } = await boot({ cookies: [cookie({ value: 'A' })] });
  env.addTab(1, 'https://site.test/home');
  await app.flush();
  const from = await normalSessionId(app);

  const other = await app.createSession({ mode: 'normal', name: '另一个' });
  await app.flush();
  // 目标容器在这个域上先有一页：applyPayloadToSession 会"就地重开"它，不会新开
  await app.handleMessage({
    type: 'OPEN_IN_SESSION',
    id: other.id,
    url: 'https://site.test/home',
    tabId: 1,
  });
  await app.flush();
  const before = new Set(env.tabs.keys());

  const res = await app.handleMessage({
    type: 'OPEN_IN_SESSION',
    id: other.id,
    url: 'https://site.test/deep',
    carryState: true,
    sessionId: from,
    tabId: 1,
  });

  const opened = [...env.tabs.values()].filter((t) => !before.has(t.id));
  assert.equal(opened.length, 1, '「带入」的意思是"这一页也开出来"，不能只搬状态');
  assert.equal(opened[0].url, 'https://site.test/deep');
  assert.equal(res.tabId, opened[0].id, '返回的 tabId 指向这一页');
});

/* ---------------------------------------------------------------- 菜单 */

/** 只实现 menu.js 用得到的那一小块 DOM —— 它是真代码，不是抄一份逻辑。 */
function installFakeDom() {
  const make = (tag) => {
    const el = {
      tagName: tag,
      children: [],
      style: {},
      attributes: {},
      listeners: {},
      className: '',
      textContent: '',
      title: '',
      disabled: false,
      parent: null,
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
        el.children.push(child);
        child.parent = el;
        return child;
      },
      append(...kids) {
        for (const k of kids) el.appendChild(k);
      },
      setAttribute(k, v) {
        el.attributes[k] = String(v);
      },
      remove() {
        if (el.parent) el.parent.children = el.parent.children.filter((c) => c !== el);
        if (document.activeElement === el) document.activeElement = null;
      },
      focus() {
        document.activeElement = el;
      },
      // 锚点固定在视口中部，菜单既有空间往下铺，也不会翻到上面
      getBoundingClientRect: () => ({ top: 200, bottom: 224, left: 260, right: 284, width: 24, height: 24 }),
      addEventListener(type, fn) {
        (el.listeners[type] = el.listeners[type] || []).push(fn);
      },
      async fire(type, event) {
        for (const fn of el.listeners[type] || []) await fn(event);
      },
    };
    return el;
  };

  const docListeners = {};
  globalThis.document = {
    body: make('body'),
    activeElement: null,
    createElement: (tag) => make(tag),
    createElementNS: (_ns, tag) => make(tag),
    addEventListener(type, fn) {
      (docListeners[type] = docListeners[type] || []).push(fn);
    },
    removeEventListener(type, fn) {
      docListeners[type] = (docListeners[type] || []).filter((f) => f !== fn);
    },
  };
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
  };
  return { make, docListeners };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

function menus() {
  return document.body.children.filter((c) => c.className === 'menu');
}

/**
 * 真实 DOM 的 textContent 会把子节点的字拼起来；假 DOM 只是个字段。
 * 菜单文案可能拆成几段（名字单独一档颜色），所以这里得自己往下走。
 */
function textOf(node) {
  if (!node) return '';
  // .pro-tag 是"要 PRO"的角标，不是名字的一部分
  if (node.className && String(node.className).includes('pro-tag')) return '';
  if (node.children && node.children.length) return node.children.map(textOf).join('');
  return node.textContent || '';
}

const labelOf = (item) => textOf(item.children.find((k) => k.className === 'menu-item-t'));

function itemLabels(menu) {
  return menu.children
    .filter((c) => c.className === 'menu-item')
    .map(labelOf);
}

function findItem(menu, label) {
  return menu.children.find((c) => c.className === 'menu-item' && labelOf(c) === label);
}

test('带入菜单：两项，没有第二层；「仅打开网址」直接返回 carryState:false', async () => {
  installFakeDom();
  const { chooseBringMode } = await import('../src/shared/bring.js');

  const pending = chooseBringMode({
    anchor: document.createElement('button'),
    session: { id: 's2', name: '容器 1' },
    from: { id: 's1', name: '容器 0' },
  });
  await tick();

  const [menu] = menus();
  assert.ok(menu, '点「带入」要先弹出一个菜单');
  // 菜单贴在**这个容器**的卡片上弹出，名字是已知的 —— 写进句子只是抄一遍上下文，
  // 一行十几个字反而看不出"要做的是哪件事"。容器名留给读屏。
  // 也不放「取消」：点外面 / Esc 都是取消，列成一行只会让要选的两项淹在三行里。
  assert.deepEqual(itemLabels(menu), [t('bring.plain'), t('bring.withState')]);
  assert.equal(menu.children.length, 2, '没有标题行，没有小字，也没有「取消」');
  assert.equal(
    menu.attributes['aria-label'],
    t('bring.aria', { name: '容器 1' }),
    '读屏仍要知道这是往哪个容器带'
  );

  await findItem(menu, t('bring.plain')).fire('click', { stopPropagation() {} });
  assert.deepEqual(await pending, {
    carryState: false,
    message: t('bring.donePlain', { name: '容器 1' }),
  });
  assert.equal(menus().length, 0, '选完菜单要收掉');
});

test('带入菜单：选「带上当前状态」就带状态，不用再挑一条快照', async () => {
  installFakeDom();
  const { chooseBringMode } = await import('../src/shared/bring.js');

  const pending = chooseBringMode({
    anchor: document.createElement('button'),
    session: { id: 's2', name: '容器 1' },
    from: { id: 's1', name: '容器 0' },
  });
  await tick();
  await findItem(menus()[0], t('bring.withState')).fire('click', { stopPropagation() {} });

  assert.deepEqual(await pending, {
    carryState: true,
    message: t('bring.doneState', { name: '容器 1' }),
  });
  assert.equal(menus().length, 0, '点完就结束，不该再弹第二层');
});

test('菜单：分段文案拼成一句完整的提示，不是 [object Object]', async () => {
  installFakeDom();
  const { openMenu } = await import('../src/shared/menu.js');

  // 分段（名字单独一档颜色）仍有人用（「选择记住的站点」列表）。提示框里必须是
  // 人能读的一句话 —— 直接把数组塞进 title 会得到 "在 ,[object Object], 打开"。
  const pending = openMenu(document.createElement('button'), {
    items: [{ value: 'a', label: ['在 ', { text: '容器 1', muted: true }, ' 打开'] }],
  });
  await tick();

  const [menu] = menus();
  const [item] = menu.children;
  assert.equal(item.title, '在 容器 1 打开');
  assert.ok(!item.title.includes('object'), '分段文案不能直接拼进 title');
  // 名字那一段要单独成段，否则"浅一档"的样式挂不上去
  const labelEl = item.children.find((k) => k.className === 'menu-item-t');
  const textEl = labelEl.children.find((k) => k.className === 'menu-item-x');
  assert.ok(textEl, '文字单独一层：截断只作用在文字上，才吃不掉后面的 PRO 标记');
  assert.equal(textEl.children[1].className, 'menu-item-n');
  assert.equal(textEl.children[1].textContent, '容器 1');

  await item.fire('click', { stopPropagation() {} });
  assert.equal(await pending, 'a');
});

test('带入菜单：没有当前容器时只留「仅打开网址」—— 点了只会报错的选项不该出现', async () => {
  installFakeDom();
  const { chooseBringMode } = await import('../src/shared/bring.js');

  const pending = chooseBringMode({
    anchor: document.createElement('button'),
    session: { id: 's2', name: '容器 1' },
    from: null,
  });
  await tick();

  const [menu] = menus();
  assert.deepEqual(itemLabels(menu), [t('bring.plain')], '点了只会报错的选项不该出现');
  await findItem(menu, t('bring.plain')).fire('click', { stopPropagation() {} });
  assert.equal((await pending).carryState, false);
});

test('带入菜单：点外面 = 取消，返回 null（菜单里没有「取消」这一项）', async () => {
  installFakeDom();
  const { chooseBringMode } = await import('../src/shared/bring.js');

  const pending = chooseBringMode({
    anchor: document.createElement('button'),
    session: { id: 's2', name: '容器 1' },
    from: { id: 's1', name: '容器 0' },
  });
  await tick();
  // 遮罩是菜单的兄弟节点，点它等于"点外面"
  const veil = document.body.children.find((n) => n.className === 'menu-veil');
  assert.ok(veil, '必须有一层接住"点外面就关"的遮罩');
  veil.fire('click');

  assert.equal(await pending, null);
});

test('菜单：Esc 只关菜单这一层，不往页面传', async () => {
  const { docListeners } = installFakeDom();
  const { openMenu, isMenuOpen } = await import('../src/shared/menu.js');

  const pending = openMenu(document.createElement('button'), {
    items: [{ value: 'a', label: '仅打开网址' }],
  });
  await tick();
  assert.equal(isMenuOpen(), true, '菜单开着的时候页面要知道该让路');

  const e = {
    key: 'Escape',
    stopped: false,
    preventDefault() {},
    stopPropagation() {
      e.stopped = true;
    },
  };
  for (const fn of [...docListeners.keydown]) fn(e);

  // 真实 DOM 里这一下会截断传播：页面自己的 Esc（关快照视图 / 关登录菜单）
  // 就不会跟着跑。少这一句，用户按一次 Esc 会连着退两层。
  assert.equal(e.stopped, true, 'Esc 必须被菜单吃掉');
  assert.equal(await pending, null, 'Esc = 取消，不是"选中第一项"');
  assert.equal(menus().length, 0, '菜单和遮罩都要摘干净');
  assert.equal(isMenuOpen(), false);
});

/* ------------------------------------------------- 气泡尾巴（菜单从哪儿弹出来的） */

/**
 * 给假 DOM 里的菜单一个高度。
 *
 * `place()` 靠 `menu.offsetHeight` 判断"下面放不放得开"，假 DOM 里它是 undefined，
 * 于是永远当作 0 —— 翻到上方那条分支就永远走不到。这里只给 div 塞一个高度，
 * 不动别的语义。
 */
function withMenuHeight(px) {
  const orig = document.createElement;
  document.createElement = (tag) => {
    const node = orig(tag);
    if (tag === 'div') node.offsetHeight = px;
    return node;
  };
  return () => {
    document.createElement = orig;
  };
}

const tailOf = () => document.body.children.find((c) => c.className === 'menu-tail');

test('菜单：边缘有一颗尾巴，横坐标对准锚点中心（不是菜单中心）', async () => {
  const { make } = installFakeDom();
  const { openMenu } = await import('../src/shared/menu.js');

  // 锚点固定在视口中部（见 installFakeDom）：left 260 / right 284，中心 272
  const pending = openMenu(make('button'), { items: [{ value: 'a', label: '仅打开网址' }] });
  await tick();

  const menu = menus()[0];
  const tail = tailOf();
  assert.ok(tail, '菜单要有尾巴，否则看不出它是从哪个按钮弹出来的');
  assert.equal(tail.classList.contains('is-in'), true, '显形后才能看见');
  assert.equal(tail.classList.contains('is-down'), false, '菜单在锚点下面时尾巴朝上');

  const left = parseFloat(menu.style.left);
  const cx = parseFloat(tail.style.left) + 5; // 方块边长 10，中心在左边缘 +5
  // 锚点中心 272 落在菜单里的位置；菜单左边缘会被夹回视口内，所以只能这么算
  assert.ok(cx > left + 10 && cx < left + 232 - 10, `尾巴不能压到圆角上，实际 ${cx}`);
  // 锚点中心相对菜单左边缘是 220，被圆角夹到 218
  assert.ok(Math.abs(cx - (left + 218)) <= 2, `尾巴要对准锚点中心，实际 ${cx}，菜单左边 ${left}`);

  // 尾巴是菜单的兄弟节点（菜单自己 overflow:auto，伪元素会被裁掉），关的时候要一起摘
  document.body.children.find((n) => n.className === 'menu-veil').fire('click');
  await pending;
  assert.equal(tailOf(), undefined, '关掉菜单要连尾巴一起摘干净');
});

test('菜单：下面放不开就翻到上方，尾巴跟着换成朝下', async () => {
  const { make } = installFakeDom();
  const restore = withMenuHeight(120);
  const { openMenu } = await import('../src/shared/menu.js');

  const anchor = make('button');
  // 贴着视口底部：800 - 784 = 16px，塞不下 120 高的菜单
  anchor.getBoundingClientRect = () => ({
    top: 760,
    bottom: 784,
    left: 260,
    right: 284,
    width: 24,
    height: 24,
  });

  const pending = openMenu(anchor, { items: [{ value: 'a', label: '仅打开网址' }] });
  await tick();
  restore();

  const menu = menus()[0];
  const tail = tailOf();
  assert.equal(tail.classList.contains('is-down'), true, '菜单翻到上面，尾巴要朝下');

  const top = parseFloat(menu.style.top);
  const h = 120;
  const tailY = parseFloat(tail.style.top) + 5; // 方块中心
  // 朝下的尾巴：中心落在菜单的**下**边缘上，露出来的那半在菜单外面
  assert.ok(Math.abs(tailY - (top + h)) <= 1, `尾巴要贴在菜单下边缘，实际 ${tailY} vs ${top + h}`);

  document.body.children.find((n) => n.className === 'menu-veil').fire('click');
  assert.equal(await pending, null);
});
