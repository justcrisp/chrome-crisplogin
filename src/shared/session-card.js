/**
 * Container card, shared by popup and side panel.
 *
 * Why extracted: the card has 5 actions (edit / delete / copy / bring in / sites),
 * and a row fits only 3 icons. Previously both pages each wrote their own DOM, so
 * every change had to be made twice; missing one meant "present in popup, absent in
 * side panel".
 *
 * Layout rules:
 *   - at most **3** icon buttons per row; extra actions go into the "⋮" menu on the
 *     right;
 *   - order is priority: edit, delete, copy, bring in, sites. The first three are
 *     always visible;
 *   - fewer than 4 actions means no "⋮": a "more" menu holding one item is more
 *     annoying than just showing that item.
 *
 * Items in "⋮" are written as actions, not as descriptions of the data:
 * `Open current page` / `Choose remembered site`, not `Bring in the current page` /
 * `Open sites in this container`. The menu asks "what happens when I click". Each
 * item has an icon from the same source as the buttons outside, so the list can be
 * scanned without reading every word.
 *
 * This module only draws DOM and maps clicks to callbacks; the pages inject the
 * actual actions. Renaming is two different editors in the two pages (an inline form
 * in the popup, an overlay in the side panel), and merging them would only hide the
 * difference in branches.
 */
import { actionButton, icon } from './icons.js';
import { openMenu } from './menu.js';
import { t, tCount } from './i18n.js';
import { GROUP_COLORS, GROUP_HEX, colorHex, colorName } from './colors.js';

/** 一行最多露几个图标。第 4 个开始进「⋮」。 */
export const CARD_ACTION_LIMIT = 3;

/**
 * 优先级顺序。改这个数组就是改"哪三个露在外面"。
 *
 * 编辑、删除在最前是刻意的：这两个是"改这张卡"的动作，用得最频繁；
 * 带入排在后面，是因为它只对"别的容器 + 当前页是网页"有意义，
 * 条件不满足时根本不存在，露在外面会时有时无。
 */
export const CARD_ACTION_PRIORITY = ['edit', 'remove', 'copy', 'bring', 'sites', 'color'];

/**
 * 把"有哪些动作"切成"露出来的"和"收进 ⋮ 的"。
 *
 * 抽成纯函数是为了能直接单测：这段逻辑写错的两种方式（顺序错、切多了）
 * 在界面上都只是"少了一个按钮"，肉眼很难发现。
 *
 * @param {object} opts
 * @param {boolean} [opts.canBring] 当前页是不是能带进来（别的容器 + http(s) 页面）
 * @param {boolean} [opts.hasSites] 有没有"站点列表"这个入口
 * @param {boolean} [opts.canColor] 能不能改颜色（页面注入了 setColor 才有）
 * @param {number}  [opts.limit]
 * @returns {{shown: string[], overflow: string[]}}
 */
export function planCardActions({
  canBring = false,
  hasSites = true,
  canColor = false,
  limit = CARD_ACTION_LIMIT,
} = {}) {
  const available = {
    edit: true,
    remove: true,
    copy: true,
    bring: !!canBring,
    sites: !!hasSites,
    color: !!canColor,
  };
  const keys = CARD_ACTION_PRIORITY.filter((key) => available[key]);
  const n = Math.max(0, Math.trunc(limit) || 0);
  return { shown: keys.slice(0, n), overflow: keys.slice(n) };
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * 名字前面那颗圆点：**颜色 = 容器颜色**，实心 / 空心 = 自定义 / 默认。
 *
 * 两个信息挤在一个点上，是因为列表里就这么点地方：颜色回答"这是哪个容器"
 * （和扩展徽标、标签组是同一个色），实心空心回答"它用不用真实 cookie"。
 * 默认容器画成空心圈 —— 它没有自己的 cookie 罐子，这个"空"本身就是那个意思。
 *
 * 颜色走 inline style 而不是 class：8 个色 × 深浅两套主题 × 三个页面，
 * 写进 CSS 就是 48 条规则，而且和 `shared/colors.js` 里的色值成了两份真源。
 */
function modeDot(s) {
  const dot = el('span', `mode-dot${s.mode === 'isolated' ? ' isolated' : ''}`);
  const hex = colorHex(s.color);
  if (s.mode === 'isolated') {
    dot.style.background = hex;
  } else {
    dot.style.background = 'transparent';
    dot.style.boxShadow = `inset 0 0 0 1.5px ${hex}`;
  }
  return dot;
}

/**
 * 选颜色：弹一层小菜单，8 个色各一行（色块 + 名字）。
 *
 * 名字不能省。色块单独摆一排看着更"干净"，但红绿两色对色觉障碍的人是同一个
 * 亮度，而且读屏软件没法念一个背景色 —— 这个名字同时也是它的可访问名。
 *
 * 返回**新的**色名：点了外面 / 按 Esc / 选了原来那个，一律返回 null ——
 * 调用方只需要问"要不要发一条改色的消息"，不用自己再比一次。
 * 当前那个不禁用：禁用的灰行读起来像"这个色坏了"，而这里只是"你已经在用"。
 */
export function pickColor(anchor, current) {
  return openMenu(anchor, {
    ariaLabel: t('sess.colorItem'),
    items: GROUP_COLORS.map((name) => ({
      value: name,
      label: t(`color.${name}`),
      swatch: GROUP_HEX[name],
    })),
  }).then((picked) => (picked === current ? null : picked));
}

/**
 * 画一张容器卡片。
 *
 * @param {object} s             sessionView() 出来的那一份
 * @param {object} opts
 * @param {string} opts.currentId 当前容器的 id
 * @param {string} [opts.domain]  当前标签页的域（空 = 这一页不是网页）
 * @param {string} [opts.tabUrl]  当前标签页的地址
 * @param {number} [opts.limit]   一行露几个图标（默认 3；测试用它把动作全赶进菜单）
 * @param {object} opts.on       动作回调，缺哪个就不画哪个
 * @param {Function} [opts.on.activate] (hit)    切到 / 打开这个容器
 * @param {Function} [opts.on.rename]   ()       编辑名字
 * @param {Function} [opts.on.copy]     (btn)
 * @param {Function} [opts.on.remove]   (btn)
 * @param {Function} [opts.on.bring]    (btn, anchor) 把当前页带进来；菜单路径下 anchor 才是「⋮」
 * @param {Function} [opts.on.sites]    (anchor) 打开"这个容器里的站点"列表
 */
export function sessionCard(s, opts = {}) {
  const { currentId = '', domain = '', tabUrl = '', on = {} } = opts;
  const isCurrent = s.id === currentId;
  const card = el('article', `sess-card${isCurrent ? ' active' : ''}`);

  /* ---- 标题整行就是点击区 ---- */
  const hit = document.createElement(isCurrent ? 'div' : 'button');
  hit.className = `sess-hit${isCurrent ? ' is-current' : ''}`;
  if (!isCurrent) {
    hit.type = 'button';
    hit.title =
      s.mode === 'isolated' && !s.open
        ? t('sess.openIsolated', { name: s.name })
        : t('sess.switchTo', { name: s.name });
    if (on.activate) hit.addEventListener('click', () => on.activate(hit));
  }

  const body = el('span', 'sess-body');
  const title = el('span', 'sess-title');
  const name = el('span', 'sess-name', s.name);
  name.title = s.name;
  title.appendChild(name);
  if (isCurrent) title.appendChild(el('span', 'tag tag-on', t('sess.badgeCurrent')));
  body.append(title, el('span', 'sess-meta', sessionMeta(s)));

  hit.append(modeDot(s), body);

  /* ---- 动作 ---- */
  const canBring = !!on.bring && !isCurrent && !!domain && /^https?:/i.test(tabUrl);
  const { shown, overflow } = planCardActions({
    canBring,
    hasSites: !!on.sites,
    canColor: !!on.setColor,
    // 两个页面都按默认值走；留这个口子是为了让「全都收进菜单」这条分支
    // 能被真的点到 —— 否则 `run()` 那几条只有 limit 变小才走得到。
    limit: opts.limit,
  });

  const spec = {
    edit: () => ({
      button: () =>
        actionButton({
          icon: 'rename',
          // 图标仍是铅笔：这里做的还是"改名"这一件事，只是按钮叫「编辑」——
          // 提示和菜单里都写着"重命名容器"，不会让人以为能改别的东西。
          label: t('sess.edit'),
          hint: t('sess.renameTitle'),
          onClick: () => on.rename(),
        }),
      run: () => on.rename(),
      icon: 'rename',
      label: t('sess.editName'),
    }),
    remove: () => ({
      button: () =>
        actionButton({
          icon: 'trash',
          label: t('common.delete'),
          hint: s.default ? t('sess.cantDelete') : t('sess.deleteHint'),
          onClick: (e) => on.remove(e.currentTarget),
          danger: true,
          disabled: !!s.default,
          armed: true,
        }),
      /**
       * 从菜单里删：直接执行，不再走图标按钮那套"再点一次"。
       *
       * 那个二次确认是绑在**按钮实例**上的状态（`armedNow` + 3 秒计时器），
       * 而菜单里点的是另一个节点 —— 第一次点只会把它置成待确认态，
       * 然后那个节点就被丢掉了，界面上等于"点了没反应"。
       * 何况"展开菜单 → 挑『删除容器』"本身已经是两步了。
       */
      run: (btn) => on.remove(btn),
      // 默认容器删不掉：菜单项也禁用，别让人点了才发现
      disabled: !!s.default,
      icon: 'trash',
      label: t('sess.deleteItem'),
    }),
    copy: () => ({
      button: () =>
        actionButton({
          icon: 'copy',
          label: t('snap.copy'),
          hint: t('sess.copyHint'),
          onClick: (e) => on.copy(e.currentTarget),
        }),
      run: (btn) => on.copy(btn),
      icon: 'copy',
      label: t('sess.copyItem'),
    }),
    bring: () => ({
      button: () =>
        actionButton({
          icon: 'open',
          label: t('sess.bring'),
          hint: t('sess.bringHint'),
          onClick: (e) => on.bring(e.currentTarget, e.currentTarget),
        }),
      /**
       * 菜单路径要**两个**参数，和别的动作不一样：
       *   - `btn`  忙碌态载体（影子按钮，别把「⋮」交出去）；
       *   - `anchor` 菜单的锚点，必须是**页面上真存在**的那个「⋮」。
       *
       * 为什么不能只给一个：带入点下去还要再问一句（仅打开网址 / 带上当前状态），
       * 那个小菜单靠 `anchor.getBoundingClientRect()` 定位。影子按钮已经脱离
       * 文档，量出来全是 0 —— 菜单会弹到视口左上角，而不是贴着「⋮」。
       */
      run: (btn, anchor) => on.bring(btn, anchor),
      icon: 'open',
      label: t('sess.openCurrent'),
      // 点下去还要问一句「仅打开网址 / 带上当前状态」
      submenu: true,
    }),
    // 「站点」只进菜单：它展开的是一个列表，不是一个动作，放成图标没人猜得到。
    // 文案写「选择快照站点」而不是「打开这个容器里的站点」—— 菜单项是**动词**
    // （点了会发生什么），不是对这块数据的描述；点完确实要在这一页上做选择。
    sites: () => ({
      button: () => null,
      icon: 'bookmark',
      label: t('sess.pickSites'),
      submenu: true,
      // 这一项点进去才要 PRO（列表本身照常显示）
      pro: true,
    }),
    /*
     * 改颜色：只进菜单，而且左边那一列直接画成**当前颜色**的色块。
     *
     * 色块比图标有用得多 —— 它同时回答了"这个动作是干什么的"和"现在是哪个颜色"，
     * 而这两件事本来是用户点进来才想知道的。下面那行小字写颜色名，
     * 是给"看颜色分不清"（色觉障碍 / 屏幕反光）的人留的一条路。
     */
    color: () => ({
      button: () => null,
      swatch: colorHex(s.color),
      hint: t(`color.${colorName(s.color)}`),
      label: t('sess.colorItem'),
      submenu: true,
      run: async (btn, anchor) => {
        const picked = await pickColor(anchor, s.color);
        if (picked) await on.setColor(picked);
      },
    }),
  };

  const bar = el('div', 'sess-actions');
  for (const key of shown) {
    const node = spec[key]().button();
    if (node) bar.appendChild(node);
  }

  if (overflow.length) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'icon-btn more-btn';
    more.title = t('sess.moreCount', { n: overflow.length });
    more.setAttribute('aria-label', t('sess.more'));
    more.setAttribute('aria-haspopup', 'menu');
    more.appendChild(icon('more'));
    more.addEventListener('click', async (e) => {
      // 同一次点击不能再冒到卡片上（卡片标题是"切过去"），否则点「更多」等于切换容器
      e.stopPropagation();
      /*
       * 菜单开着的时候给这张卡挂一个 `menu-open`：卡片描边高亮。
       *
       * 为什么需要：菜单是浮层，底下那一列卡片长得一模一样。菜单里写的是
       * 「删除容器」「打开当前页」，用户得先能确认"我在动的是哪一个"。
       * 靠 `ariaLabel` 把容器名写进菜单是给读屏的，视觉上还是没线索。
       *
       * 用 try/finally 而不是在 close 回调里摘：`openMenu` 的 Promise 在任何
       * 一条关闭路径（点外面 / Esc / 选中 / 窗口 resize）上都会 resolve，
       * 而抛异常的那条路也走 finally —— 少一个出口就是卡片永久亮着。
       */
      card.classList.add('menu-open');
      let value;
      try {
        value = await openMenu(more, {
          ariaLabel: t('sess.moreFor', { name: s.name }),
          items: overflow.map((key) => {
            const item = spec[key]();
            // 图标和外面那排按钮用同一份（同一个动作换个位置，形状不该跟着变），
            // 菜单里没有图标，一行行全是字，扫起来比按钮慢半拍。
            // `swatch` 和 `icon` 是同一列的二选一，改颜色那一项用的是色块。
            return {
              value: key,
              label: item.label,
              icon: item.icon,
              swatch: item.swatch,
              hint: item.hint,
              disabled: !!item.disabled,
              submenu: !!item.submenu,
              pro: !!item.pro,
            };
          }),
        });
      } finally {
        card.classList.remove('menu-open');
      }
      if (!value) return;
      if (value === 'sites') return on.sites(more);
      const target = spec[value] && spec[value]();
      if (!target || !target.run) return;
      // 第一个参数是**影子按钮**，它只负责忙碌态。
      //
      // 默认 limit=3 时菜单里只有「带入」和「站点」，「带入」走的是 `iconBusy()`
      // （只加类名，不禁用形状），所以把「⋮」传下去暂时看不出问题。
      // 但 `limit` 是个参数，一旦调小，「复制」「删除」也会进菜单 —— 那两个用的是
      // `withBusy()`，它会把 `textContent` 换成"复制中"，结束时再写回原来的空字符串，
      // 于是「⋮」的 <svg> 就再也回不来了，按钮变成一个空白方块。
      //
      // 第二个参数是真正的「⋮」：带入还要再弹一层菜单，那一层要靠它定位。
      // 这条路径由 `test/card-dom.test.mjs` 的 limit=0 那条用例守着。
      target.run(document.createElement('button'), more);
    });
    bar.appendChild(more);
  }

  card.append(hit, bar);
  return card;
}

/**
 * 容器卡片的元信息：模式 / 窗口 / 标签页数 / 出口。
 *
 * 副标题里写「默认容器」而不是「容器」：它和自定义容器的差别是"用真实 cookie"，
 * 不是"高级/普通"的档次差别 —— 标题行已经写着名字了，这里只是说清它是哪一种。
 */
export function sessionMeta(s) {
  const bits = [s.mode === 'isolated' ? t('sess.new') : t('sess.modeDefault')];
  if (s.mode === 'isolated') {
    if (s.windowId) bits.push(t('sess.windowOwn'));
    else if (s.open) bits.push(t('sess.windowCurrent'));
    else bits.push(t('sess.windowClosed'));
  }
  if (s.tabCount) bits.push(tCount('sess.tabCount', s.tabCount));
  // 出口写进元信息：容器之间最要紧的差别之一，藏进详情里等于没有
  if (s.proxy) bits.push(s.proxy.address);
  return bits.join(' · ');
}

/**
 * 「复制容器」之后的提示。
 *
 * 快照现在是跟着一起复制的，所以这句话得说清带过去了几条 —— 只说
 * 「已复制为「容器 3」」的话，用户打开副本看到"一条快照都没有"会以为复制失败了。
 * 没带过来的（快照库锁着）也要照实说，不能吞掉。
 *
 * 放在这里而不是两个页面各写一份：同一句话写两遍，改一处就漂一处。
 */
export function copyResultText(r) {
  const name = r.name;
  const copied = Number(r.snapshots) || 0;
  const failed = Number(r.snapshotsFailed) || 0;
  const why = r.snapshotsLocked ? t('sess.copyLocked') : '';
  if (failed) return t('sess.copyPartial', { name, n: failed, why });
  if (copied) return t('sess.copyWith', { name, n: copied });
  return t('sess.copyPlain', { name });
}
