/**
 * Container colours, shared by the background and the pages.
 *
 * Why a separate file: the same set of colours feeds three places and must be
 * identical, otherwise "the same container" does not look like the same container in
 * different places:
 *   1. `chrome.tabGroups.update` tab group colour (only accepts the 8 names below);
 *   2. `chrome.action.setBadgeBackgroundColor` badge background (wants a colour
 *      value);
 *   3. the dot on the container card (in the page, wants a colour value).
 *
 * So **names** go to tab groups and **colour values** go to the badge and the dot,
 * both from the same table. Writing two separate sets would make the tab group
 * Chrome's blue and the badge a hand-tuned blue: two colours side by side.
 */

/**
 * Colour names accepted by tab groups. Only these work. Anything else makes Chrome
 * throw.
 *
 * Grey is deliberately unused: it reads as "no colour", and every container here
 * should have a colour. The order is the order in which new containers pick colours
 * (see `nextColor`).
 */
export const GROUP_COLORS = [
  'blue',
  'red',
  'yellow',
  'green',
  'pink',
  'purple',
  'cyan',
  'orange',
];

/**
 * 色名 → Chrome 标签组实际用的色值（Material 色板，亮色主题）。
 *
 * 徽标要和标签组"看起来是同一个色"，就不能自己另配一套色。
 */
export const GROUP_HEX = {
  blue: '#1A73E8',
  red: '#D93025',
  yellow: '#F9AB00',
  green: '#1E8E3E',
  pink: '#D01884',
  purple: '#A142F4',
  cyan: '#007B83',
  orange: '#FA903E',
};

/** 这个色名 Chrome 认不认（用户改色 / 存量数据都要过一道）。 */
export function isGroupColor(color) {
  return GROUP_COLORS.indexOf(String(color || '')) !== -1;
}

/** 色名 → 色值；认不出来时退回蓝色（和 `chrome.tabGroups` 的默认值一致）。 */
export function colorHex(name) {
  return GROUP_HEX[name] || GROUP_HEX.blue;
}

/**
 * 归一成一个**一定合法**的色名。
 *
 * 存量数据里可能有空值、或者别的扩展写进去的怪值；界面要拿它拼
 * `color.blue` 这种词典 key，不归一就会拼出一个查不到的 key，
 * 界面上直接显示 `color.undefined`。
 */
export function colorName(name) {
  return isGroupColor(name) ? String(name) : 'blue';
}

/**
 * 徽标上的字用白还是黑：按底色的亮度挑。
 *
 * 黄 / 橙太亮，白字压不住（对比度只有 2.2:1，徽标又小又糊），得用深色。
 * 权重用 sRGB 的近似相对亮度就够 —— 这里只分两档，不需要精确的 WCAG 计算。
 */
export function badgeInk(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(String(hex || ''));
  if (!m) return '#FFFFFF';
  const n = parseInt(m[1], 16);
  const lum = 0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255);
  return lum > 150 ? '#202124' : '#FFFFFF';
}

/**
 * 新容器分哪个颜色：8 个色里挑**当前用得最少**的（同票按 GROUP_COLORS 顺序）。
 *
 * 以前是按 id 哈希：8 个色，两个容器撞色 12%、四个就过半 —— 而颜色在这里
 * 不是装饰，是"一眼看出这是哪个容器"的线索。改成最少用之后，8 个以内保证不重复。
 *
 * 只看**已经存在的容器**，不看标签组：颜色是容器的属性，标签组只是它的一个出口。
 */
export function nextColor(used) {
  const count = new Map(GROUP_COLORS.map((c) => [c, 0]));
  for (const c of used || []) {
    if (count.has(c)) count.set(c, count.get(c) + 1);
  }
  let best = GROUP_COLORS[0];
  let min = Infinity;
  for (const c of GROUP_COLORS) {
    if (count.get(c) < min) {
      min = count.get(c);
      best = c;
    }
  }
  return best;
}

/**
 * 给容器一个稳定的标签组颜色。
 *
 * **只给存量数据兜底**（老库里没有 color 字段）：新容器走 `nextColor`，
 * 用户改色走 `setSessionColor`。哈希的好处是同一条数据每次都算出同一个色，
 * 不会因为读的顺序变了就换色。
 */
export function groupColor(seed) {
  const s = String(seed || '');
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360;
  return GROUP_COLORS[h % GROUP_COLORS.length];
}
