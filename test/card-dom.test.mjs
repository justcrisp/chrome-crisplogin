/**
 * 容器卡片的**DOM**：一行最多 3 个图标、多出来的进「⋮」，点进去要真的执行。
 *
 * 为什么 `card.test.mjs` 之外还要这一份：那边测的是 `planCardActions()` 这个纯函数，
 * 只能证明"该露哪三个"算对了；真正会坏的是**点了之后发生什么** ——
 * 菜单里那一项到底调没调回调、传给回调的是哪个按钮。这两件事在界面上
 * 都只表现为"点了没反应"或者"按钮变成空白方块"，肉眼很难归因。
 *
 * 三个具体的坑：
 *   1. 「⋮」的点击不能冒到卡片上（卡片标题是"切过去"，点更多等于顺手换了容器）；
 *   2. 动作拿到的必须是**影子按钮**，不能是「⋮」本身 —— 「复制」「删除」用的是
 *      `withBusy()`，它会把 `textContent` 换成"复制中"，结束再写回空字符串，
 *      于是「⋮」的 <svg> 就没了。默认 limit=3 时它们进不了菜单，但 limit 是参数；
 *   3. 「删除」在图标上是两步确认（`armed`），菜单里不能也是两步 ——
 *      那个状态绑在**按钮实例**上，菜单里点的是另一个节点，第一次点只会把它
 *      置成待确认态，然后那个节点就被丢掉了，等于"点了没反应"。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

/* ---------------------------------------------------------------- 极简 DOM */

/**
 * session-card / icons / menu 三个模块用到的那一小撮 API。
 *
 * 没有 innerHTML、没有选择器 —— 需要的地方一律用 `children` 手动找，
 * 这样"到底画出了什么"是显式的，不依赖任何选择器实现。
 */
function installFakeDom() {
  const make = (tag) => {
    const node = {
      tagName: tag,
      children: [],
      attributes: {},
      listeners: {},
      style: {},
      className: '',
      textContent: '',
      title: '',
      type: '',
      disabled: false,
      offsetWidth: 0,
      offsetHeight: 0,
      parentNode: null,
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
        toggle(c, on) {
          if (on === undefined) {
            if (this.set.has(c)) this.set.delete(c);
            else this.set.add(c);
          } else if (on) this.set.add(c);
          else this.set.delete(c);
        },
      },
      appendChild(child) {
        this.children.push(child);
        child.parentNode = this;
        return child;
      },
      append(...nodes) {
        for (const n of nodes) this.appendChild(n);
      },
      setAttribute(k, v) {
        this.attributes[k] = String(v);
      },
      removeAttribute(k) {
        delete this.attributes[k];
      },
      addEventListener(type, fn) {
        (this.listeners[type] = this.listeners[type] || []).push(fn);
      },
      removeEventListener(type, fn) {
        const list = this.listeners[type] || [];
        const at = list.indexOf(fn);
        if (at >= 0) list.splice(at, 1);
      },
      remove() {
        const parent = this.parentNode;
        if (!parent) return;
        const at = parent.children.indexOf(this);
        if (at >= 0) parent.children.splice(at, 1);
        this.parentNode = null;
      },
      focus() {
        globalThis.document.activeElement = this;
      },
      getBoundingClientRect() {
        return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
      },
      async fire(type, event) {
        for (const fn of [...(this.listeners[type] || [])]) await fn(event);
      },
    };
    // `className` 和 `classList` 必须看到同一份东西：真实 DOM 里它们是两个视图，
    // 而这两个模块一半用 `className = 'icon-btn more-btn'`、一半用 `classList.add()`。
    // 不同步的话，用 className 写的那个类在 `contains()` 里永远查不到。
    Object.defineProperty(node, 'className', {
      get() {
        return [...node.classList.set].join(' ');
      },
      set(v) {
        node.classList.set = new Set(String(v).split(/\s+/).filter(Boolean));
      },
    });
    return node;
  };

  const body = make('body');
  globalThis.document = {
    body,
    activeElement: null,
    createElement: (tag) => make(tag),
    createElementNS: (_ns, tag) => make(tag),
    addEventListener(type, fn) {
      (body.listeners[type] = body.listeners[type] || []).push(fn);
    },
    removeEventListener(type, fn) {
      // 必须真的摘掉：菜单关掉后还留着 keydown 监听，下一次 Esc 会作用在一个
      // 已经不存在的菜单上（真 DOM 里由 menu.js 的 done 标记兜住，但测试里
      // 要能看出"监听器到底有没有被摘"）。
      body.listeners[type] = (body.listeners[type] || []).filter((f) => f !== fn);
    },
  };
  globalThis.window = {
    innerWidth: 420,
    innerHeight: 900,
    addEventListener() {},
    removeEventListener() {},
  };
  return { make, body };
}

/**
 * 递归取字：菜单项 / 标题都是"几个 span 拼一句话"。
 *
 * 跳过 .pro-tag：那是"这个功能要钱"的**标记**，不是名字的一部分 ——
 * 断言名字时不该被它带偏（真机上它也确实是小一号的角标）。
 */
function textOf(node) {
  if (!node) return '';
  if (node.classList && node.classList.contains('pro-tag')) return '';
  const own = node.textContent || '';
  return own + node.children.map(textOf).join('');
}

const ofClass = (node, cls) => node.children.filter((n) => n.classList.contains(cls));

/** 露在外面的动作图标。「⋮」也带 `icon-btn`（形状一样），但它不是动作，要排掉。 */
const actionIcons = (bar) =>
  bar.children.filter((n) => n.classList.contains('icon-btn') && !n.classList.contains('more-btn'));

/** 点「⋮」→ 菜单挂到 body 上。返回 { menu, done }，done 是整条处理链的 promise。 */
async function openMoreMenu(more, body) {
  const done = more.fire('click', { stopPropagation() {} });
  const menu = body.children.find((n) => n.classList.contains('menu'));
  assert.ok(menu, '「⋮」点下去要把菜单挂到 body 上');
  return { menu, done };
}

const itemLabels = (menu) => ofClass(menu, 'menu-item').map(textOf);

/** 菜单项左边那个图标格子（`.menu-item-i`）；没图标时是 undefined。 */
const iconSlot = (item) => ofClass(item, 'menu-item-i')[0];

const { sessionCard } = await import('../src/shared/session-card.js');
const { t } = await import('../src/shared/i18n.js');
const { GROUP_COLORS, GROUP_HEX } = await import('../src/shared/colors.js');

/**
 * 卡片上的文案从词典里取（界面语言可以换，默认英文）。
 *
 * 断言直接对着 `t()` 写，而不是硬编码某一门语言 —— 硬编码过的中文在
 * 国际化之后会全部变成"看着对不上但不知道该改成什么"。
 * 同时确认这个 key 真的在词典里：`t()` 查不到时原样返回 key，
 * 那样 `L('sess.edit') === 'sess.edit'` 和实际输出相等，断言就成了空转。
 */
const L = (key) => {
  const s = t(key);
  assert.notEqual(s, key, `词典里没有 ${key}`);
  return s;
};

/* ------------------------------------------------------------------ 用例 */

const CONTAINER = { id: 's2', name: '容器 1', mode: 'isolated', open: true, tabCount: 1 };

/** 别的容器 + 当前页是网页 → 5 个动作全在，最挤的情况。 */
function fullCard(over = {}) {
  const calls = [];
  const on = {
    rename: () => calls.push(['rename']),
    copy: (btn) => calls.push(['copy', btn]),
    remove: (btn) => calls.push(['remove', btn]),
    bring: (btn, anchor) => calls.push(['bring', btn, anchor]),
    sites: (anchor) => calls.push(['sites', anchor]),
    activate: () => calls.push(['activate']),
  };
  const card = sessionCard(CONTAINER, {
    currentId: 's1',
    domain: 'site.test',
    tabUrl: 'https://site.test/a',
    on,
    ...over,
  });
  return { card, calls };
}

test('容器卡片：一行只放 3 个图标，第 4 个开始进「⋮」', () => {
  installFakeDom();
  const { card } = fullCard();
  const [hit, bar] = card.children;

  assert.ok(hit.classList.contains('sess-hit'));
  assert.deepEqual(
    actionIcons(bar).map((b) => b.attributes['aria-label']),
    [L('sess.edit'), L('common.delete'), L('snap.copy')],
    '露出来的三个按优先级：编辑、删除、复制'
  );
  assert.equal(bar.children.length, 4, '3 个图标 + 1 个「⋮」，不能多');

  const more = ofClass(bar, 'more-btn')[0];
  assert.ok(more, '有第 4 项就要有「⋮」');
  assert.equal(more.children.length, 1, '「⋮」自己要有图标（三个点）');
  assert.equal(more.children[0].children.length, 3, '是三个 <circle>，不是零长度线段');
});

test('容器卡片：「⋮」里的两项是「打开当前页」和「选择快照站点」', async () => {
  installFakeDom();
  const { card } = fullCard();
  const bar = card.children[1];
  const more = ofClass(bar, 'more-btn')[0];

  const { menu, done } = await openMoreMenu(more, globalThis.document.body);
  // 菜单项写"点了会发生什么"（动作），不写"这块数据是什么"（描述）
  assert.deepEqual(itemLabels(menu), [L('sess.openCurrent'), L('sess.pickSites')]);

  // 每一项左边都有图标：菜单里一行行全是字，扫起来比按钮慢半拍
  for (const item of ofClass(menu, 'menu-item')) {
    const slot = iconSlot(item);
    assert.ok(slot, `${textOf(item)} 左边要有图标格子`);
    assert.ok(item.classList.contains('has-icon'), '带图标的项要走两列布局');
    assert.equal(slot.children.length, 1, '格子里是一个 <svg>');
    assert.ok(slot.children[0].attributes.viewBox, '是 SVG 图标，不是 emoji / 单字');
  }

  // 取消（点外面）→ 什么都不该发生
  menu.parentNode.children.find((n) => n.classList.contains('menu-veil')).fire('click');
  await done;
  assert.equal(globalThis.document.body.children.length, 0, '关掉后遮罩和菜单都要摘干净');
});

test('容器卡片：菜单开着时这张卡描边高亮，关掉就摘掉', async () => {
  installFakeDom();
  const { card } = fullCard();
  const bar = card.children[1];
  const more = ofClass(bar, 'more-btn')[0];

  assert.equal(card.classList.contains('menu-open'), false, '没点之前不能亮着');
  const { menu, done } = await openMoreMenu(more, globalThis.document.body);
  /*
   * 菜单是浮层，底下那一列卡片长得一模一样。菜单里写的是「删除容器」，
   * 用户得先能确认"我在动的是哪一个" —— 所以点开的这一张要描边。
   */
  assert.equal(card.classList.contains('menu-open'), true, '菜单开着时这张卡要高亮');

  await ofClass(menu, 'menu-item')[1].fire('click', { stopPropagation() {} });
  await done;
  /* 用 finally 摘而不是在"选中"那一条路上摘：点外面 / Esc / resize 也要摘，
     少一个出口就是卡片永久亮着，看上去像"这一行被选中了"。 */
  assert.equal(card.classList.contains('menu-open'), false, '菜单关掉后必须摘掉');
});

test('容器卡片：会再弹一层的菜单项带「›」，一次做完的不带', async () => {
  installFakeDom();
  /* limit=0 → 五项全在菜单里，一次看全"哪些还有下一层" */
  const { card } = fullCard({ limit: 0 });
  const more = ofClass(card.children[1], 'more-btn')[0];
  const { menu } = await openMoreMenu(more, globalThis.document.body);

  const items = ofClass(menu, 'menu-item');
  const hasChevron = (item) => ofClass(item, 'menu-item-c').length === 1;

  /*
   * 不标出来的后果：这一层的每一项都写成一个完整动作（「打开当前页」），
   * 点下去却弹第二层 —— 用户第一反应是"我点错了"。
   * 反过来标了却没有下一层，比不标更让人困惑，所以「编辑名字」这些不能有。
   */
  assert.deepEqual(
    items.map((item) => [textOf(item), hasChevron(item)]),
    [
      [L('sess.editName'), false],
      [L('sess.deleteItem'), false],
      [L('sess.copyItem'), false],
      [L('sess.openCurrent'), true],
      [L('sess.pickSites'), true],
    ]
  );

  /* 是 12px 的 SVG 箭头，不是字面的 ">" —— 字体里那个尖括号对不齐基线 */
  for (const item of items.filter(hasChevron)) {
    const [chev] = ofClass(item, 'menu-item-c');
    assert.equal(chev.children.length, 1);
    assert.ok(chev.children[0].attributes.viewBox, '› 要走 icons.js 的 SVG');
    assert.equal(textOf(chev), '', '不能是文字');
  }
});

test('容器卡片：要 PRO 的那一项名字后面带「PRO」角标，免费的项不带', async () => {
  installFakeDom();
  /* limit=0 → 五项全在菜单里，「改颜色」也在一起，一次看全 */
  const { card } = fullCard({ limit: 0 });
  const more = ofClass(card.children[1], 'more-btn')[0];
  const { menu } = await openMoreMenu(more, globalThis.document.body);

  const items = ofClass(menu, 'menu-item');
  const proOf = (item) =>
    item.children
      .find((n) => n.classList.contains('menu-item-t'))
      .children.filter((n) => n.classList.contains('pro-tag'))
      .map((n) => n.textContent);

  assert.deepEqual(
    items.map((item) => proOf(item)),
    [[], [], [], [], ['PRO']],
    '只有「选择快照站点」要钱；「打开当前页」的免费档是"仅打开网址"，所以它不带'
  );
});

test('容器卡片：菜单开着时 Esc 关菜单，且不再往页面传', async () => {
  installFakeDom();
  const { card, calls } = fullCard();
  const bar = card.children[1];
  const more = ofClass(bar, 'more-btn')[0];

  const { menu, done } = await openMoreMenu(more, globalThis.document.body);
  assert.ok(menu);

  // menu.js 把 keydown 挂在 document 的捕获阶段（假 DOM 里记在 body 上）
  const [onKey] = globalThis.document.body.listeners.keydown || [];
  assert.ok(onKey, '开着菜单就必须有人听 Esc');

  let leaked = false;
  const e = {
    key: 'Escape',
    preventDefault() {},
    // 真实 DOM 里这一句会截断传播，页面自己的 Esc 处理（关视图 / 关登录菜单）
    // 就不会跟着跑 —— 少了它，按一次 Esc 会连着退两层
    stopPropagation() {
      leaked = true;
    },
  };
  onKey(e);

  assert.equal(leaked, true, 'Esc 必须被菜单吃掉');
  await done;
  assert.equal(calls.length, 0, 'Esc = 取消，不是"选中第一项"');
  assert.equal(globalThis.document.body.children.length, 0, '菜单和遮罩都要摘干净');
  assert.equal((globalThis.document.body.listeners.keydown || []).length, 0, '监听器要摘掉');
});

test('容器卡片：点「⋮」里的「带入」，回调拿到的是影子按钮，不是「⋮」本身', async () => {
  installFakeDom();
  const { card, calls } = fullCard();
  const bar = card.children[1];
  const more = ofClass(bar, 'more-btn')[0];

  const { menu, done } = await openMoreMenu(more, globalThis.document.body);
  await ofClass(menu, 'menu-item')[0].fire('click', { stopPropagation() {} });
  await done;

  assert.equal(calls.length, 1, '「带入」要被真的调到，且只调一次');
  assert.equal(calls[0][0], 'bring');
  assert.ok(calls[0][1], '回调必须拿到一个按钮当忙碌态载体');
  assert.notEqual(calls[0][1], more, '不能把「⋮」传下去 —— 忙碌态会把它洗成空白');
  // 「带入」点下去还要再问一句（仅打开 / 带状态），那一层菜单靠 anchor 定位。
  // 影子按钮已经脱离文档，`getBoundingClientRect()` 全是 0 —— 拿它当锚点，
  // 菜单会弹到视口左上角，而不是贴着用户点的那颗「⋮」。
  assert.equal(calls[0][2], more, '带入的第二层菜单必须贴着页面上真的「⋮」');
  assert.equal(more.children.length, 1, '「⋮」的图标必须还在');
});

test('容器卡片：「站点」以「⋮」为锚点（菜单从点的地方长出来）', async () => {
  installFakeDom();
  const { card, calls } = fullCard();
  const bar = card.children[1];
  const more = ofClass(bar, 'more-btn')[0];

  const { menu, done } = await openMoreMenu(more, globalThis.document.body);
  await ofClass(menu, 'menu-item')[1].fire('click', { stopPropagation() {} });
  await done;

  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'sites');
  assert.equal(calls[0][1], more, '锚点就是那颗「⋮」，菜单贴着它弹');
});

test('容器卡片：limit=0 时全部进菜单，且「删除」在菜单里是一次点掉（不再两步确认）', async () => {
  installFakeDom();
  // limit 是参数：布局再窄一点（或以后换成一列）时，复制/删除也会进菜单。
  // 这一条把那条分支真的走一遍，否则 `run()` 里那几段就是没人执行的死代码。
  const { card, calls } = fullCard({ limit: 0 });
  const bar = card.children[1];

  assert.equal(actionIcons(bar).length, 0, '一个图标都不露');
  const more = ofClass(bar, 'more-btn')[0];
  assert.ok(more);

  const { menu, done } = await openMoreMenu(more, globalThis.document.body);
  assert.deepEqual(itemLabels(menu), [
    L('sess.editName'),
    L('sess.deleteItem'),
    L('sess.copyItem'),
    L('sess.openCurrent'),
    L('sess.pickSites'),
  ]);

  // 点一次「删除容器」就该执行 —— 图标按钮上的"再点一次"绑在那个按钮实例上，
  // 菜单里点的是另一个节点，照搬那套只会让第一次点击看起来毫无反应。
  await ofClass(menu, 'menu-item')[1].fire('click', { stopPropagation() {} });
  await done;

  assert.equal(calls.length, 1, '一次点击就要真的删');
  assert.equal(calls[0][0], 'remove');
  assert.notEqual(calls[0][1], more, '「删除」用的是 withBusy，给它「⋮」会把图标洗掉');
  assert.equal(more.children.length, 1, '删完「⋮」还得是个「⋮」');
});

test('容器卡片：默认容器删不掉，菜单项也是禁用的', async () => {
  installFakeDom();
  const calls = [];
  const card = sessionCard(
    { id: 's0', name: '容器 0', mode: 'normal', default: true, tabCount: 1 },
    {
      currentId: 's0',
      domain: 'site.test',
      tabUrl: 'https://site.test/a',
      limit: 0,
      on: {
        rename: () => calls.push('rename'),
        copy: (b) => calls.push(['copy', b]),
        remove: (b) => calls.push(['remove', b]),
        bring: (b, a) => calls.push(['bring', b, a]),
        sites: (a) => calls.push(['sites', a]),
      },
    }
  );
  const more = ofClass(card.children[1], 'more-btn')[0];
  const { menu, done } = await openMoreMenu(more, globalThis.document.body);

  const removeItem = ofClass(menu, 'menu-item')[1];
  assert.equal(textOf(removeItem), L('sess.deleteItem'));
  assert.equal(removeItem.disabled, true, '点不动，别让人点了才发现');
  // 禁用的项连监听器都不该挂 —— 挂了就是"点了没反应"
  assert.equal((removeItem.listeners.click || []).length, 0);

  removeItem.fire('click');
  // 点外面关掉菜单，再等整条处理链收尾（禁用项不会自己关菜单）
  ofClass(globalThis.document.body, 'menu-veil')[0].fire('click');
  await done;
  assert.equal(calls.length, 0, '什么都不该发生');
});

/* ------------------------------------------------------------------ 颜色 */

/*
 * 圆点和徽标、标签组用的是**同一个色值**（`shared/colors.js`）。
 * 这三处一旦对不上，用户就没法把"徽标上那个红点"和"列表里那个红点"
 * 认成同一个容器 —— 而这正是颜色存在的理由。
 */
function colorCard(session = CONTAINER, over = {}) {
  const calls = [];
  const card = sessionCard({ ...session, color: session.color || 'red' }, {
    currentId: 's1',
    domain: 'site.test',
    tabUrl: 'https://site.test/a',
    on: {
      rename: () => {},
      copy: () => {},
      remove: () => {},
      setColor: (c) => calls.push(['setColor', c]),
    },
    ...over,
  });
  return { card, calls };
}

const dotOf = (card) => ofClass(card.children[0], 'mode-dot')[0];

test('容器卡片：圆点画的是容器颜色，默认容器画成空心圈', () => {
  installFakeDom();

  const { card } = colorCard({ ...CONTAINER, color: 'red' });
  const dot = dotOf(card);
  assert.equal(dot.style.background, GROUP_HEX.red, '自定义容器：实心，用容器自己的颜色');

  const { card: def } = colorCard({
    id: 'normal',
    name: 'Container 0',
    mode: 'normal',
    default: true,
    color: 'green',
  });
  const ring = dotOf(def);
  assert.equal(ring.style.background, 'transparent', '默认容器没有自己的 cookie 罐子 → 空心');
  assert.match(ring.style.boxShadow, /inset/, '空心的圈也要是容器颜色');
  assert.ok(ring.style.boxShadow.includes(GROUP_HEX.green), '圈的颜色 = 容器颜色');
});

test('容器卡片：「⋮」里有一项是改颜色，左边画的是当前颜色', async () => {
  installFakeDom();
  const { card } = colorCard({ ...CONTAINER, color: 'purple' });
  const more = ofClass(card.children[1], 'more-btn')[0];

  const { menu } = await openMoreMenu(more, globalThis.document.body);
  /*
   * 这一项带 hint（当前色名），所以 `textOf()` 拼出来是「改颜色」+「紫色」，
   * 不能用整体相等去比 —— 按前缀找。
   */
  const item = ofClass(menu, 'menu-item').find((n) => textOf(n).startsWith(L('sess.colorItem')));
  assert.ok(item, '菜单里要有「改颜色」');
  const slot = iconSlot(item);
  assert.ok(slot, '左边要有格子');
  assert.equal(slot.style.background, GROUP_HEX.purple, '格子里画的是当前颜色，不是通用图标');
  assert.equal(slot.children.length, 0, '色块项不该再塞一个 <svg>');
});

test('容器卡片：点「改颜色」弹出 8 个色，选中后回调拿到新色名', async () => {
  installFakeDom();
  const { card, calls } = colorCard({ ...CONTAINER, color: 'red' });
  const more = ofClass(card.children[1], 'more-btn')[0];

  const first = await openMoreMenu(more, globalThis.document.body);
  const item = ofClass(first.menu, 'menu-item').find((n) =>
    textOf(n).startsWith(L('sess.colorItem'))
  );

  /*
   * 点下去只是把第一层菜单关掉；「⋮」的监听器在 `await openMenu` 之后才继续，
   * 所以调色板要到下一个微任务才挂上来 —— 这里必须让一拍再找它。
   */
  await item.fire('click', { stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 0));
  const palette = globalThis.document.body.children.find((n) => n.classList.contains('menu'));
  assert.ok(palette, '要弹出调色板');

  const rows = ofClass(palette, 'menu-item');
  assert.equal(rows.length, GROUP_COLORS.length, '8 个色一个不少');
  for (const row of rows) {
    assert.ok(iconSlot(row).style.background, `${textOf(row)} 左边要有色块`);
  }

  const blue = rows.find((n) => textOf(n) === L('color.blue'));
  assert.ok(blue, '色名走词典（色块单独摆一排时，红绿对色觉障碍的人分不出来）');
  await blue.fire('click', { stopPropagation() {} });
  // run() 里还有一层 await pickColor → on.setColor，让微任务跑完
  await new Promise((r) => setTimeout(r, 0));

  assert.deepEqual(calls, [['setColor', 'blue']]);
});

test('容器卡片：选了当前那个颜色就不发消息（不做无意义的写入）', async () => {
  installFakeDom();
  const { card, calls } = colorCard({ ...CONTAINER, color: 'red' });
  const more = ofClass(card.children[1], 'more-btn')[0];

  const first = await openMoreMenu(more, globalThis.document.body);
  const item = ofClass(first.menu, 'menu-item').find((n) =>
    textOf(n).startsWith(L('sess.colorItem'))
  );
  await item.fire('click', { stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 0));
  const palette = globalThis.document.body.children.find((n) => n.classList.contains('menu'));

  const red = ofClass(palette, 'menu-item').find((n) => textOf(n) === L('color.red'));
  await red.fire('click', { stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 0));

  assert.deepEqual(calls, [], '颜色没变就不该发 SET_SESSION_COLOR');
});
