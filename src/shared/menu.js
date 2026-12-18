/**
 * Small menu anchored next to a button, shared by popup and side panel.
 *
 * Why not `confirm()` / `prompt()`: the popup is a separate window, and a native
 * dialog makes it lose focus and close, so the callback never comes back (the
 * `editor` overlay is drawn by hand for the same reason).
 * Why not `<select>`: options need to be full sentences (which container, with or
 * without state) and individually disabled; a native select draws one line of text
 * and cannot say that.
 *
 * Usage:
 *   const value = await openMenu(btn, {
 *     items: [
 *       // icon uses a name from icons.js and is drawn left of the label (omitting it leaves no gap)
 *       { value: 'open', label: 'Open current page', icon: 'open' },
 *       // A label can be split into segments: variables (site name / account name) get their own muted colour
 *       { value: 'site', label: ['Open ', { text: 'site.test', muted: true }, ' with ', { text: 'Work account', muted: true }] },
 *       { value: 'cancel', label: 'Cancel' },
 *     ],
 *   });
 *   // Clicking outside, pressing Esc or choosing "Cancel" returns null. Disabled items cannot be clicked or focused.
 *
 * Optional decorations, none on by default:
 *   - `icon`: a 14px line icon on the left of the item (see icons.js);
 *   - `swatch`: a colour block on the left (colour value string). It shares the
 *     same column as `icon`, so use one or the other. Use it when changing a colour:
 *     the shape in that column is the colour itself, and an icon next to it is noise;
 *   - `title`: a small heading drawn at the top;
 *   - `hint`: a small line under the item label;
 *   - `submenu`: draws a "›" on the right, meaning there is another layer. **Only
 *     add it when the item really opens another menu**; marking one with no next
 *     layer is more confusing than leaving it unmarked.
 * When the label says it clearly, a title just repeats the same sentence, and a hint
 * splits one glanceable line into two. Screen readers get their name from
 * `ariaLabel`; there is no need to draw a heading for that.
 *
 * While the menu is open, Esc **only closes the menu**: the key does not reach the
 * page, otherwise the snapshot view or login menu behind it would close too (one
 * key press, two layers gone).
 *
 * Two "where is it" cues work together:
 *   - the overlay dims the UI behind it slightly (not black, not modal), which makes
 *     the menu stand out;
 *   - a small tail on the menu edge points at the button that opened it. The menu
 *     may flip above the anchor, and the tail follows.
 */
import { icon, proTag } from './icons.js';

/** 当前有几个菜单开着 —— 页面自己的 Esc 处理要据此让路。 */
let openMenus = 0;

export const isMenuOpen = () => openMenus > 0;

/** 距视口边缘的最小距离 */
const PAD = 8;
/** 与锚点之间的缝 */
const GAP = 6;
/** 量不出宽度时的兜底：真实宽度在 CSS 里写死是 232px */
const FALLBACK_W = 232;
/** 尾巴那颗方块的边长（转 45° 后露出一半）。和 .menu-tail 里的 width 一致 */
const TAIL = 10;

export function openMenu(anchor, { title = '', ariaLabel = '', items = [] } = {}) {
  return new Promise((resolve) => {
    const veil = document.createElement('div');
    veil.className = 'menu-veil';

    const menu = document.createElement('div');
    menu.className = 'menu';
    menu.setAttribute('role', 'menu');
    // 尾巴是菜单的一部分，但它得画在菜单盒子外面 —— `.menu` 有 overflow: auto
    // （max-height 之外要能滚），伪元素会被裁掉，所以是独立的一个兄弟节点。
    const tail = document.createElement('i');
    tail.className = 'menu-tail';
    tail.setAttribute('aria-hidden', 'true');
    const name = ariaLabel || title;
    if (name) menu.setAttribute('aria-label', name);
    if (title) {
      const hd = document.createElement('div');
      hd.className = 'menu-hd';
      hd.textContent = title;
      menu.appendChild(hd);
    }

    let done = false;
    const close = (value) => {
      if (done) return;
      done = true;
      openMenus = Math.max(0, openMenus - 1);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onResize);
      veil.remove();
      tail.remove();
      menu.remove();
      resolve(value === undefined ? null : value);
    };

    const focusable = [];
    for (const item of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'menu-item';
      btn.setAttribute('role', 'menuitem');
      btn.disabled = !!item.disabled;

      // 图标是可选的第一列：给了才占位，没给就整行从左边起（见 .menu-item.has-icon）。
      // 14px 的图标比 12.5px 的字略高，对齐交给 CSS 的 align-items: center。
      if (item.icon) {
        btn.classList.add('has-icon');
        const slot = document.createElement('span');
        slot.className = 'menu-item-i';
        slot.appendChild(icon(item.icon));
        btn.appendChild(slot);
      } else if (item.swatch) {
        /*
         * 色块和图标抢同一列：改颜色时，"这一项是什么颜色"本身就是那一列的图形，
         * 再配一个通用图标反而是噪音。所以是二选一，不是叠加。
         */
        btn.classList.add('has-icon');
        const slot = document.createElement('span');
        slot.className = 'menu-item-i menu-item-sw';
        slot.style.background = item.swatch;
        btn.appendChild(slot);
      }

      const label = document.createElement('span');
      label.className = 'menu-item-t';
      /*
       * 文案单独包一层：这样"截断"只作用在文字上，不会把后面的 PRO 标记
       * 一起吃掉。以前两者在同一个 block 里，长名字（英文的
       * 「Choose snapshot sites」就是一例）一截就把标记截没了 ——
       * 那一项恰好是要钱的那一项，等于在最该说明的地方什么都没说。
       */
      const labelText = document.createElement('span');
      labelText.className = 'menu-item-x';
      renderLabel(labelText, item.label);
      label.appendChild(labelText);
      /*
       * 付费功能的 PRO 标注。
       *
       * 塞在文案**里面**（而不是另起一列）：菜单项本来就窄，多一列要把
       * 四套 grid 模板（有没有图标 × 有没有 ›）各再分一遍。
       *
       * 用 icons.js 的 `proTag()` 而不是自己拼两个字：它带着那把锁，
       * 露不露由 `<html data-plan>` 决定 —— 和开关行里那枚必须是同一个东西。
       */
      if (item.pro) label.appendChild(proTag());
      btn.appendChild(label);
      if (item.hint) {
        const hint = document.createElement('span');
        hint.className = 'menu-item-s';
        hint.textContent = item.hint;
        btn.appendChild(hint);
      }
      /*
       * 「还有一层」的标记。
       *
       * 为什么必须有：这一层的每一项都是一个**完整动作**的写法（「打开当前页」），
       * 点下去却弹第二层菜单 —— 不标出来，用户点之前会以为立刻执行，
       * 弹出第二层时第一反应是"我点错了"。
       * 放右端而不是跟在文字后面：文字是单行省略的，跟在后面会被一起截掉。
       */
      if (item.submenu) {
        btn.classList.add('has-sub');
        const chev = document.createElement('span');
        chev.className = 'menu-item-c';
        chev.appendChild(icon('chevron', 12));
        btn.appendChild(chev);
      }
      // 提示里放整句（名字长的时候界面上是截断的，悬停才看得到全的）。
      // 必须走 plainText：文案可能是分段的，直接拼 item.label 会得到 [object Object]。
      const text = plainText(item.label);
      btn.title = item.hint ? `${text} · ${item.hint}` : text;

      if (!item.disabled) {
        // stopPropagation：否则同一次点击会冒到 veil 上，菜单当场被关掉，
        // 选中的值也被后面那个 close(null) 顶掉（"点了没反应"的经典成因）。
        btn.addEventListener('click', (e) => {
          if (e && e.stopPropagation) e.stopPropagation();
          close(item.value);
        });
        focusable.push(btn);
      }
      menu.appendChild(btn);
    }

    function onKey(e) {
      if (e.key === 'Escape' || e.key === 'Esc') {
        e.preventDefault();
        // 只关菜单这一层：`stopPropagation` 挡住页面自己的 Esc（关快照视图 /
        // 关登录菜单）。少了这一句，用户按一下 Esc 会连着退两层 ——
        // 而且先关掉的是他根本没在看的那个东西。
        if (e.stopPropagation) e.stopPropagation();
        close(null);
        return;
      }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      if (!focusable.length) return;
      e.preventDefault();
      const at = focusable.indexOf(document.activeElement);
      const step = e.key === 'ArrowDown' ? 1 : -1;
      const next = (at + step + focusable.length) % focusable.length;
      focusable[next].focus();
    }

    function onResize() {
      close(null);
    }

    veil.addEventListener('click', () => close(null));
    document.body.append(veil, tail, menu);
    openMenus += 1;
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onResize);

    place(menu, tail, anchor);
    if (focusable.length) focusable[0].focus();
  });
}

/**
 * 一行文案，可以是一整句，也可以拆成几段。
 *
 * 拆段是为了给句子里的变量（容器名）单独一档颜色：`在 容器 1 仅打开网址`
 * 里那个名字要比正文浅一点，读的时候才一眼分得清"哪个是名字、哪个是动作"。
 * 传字符串就整行同色 —— 大多数菜单用不着拆。
 *
 * 段与段之间的空格写在文案里（`'在 '`、`' 仅打开网址'`），不用 CSS 的 gap：
 * gap 会在段首尾吃掉空格，`textContent` 和提示框里就拼不出人能读的那句话了。
 */
const plainText = (label) =>
  (Array.isArray(label) ? label : [label])
    .map((p) => (p !== null && typeof p === 'object' ? String(p.text ?? '') : String(p ?? '')))
    .join('');

function renderLabel(host, label) {
  for (const part of Array.isArray(label) ? label : [label]) {
    const seg = document.createElement('span');
    const isSeg = part !== null && typeof part === 'object';
    if (isSeg && part.muted) seg.className = 'menu-item-n';
    seg.textContent = String(isSeg ? part.text ?? '' : part ?? '');
    host.appendChild(seg);
  }
}

/**
 * 贴着锚点右下角放，顺便把尾巴摆到锚点正下方（正上方）。
 *
 * 容器卡的操作按钮都在行尾，右对齐才像"从这个按钮长出来的"；
 * 下面放不开就翻到上面 —— 容器列表在 popup 里常常贴着窗口底部。
 *
 * 尾巴的横坐标跟的是**锚点中心**，不是菜单中心：菜单为了不越界会被夹回视口内，
 * 那时候菜单中心早就跑偏了，只有锚点中心还说明得了"这是从哪儿弹出来的"。
 * 夹在 [14, w-14] 之间，是因为菜单有圆角，尾巴压到圆角上会露出一个缺口。
 */
function place(menu, tail, anchor) {
  const r = (anchor && anchor.getBoundingClientRect && anchor.getBoundingClientRect()) || {
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
    width: 0,
    height: 0,
  };
  const w = menu.offsetWidth || FALLBACK_W;
  const h = menu.offsetHeight || 0;
  const vw = window.innerWidth || 0;
  const vh = window.innerHeight || 0;

  let left = r.right - w;
  left = Math.max(PAD, Math.min(left, vw - w - PAD));

  let top = r.bottom + GAP;
  let below = true;
  if (h && top + h > vh - PAD) {
    const above = r.top - h - GAP;
    // 上面也放不开时贴着底边铺，至少别让第一项跑到视口外面
    if (above >= PAD) {
      top = above;
      below = false;
    } else {
      top = Math.max(PAD, vh - h - PAD);
    }
  }

  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
  menu.classList.add('is-in');

  // 锚点中心落在菜单宽度里的位置（锚点可能比菜单窄得多，也可能更宽）
  const half = r.width / 2 || 7;
  const cx = Math.min(Math.max(r.left + half - left, 14), w - 14);
  tail.style.left = `${Math.round(left + cx - TAIL / 2)}px`;
  // 方块转 45° 后，它的中心落在菜单的那条边上：朝上时中心 = 上边缘，
  // 朝下时中心 = 下边缘。露出来的只有一半，另一半被菜单自己盖住。
  tail.style.top = `${Math.round(below ? top - TAIL / 2 : top + h - TAIL / 2)}px`;
  // 用 add/remove 而不是 toggle：假 DOM（测试里的最小实现）没有 toggle
  if (below) tail.classList.remove('is-down');
  else tail.classList.add('is-down');
  tail.classList.add('is-in');
}
