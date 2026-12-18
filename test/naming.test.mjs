/**
 * 徽标文字与容器颜色 —— 纯函数，不碰 DOM、不碰 chrome。
 *
 * 这两块都是"写错了界面上不报错、只是看着不对"的类型：
 *   · 徽标取错字符 → 切了容器一个字都不变（用户根本不知道自己在哪个容器里）；
 *   · 颜色撞了     → 两个容器在徽标和标签组上长得一模一样。
 * 所以逐条钉住，而不是靠截图看一眼。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { badgeText } from '../src/background/naming.js';
import {
  GROUP_COLORS,
  GROUP_HEX,
  badgeInk,
  colorHex,
  colorName,
  isGroupColor,
  nextColor,
} from '../src/shared/colors.js';

test('徽标：首字 + 末尾编号（不是前三个字符）', () => {
  /*
   * 这条是整件事的起因：`Container 0 / 1 / 2` 取前 3 个字符全是 `CON`，
   * 用户切了容器，徽标一点变化都没有。
   */
  assert.equal(badgeText('Container 0'), 'C0');
  assert.equal(badgeText('Container 1'), 'C1');
  assert.equal(badgeText('Container 2'), 'C2');
  assert.notEqual(badgeText('Container 0'), badgeText('Container 1'));

  /* 没有编号的名字就只有一个字 */
  assert.equal(badgeText('Work'), 'W');
  assert.equal(badgeText('Personal'), 'P');
  assert.equal(badgeText('东京 · JP'), '东');

  /* 空格 / 大小写都归一 */
  assert.equal(badgeText('  work  '), 'W');
  assert.equal(badgeText('alice'), 'A');
});

test('徽标：编号最多占到第 3 个字，再长就截断', () => {
  assert.equal(badgeText('Container 12'), 'C12');
  assert.equal(badgeText('Container 123'), 'C12', '整串不超过 3 个字');
  /* 纯数字名没有"编号"可言，按普通名字取首字 */
  assert.equal(badgeText('2024'), '2');
});

test('徽标：非拉丁文字取整个字素簇，不切半个字', () => {
  /* 中文 / 日文：一个字就是一个字素 */
  assert.equal(badgeText('容器0'), '容0');
  assert.equal(badgeText('コンテナ 3'), 'コ3');

  /* 组合符号：é 是 e + U+0301 两个码点、一个字形。
     `Array.from()` 会切出 'E'，Segmenter 才是 'É'。 */
  assert.equal(badgeText('éclair'), 'É');

  /* emoji 家族是 5 个码点、一个字形；按码点截会留下半个表情 */
  const family = '👨‍👩‍👧 Family';
  assert.equal(badgeText(family), '👨‍👩‍👧', '整个表情要完整保留');

  /* 阿拉伯语 / 希伯来语没有大小写，原样返回 */
  assert.equal(badgeText('عمل'), 'ع');
});

test('徽标：空名字给空串（不要一个孤零零的占位符）', () => {
  assert.equal(badgeText(''), '');
  assert.equal(badgeText('   '), '');
  assert.equal(badgeText(null), '');
  assert.equal(badgeText(undefined), '');
});

test('颜色：新容器拿"用得最少"的那个，8 个以内不重复', () => {
  const used = [];
  for (let i = 0; i < GROUP_COLORS.length; i++) {
    const c = nextColor(used);
    assert.ok(!used.includes(c), `第 ${i + 1} 个容器不该拿到已经用过的 ${c}`);
    used.push(c);
  }
  assert.equal(new Set(used).size, GROUP_COLORS.length, '8 个容器应该拿到 8 个不同的色');

  /* 第 9 个开始重复，但仍然挑"用得最少"的（此时都只有 1 次，按顺序取第一个） */
  assert.equal(nextColor(used), GROUP_COLORS[0]);
});

test('颜色：同票按 GROUP_COLORS 顺序，结果稳定', () => {
  assert.equal(nextColor([]), GROUP_COLORS[0]);
  assert.equal(nextColor([GROUP_COLORS[0]]), GROUP_COLORS[1]);
  /* 不认识的色名不计入（存量脏数据不能把分配带偏） */
  assert.equal(nextColor(['chartreuse']), GROUP_COLORS[0]);
});

test('颜色：徽标底色和标签组用的是同一张表', () => {
  for (const name of GROUP_COLORS) {
    assert.match(GROUP_HEX[name], /^#[0-9A-F]{6}$/i, `${name} 缺色值`);
  }
  assert.equal(colorHex('blue'), GROUP_HEX.blue);
  /* 认不出来的退回蓝色，而不是 undefined（否则徽标会变成透明） */
  assert.equal(colorHex('chartreuse'), GROUP_HEX.blue);
  assert.equal(colorHex(''), GROUP_HEX.blue);
});

test('颜色：黄 / 橙太亮，徽标上的字要用深色', () => {
  assert.equal(badgeInk(GROUP_HEX.yellow), '#202124');
  assert.equal(badgeInk(GROUP_HEX.orange), '#202124');
  assert.equal(badgeInk(GROUP_HEX.blue), '#FFFFFF');
  assert.equal(badgeInk(GROUP_HEX.red), '#FFFFFF');
  assert.equal(badgeInk(''), '#FFFFFF', '拿不到色值时退回白字');
});

test('颜色：只认 Chrome 标签组那 8 个名字', () => {
  for (const name of GROUP_COLORS) assert.ok(isGroupColor(name), `${name} 应该合法`);
  assert.ok(!isGroupColor('grey'), '灰不在调色板里（读起来像"没配色"）');
  assert.ok(!isGroupColor('#1A73E8'), '色值不是色名');
  assert.ok(!isGroupColor(''));
  assert.ok(!isGroupColor(null));

  /* 界面要拿它拼 `color.blue` 这种 key，归一之后一定拼得出一个存在的词条 */
  assert.equal(colorName('red'), 'red');
  assert.equal(colorName('chartreuse'), 'blue');
  assert.equal(colorName(''), 'blue');
});
